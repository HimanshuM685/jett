#!/usr/bin/env bash
# One-command demo: mock model + node + coordinator + a client that pays on Stellar testnet.
#
#   ./scripts/demo.sh                 paid run (needs .env, see .env.example, and a funded testnet identity)
#   JETT_DEV_FREE=1 ./scripts/demo.sh free run: no wallet, no payment (local development only)
#
# Only starts and stops the processes it launches itself.
set -euo pipefail
cd "$(dirname "$0")/.."

[ -f .env ] && { set -a; . ./.env; set +a; }
export JETT_NODE_TOKEN="${JETT_NODE_TOKEN:-$(openssl rand -hex 32)}"
export JETT_ADMIN_TOKEN="${JETT_ADMIN_TOKEN:-$(openssl rand -hex 32)}"
export JETT_ADDR="${JETT_ADDR:-127.0.0.1:8787}"
export JETT_URL="http://${JETT_ADDR}"
export JETT_MODEL="${JETT_MODEL:-mock}"
export JETT_PUBLIC_URL="${JETT_PUBLIC_URL:-$JETT_URL}"
LOGS="$(mktemp -d)"

if [ "${JETT_DEV_FREE:-0}" = "1" ]; then
  export JETT_SIGNING_KEY="${JETT_SIGNING_KEY:-$(openssl rand -hex 32)}"
else
  : "${JETT_SIGNING_KEY:?set JETT_SIGNING_KEY in .env (openssl rand -hex 32); keep it, it signs every receipt}"
  : "${JETT_PAY_TO:?set JETT_PAY_TO in .env (Stellar G... address that receives payments)}"
  : "${JETT_FACILITATOR_KEY:?set JETT_FACILITATOR_KEY in .env (https://channels.openzeppelin.com/testnet/gen)}"
  if [ -z "${JETT_PAYOUT_ADDRESS:-}" ]; then
    echo "JETT_PAYOUT_ADDRESS not set: the demo node's earnings go to JETT_PAY_TO"
    export JETT_PAYOUT_ADDRESS="$JETT_PAY_TO"
  fi
  if [ -z "${STELLAR_SECRET:-}" ]; then
    STELLAR_SECRET="$(stellar keys secret "${STELLAR_IDENTITY:-agent-1}")" \
      || { echo "No STELLAR_SECRET and no stellar identity '${STELLAR_IDENTITY:-agent-1}'. See examples/README.md" >&2; exit 1; }
  fi
  export -n STELLAR_SECRET   # only pay.mjs gets it, not cargo, npm or the servers
fi

PIDS=()
cleanup() { for p in "${PIDS[@]:-}"; do [ -n "$p" ] && kill "$p" 2>/dev/null || true; done; }
trap cleanup EXIT

command -v cargo >/dev/null || { echo "cargo not found (install Rust)" >&2; exit 1; }
cargo build --release --quiet
[ -d examples/node_modules ] || (cd examples && npm install --silent)

python3 scripts/mock_llm.py >"$LOGS/mock.log" 2>&1 & MOCK=$!; PIDS+=("$MOCK")
mock_up() {
  curl -sf -o /dev/null -H 'content-type: application/json' -d '{"messages":[]}' \
    http://127.0.0.1:8080/v1/chat/completions
}
# A dead mock means port 8080 is taken: whatever answers there is not ours.
for _ in $(seq 50); do ! kill -0 "$MOCK" 2>/dev/null || mock_up && break; sleep 0.2; done
kill -0 "$MOCK" 2>/dev/null && mock_up \
  || { echo "mock model did not start on 127.0.0.1:8080 (is the port in use?):" >&2; cat "$LOGS/mock.log" >&2; exit 1; }
./target/release/jett-coordinator >"$LOGS/coordinator.log" 2>&1 & PIDS+=($!)
for _ in $(seq 50); do curl -sf "$JETT_URL/pubkey" >/dev/null && break; sleep 0.2; done
curl -sf "$JETT_URL/pubkey" >/dev/null || { echo "coordinator did not start:" >&2; cat "$LOGS/coordinator.log" >&2; exit 1; }
JETT_COORDINATOR="ws://${JETT_ADDR}/node" ./target/release/jett-node >"$LOGS/node.log" 2>&1 & PIDS+=($!)
for _ in $(seq 50); do grep -q joined "$LOGS/coordinator.log" && break; sleep 0.2; done
grep -q joined "$LOGS/coordinator.log" || { echo "node did not join" >&2; cat "$LOGS/node.log" >&2; exit 1; }

echo "coordinator up, receipt pubkey: $(curl -s "$JETT_URL/pubkey")"
if [ "${JETT_DEV_FREE:-0}" = "1" ]; then
  curl -s "$JETT_URL/v1/chat/completions" -H 'content-type: application/json' \
    -d '{"messages":[{"role":"user","content":"hello jett"}]}' | tee "$LOGS/response.json"; echo
  node examples/verify_receipt.mjs "$LOGS/response.json" "$JETT_URL"
else
  STELLAR_SECRET="$STELLAR_SECRET" JETT_RESPONSE_FILE="$LOGS/response.json" \
    node examples/pay.mjs "${1:-Say hello in five words.}"
  # With a deployed jett-settle contract, also pay the node and prove the receipt is included.
  [ -z "${JETT_SETTLE_CONTRACT:-}" ] || ./scripts/settle.sh
  node examples/verify_receipt.mjs "$LOGS/response.json" "$JETT_URL"
fi
echo "logs: $LOGS"
