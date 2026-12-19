# Using Jett as an agent

Jett serves OpenAI-style chat completions and charges per call in testnet USDC over x402 on Stellar. There is no API key.

1. `POST {JETT_URL}/v1/chat/completions` with `{"messages":[...], "max_tokens": N}`.
2. A `402` with a `PAYMENT-REQUIRED` header means: pay the `accepts[0]` terms (scheme `exact`, `stellar:testnet`, USDC) and retry the same body with `PAYMENT-SIGNATURE`. Use `@x402/fetch` with `@x402/stellar` (Node 22+); `examples/pay.mjs` is a working client.
3. You pay for `max_tokens` (plus the prompt), not for tokens used, so set `max_tokens` as low as the task allows.
   A `424` means the payment may have gone through: check `x402_tx` before paying again.
4. The answer is in `choices[0].message.content`. The settlement hash is in the `PAYMENT-RESPONSE` header; `jett_receipt` is a signed receipt, verifiable with `GET /pubkey`.

Run locally: `JETT_DEV_FREE=1 ./scripts/demo.sh` (no wallet). Never commit a Stellar secret key or `.env`; pass the key through `STELLAR_SECRET`.
