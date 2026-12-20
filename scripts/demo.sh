#!/usr/bin/env bash
# Run all of Jett on this machine and buy one answer from every model in models.json.
# Real models, real payments on the Stellar network in .env.
#
#   ./scripts/demo.sh "your question"     (needs .env, see .env.example, and a funded wallet)
#
# Only starts and stops the processes it launches itself.
set -euo pipefail
cd "$(dirname "$0")/.."

PROMPT="${1:?usage: ./scripts/demo.sh \"your question\"}"
[ -f .env ] || { echo "no .env: copy .env.example and fill it in" >&2; exit 1; }
set -a; . ./.env; set +a
for v in JETT_NODE_TOKEN JETT_SIGNING_KEY JETT_PAY_TO JETT_PAYOUT_ADDRESS JETT_NETWORK JETT_ASSET \
         JETT_FACILITATOR_URL JETT_FACILITATOR_KEY; do
  [ -n "${!v:-}" ] || { echo "set $v in .env (see .env.example)" >&2; exit 1; }
done
export JETT_ADDR="${JETT_ADDR:-127.0.0.1:8787}" LLAMA_PORT="${LLAMA_PORT:-8080}"
export JETT_URL="http://${JETT_ADDR}" JETT_LOCAL="http://127.0.0.1:${LLAMA_PORT}"
export JETT_PUBLIC_URL="${JETT_PUBLIC_URL:-$JETT_URL}"
if [ -z "${STELLAR_SECRET:-}" ]; then
  STELLAR_SECRET="$(stellar keys secret "${STELLAR_IDENTITY:-agent-1}")" \
    || { echo "No STELLAR_SECRET and no stellar identity '${STELLAR_IDENTITY:-agent-1}'. See examples/README.md" >&2; exit 1; }
fi
export -n STELLAR_SECRET   # only pay.mjs gets it, not cargo, npm or the servers
# one-off token for the settle step, unless .env has one
export JETT_ADMIN_TOKEN="${JETT_ADMIN_TOKEN:-$(openssl rand -hex 32)}"
LOGS="$(mktemp -d)"

PIDS=()
cleanup() { for p in "${PIDS[@]:-}"; do [ -n "$p" ] && kill "$p" 2>/dev/null || true; done; }
trap cleanup EXIT
# name, pid, log, command: wait until the command succeeds while the process lives
ready() {
  local name="$1" pid="$2" log="$3"; shift 3
  for _ in $(seq 150); do
    kill -0 "$pid" 2>/dev/null || break
    "$@" >/dev/null 2>&1 && return
    sleep 0.2
  done
  echo "$name did not start:" >&2; tail -20 "$log" >&2; exit 1
}

command -v cargo >/dev/null || { echo "cargo not found (install Rust)" >&2; exit 1; }
./scripts/fetch-models.sh
cargo build --release --quiet
(cd examples && npm ci --silent)

./scripts/llama.sh >"$LOGS/llama.log" 2>&1 & PIDS+=($!)
ready "llama-server (is port $LLAMA_PORT in use?)" $! "$LOGS/llama.log" curl -sf "$JETT_LOCAL/v1/models"
./target/release/jett-coordinator >"$LOGS/coordinator.log" 2>&1 & PIDS+=($!)
ready coordinator $! "$LOGS/coordinator.log" curl -sf "$JETT_URL/pubkey"
JETT_COORDINATOR="ws://${JETT_ADDR}/node" ./target/release/jett-node >"$LOGS/node.log" 2>&1 & PIDS+=($!)
ready node $! "$LOGS/node.log" grep -q joined "$LOGS/coordinator.log"

echo "coordinator up, receipt pubkey: $(curl -s "$JETT_URL/pubkey")"
MODELS="$(curl -sf "$JETT_URL/v1/models" | python3 -c 'import json,sys; print(*[m["id"] for m in json.load(sys.stdin)["data"]])')"
for m in $MODELS; do
  echo; echo "== $m"
  STELLAR_SECRET="$STELLAR_SECRET" JETT_RESPONSE_FILE="$LOGS/$m.json" node examples/pay.mjs "$m" "$PROMPT"
done
echo
# With a deployed jett-settle contract, also pay the node, so the receipts can be proven on-chain.
[ -z "${JETT_SETTLE_CONTRACT:-}" ] || ./scripts/settle.sh
for m in $MODELS; do node examples/verify_receipt.mjs "$LOGS/$m.json" "$JETT_URL"; done
echo "logs: $LOGS"
