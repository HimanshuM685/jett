#!/usr/bin/env bash
# Run all of Jett on this machine with real models and real Stellar payments:
#   1. a demo account tops up credit with x402,
#   2. calls every model in models.json with its API key, and once per call over x402 without one,
#   3. the node that answered is paid from the treasury, if its key is available.
#
#   ./scripts/demo.sh "your question"     (needs .env, see .env.example, and funded wallets)
#
# The node is its own repository, jett-node: clone it next to this one, or set JETT_NODE_DIR.
# Only starts and stops the processes it launches itself.
set -euo pipefail
cd "$(dirname "$0")/.."

PROMPT="${1:?usage: ./scripts/demo.sh \"your question\"}"
[ -f .env ] || { echo "no .env: copy .env.example and fill it in" >&2; exit 1; }
set -a; . ./.env; set +a
for v in DATABASE_URL JETT_SIGNING_KEY JETT_PAY_TO; do
  [ -n "${!v:-}" ] || { echo "set $v in .env (see .env.example)" >&2; exit 1; }
done
export JETT_ADDR="${JETT_ADDR:-127.0.0.1:8787}" LLAMA_PORT="${LLAMA_PORT:-8080}"
export JETT_URL="http://${JETT_ADDR}" JETT_LOCAL="http://127.0.0.1:${LLAMA_PORT}"
export JETT_PUBLIC_URL="${JETT_PUBLIC_URL:-$JETT_URL}" JETT_NETWORK="${JETT_NETWORK:-stellar:testnet}"
NODE_DIR="${JETT_NODE_DIR:-../jett-node}"
[ -x "$NODE_DIR/scripts/llama.sh" ] || { echo "no node in $NODE_DIR: git clone https://github.com/HimanshuM685/jett-node $NODE_DIR" >&2; exit 1; }
PAYER="${STELLAR_IDENTITY:-agent-1}"
SECRET="${STELLAR_SECRET:-$(stellar keys secret "$PAYER" 2>/dev/null || true)}"
[ -n "$SECRET" ] || { echo "No STELLAR_SECRET and no stellar identity '$PAYER'. See examples/README.md" >&2; exit 1; }
unset STELLAR_SECRET   # each step that pays gets its key explicitly, nothing else sees it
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
./scripts/fetch-tokenizers.sh
"$NODE_DIR/scripts/fetch-models.sh"
cargo build --release --quiet
(cd "$NODE_DIR" && cargo build --release --quiet)
(cd examples && npm ci --silent)
(cd web && npm ci --silent)

"$NODE_DIR/scripts/llama.sh" >"$LOGS/llama.log" 2>&1 & PIDS+=($!)
ready "llama-server (is port $LLAMA_PORT in use?)" $! "$LOGS/llama.log" curl -sf "$JETT_LOCAL/v1/models"
./target/release/jett-coordinator >"$LOGS/coordinator.log" 2>&1 & PIDS+=($!)
ready coordinator $! "$LOGS/coordinator.log" curl -sf "$JETT_URL/pubkey"

# A demo account that owns the node (paid to the payer's own address) and an API key.
PAYOUT="$(cd web && STELLAR_SECRET="$SECRET" node -e 'import("@stellar/stellar-sdk").then(s => console.log(s.Keypair.fromSecret(process.env.STELLAR_SECRET).publicKey()))')"
read -r API_KEY NODE_TOKEN < <(cd web && node --input-type=module -e '
  import pg from "pg"; import { createHash, randomBytes } from "node:crypto";
  const db = new pg.Client({ connectionString: process.env.DATABASE_URL }); await db.connect();
  const make = (p) => { const s = p + randomBytes(32).toString("hex"); return [s, createHash("sha256").update(s).digest("hex")]; };
  const [key, keyHash] = make("jett_sk_"), [tok, tokHash] = make("jett_nt_");
  await db.query("INSERT INTO accounts (user_id, payout_address) VALUES ($1, $2) ON CONFLICT (user_id) DO UPDATE SET payout_address = $2", ["demo", process.argv[1]]);
  await db.query("INSERT INTO api_keys (user_id, hash, prefix, name) VALUES ($1, $2, $3, $4)", ["demo", keyHash, key.slice(0, 14), "demo.sh"]);
  await db.query("INSERT INTO node_tokens (user_id, hash, prefix, name) VALUES ($1, $2, $3, $4)", ["demo", tokHash, tok.slice(0, 14), "demo.sh"]);
  await db.end(); console.log(key, tok);' "$PAYOUT")

JETT_NODE_TOKEN="$NODE_TOKEN" JETT_COORDINATOR="ws://${JETT_ADDR}/node" \
  "$NODE_DIR/target/release/jett-node" >"$LOGS/node.log" 2>&1 & PIDS+=($!)
ready node $! "$LOGS/node.log" grep -q joined "$LOGS/coordinator.log"
echo "coordinator up, receipt pubkey: $(curl -s "$JETT_URL/pubkey")"

echo; echo "== top up 0.1 credit with x402"
STELLAR_SECRET="$SECRET" JETT_API_KEY="$API_KEY" node examples/topup.mjs 1000000

MODELS="$(curl -sf "$JETT_URL/v1/models" | python3 -c 'import json,sys; print(*[m["id"] for m in json.load(sys.stdin)["data"]])')"
for m in $MODELS; do
  echo; echo "== $m, paid from credit"
  jq -n --arg m "$m" --arg p "$PROMPT" '{model: $m, max_tokens: 200, messages: [{role: "user", content: $p}]}' \
    | curl -sf "$JETT_URL/v1/chat/completions" -H "authorization: Bearer $API_KEY" -H 'content-type: application/json' -d @- \
    | tee "$LOGS/$m.json" | jq -r '.choices[0].message.content, "charged: \(.jett_receipt.fields.charged)"'
  node examples/verify_receipt.mjs "$LOGS/$m.json" "$JETT_URL"
done

M="${MODELS%% *}"
echo; echo "== $M, paid per call with x402 (no account)"
STELLAR_SECRET="$SECRET" JETT_RESPONSE_FILE="$LOGS/x402.json" node examples/pay.mjs "$M" "$PROMPT" 200
node examples/verify_receipt.mjs "$LOGS/x402.json" "$JETT_URL"

echo; echo "== pay the node"
TREASURY="${JETT_TREASURY_SECRET:-$(stellar keys secret "${JETT_ADMIN_IDENTITY:-jett-admin}" 2>/dev/null || true)}"
if [ -n "$TREASURY" ]; then
  (cd web && STELLAR_SECRET="$TREASURY" JETT_PAYOUT_MIN=1 node scripts/payout.mjs)
else
  echo "skipped: no stellar identity '${JETT_ADMIN_IDENTITY:-jett-admin}' for the treasury (JETT_PAY_TO)"
fi
echo "logs: $LOGS"
