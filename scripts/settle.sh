#!/usr/bin/env bash
# Pay nodes: post the coordinator's current batch of earnings to the jett-settle contract.
#
#   ./scripts/settle.sh       (coordinator running; settings from .env)
#
# Safe to re-run after a failure: the coordinator keeps handing out the same batch until it is
# marked posted, and a batch whose root is already on-chain is only marked, never paid again.
set -euo pipefail
cd "$(dirname "$0")/.."

# Values already in the environment win over .env (demo.sh passes its own).
if [ -f .env ]; then
  keep="$(export -p)"; set -a; . ./.env; set +a; eval "$keep"
fi
URL="${JETT_URL:-http://${JETT_ADDR:-127.0.0.1:8787}}"
: "${JETT_ADMIN_TOKEN:?set JETT_ADMIN_TOKEN to the value the coordinator runs with}"
: "${JETT_SETTLE_CONTRACT:?set JETT_SETTLE_CONTRACT (C... id, see docs/onchain.md)}"
case "${JETT_NETWORK:?set JETT_NETWORK}" in
  stellar:pubnet) NETWORK=mainnet ;;
  stellar:*) NETWORK="${JETT_NETWORK#stellar:}" ;;
  *) echo "JETT_NETWORK must look like stellar:testnet" >&2; exit 1 ;;
esac

admin() { # path, body (the token goes through stdin, not the process list)
  printf 'header = "authorization: Bearer %s"\n' "$JETT_ADMIN_TOKEN" \
    | curl -sS --fail-with-body -K - -H 'content-type: application/json' -d "$2" "$URL/admin/$1"
}
contract() { # extra CLI flags, then -- function args
  stellar contract invoke --quiet --network "$NETWORK" --id "$JETT_SETTLE_CONTRACT" \
    --source-account "${JETT_ADMIN_IDENTITY:-jett-admin}" "$@"
}
view() { contract --send=no -- "$@" | tr -d '"[:space:]'; }
field() { python3 -c 'import json,sys; v=json.load(sys.stdin)[sys.argv[1]]; print(v if isinstance(v,str) else json.dumps(v))' "$1"; }

batch="$(admin epoch '{}')"
[ -n "$batch" ] || { echo "nothing to settle"; exit 0; }
root="$(field root <<<"$batch")"
payouts="$(field payouts <<<"$batch")"
epoch="$(view epoch)"
[[ "$epoch" =~ ^[0-9]+$ ]] || { echo "unexpected epoch from the contract: '$epoch'" >&2; exit 1; }

if [ "$epoch" -gt 0 ] && [ "$(view root --epoch "$epoch")" = "$root" ]; then
  echo "epoch $epoch is already on-chain, marking it posted"
else
  epoch=$((epoch + 1))
  echo "posting epoch $epoch: $(field receipts <<<"$batch") receipts, payouts $payouts"
  # Not --quiet: the CLI prints the transaction hash and link.
  stellar contract invoke --network "$NETWORK" --id "$JETT_SETTLE_CONTRACT" --send=yes \
    --source-account "${JETT_ADMIN_IDENTITY:-jett-admin}" \
    -- post_epoch --epoch "$epoch" --payouts "$payouts" --root "$root"
fi
admin "epoch/$epoch/posted" "{\"root\":\"$root\"}"
echo "epoch $epoch settled, root $root"
