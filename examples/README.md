# Example clients

These are small scripts that pay Jett the way an agent would. They need Node 22 or newer.

- `pay.mjs` pays for one chat answer with x402, without an account, and prints the answer and a link to the payment.
- `topup.mjs` buys credit for the account that owns an API key.
- `verify_receipt.mjs` checks the receipt on a saved answer.

The Stellar CLI can't make x402 payments, so the scripts build them with `@x402/stellar`. You only use the CLI to create and fund a wallet, below.

## 1. Create and fund a wallet (testnet)

```bash
stellar keys generate agent-1 --network testnet --fund      # friendbot gives it XLM
stellar keys address agent-1
```

Add the USDC trustline, then buy some USDC with XLM (testnet USDC issuer `GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5`):

```bash
USDC=USDC:GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5
stellar tx new change-trust --source-account agent-1 --line $USDC --network testnet
stellar tx new path-payment-strict-receive --source-account agent-1 --network testnet \
  --send-asset native --dest-asset $USDC --destination agent-1 \
  --dest-amount 50000000 --send-max 2000000000        # 5 USDC for up to 200 XLM (7 decimals)
stellar token balance --id $USDC --account agent-1 --network testnet --decimal
```

The treasury (`JETT_PAY_TO`) needs the same trustline, otherwise payments to it fail. If testnet liquidity is thin and the swap fails, try a smaller `--dest-amount` or ask in the Stellar Discord for testnet USDC.

## 2. Run it

```bash
cd examples && npm install && cd ..
export JETT_URL=http://127.0.0.1:8787 JETT_NETWORK=stellar:testnet
curl -s $JETT_URL/v1/models                # what is on sale
STELLAR_SECRET="$(stellar keys secret agent-1)" JETT_RESPONSE_FILE=response.json \
  node examples/pay.mjs qwen2.5-1.5b-instruct "hello" 64     # model, prompt, max_tokens
```

Top up and call with an API key (create one on the dashboard):

```bash
JETT_API_KEY=jett_sk_... STELLAR_SECRET="$(stellar keys secret agent-1)" node examples/topup.mjs 1000000   # 0.1 USDC
curl -s $JETT_URL/v1/chat/completions -H "authorization: Bearer $JETT_API_KEY" -H 'content-type: application/json' \
  -d '{"model":"qwen2.5-1.5b-instruct","max_tokens":64,"messages":[{"role":"user","content":"hello"}]}'
```

Or `./scripts/demo.sh "hello"` from the repo root, which starts everything first and does all of this. The secret is read from the environment only; do not write it to a file or commit it.

## 3. Check the payment

```bash
stellar tx fetch events --hash <tx> --network testnet     # the USDC transfer: payer, coordinator, amount
node examples/verify_receipt.mjs response.json http://127.0.0.1:8787
```
