# Using Jett as an agent

Jett serves OpenAI-style chat completions, paid in testnet USDC on Stellar. Pay per call with x402 (no account), or top up credit and use an API key.

1. `GET {JETT_URL}/v1/models` lists the models, prices, how many nodes serve each and the longest call they take now (`context_online`: prompt plus `max_tokens`). Then `POST {JETT_URL}/v1/chat/completions` with `{"model": "<id>", "messages": [...], "max_tokens": N}`. `model` is required.
2. **With an API key** (`Authorization: Bearer jett_sk_...`, from the web app's dashboard): you pay for the tokens used, from credit. Top up with `POST /v1/credits/topup {"amount": "<base units>"}`, paid with x402 (`examples/topup.mjs`), at least `100000` (0.01 USDC). `GET /v1/credits` shows the balance. A `402` without a `PAYMENT-REQUIRED` header means not enough credit.
3. **Without a key:** a `402` with a `PAYMENT-REQUIRED` header means pay the `accepts[0]` terms (scheme `exact`, `stellar:testnet`, USDC) and retry the same body with `PAYMENT-SIGNATURE`. Use `@x402/fetch` with `@x402/stellar` (Node 22+); `examples/pay.mjs` is a working client. You pay for `max_tokens` (plus the prompt), not for tokens used, and at least 0.01 USDC (`100000`) per call. For more than a few calls, use credit. Prompts over 8,192 tokens need credit.
4. A `424` (on a call or a top-up) means the payment may have gone through: check `x402_tx` before paying again.
5. Questions are looked up on the web first, and `jett_sources` lists the pages; `[1]` in the answer is the first one. 50 searches a day are free per account, then `50000` base units (0.005 USDC) each, in `charged`. x402 calls pay no search fee. To send a request exactly as written, set `"web_search": false`. Requests with a `system` message or `tools` are left as they are unless you set it to `true`.
6. The answer is in `choices[0].message.content`. For x402 the settlement hash is in the `PAYMENT-RESPONSE` header. `jett_receipt` is a signed receipt, verifiable with `GET /pubkey`; `jett_receipt.fields.charged` is what the call cost.

Run locally: fill in `.env`, then `docker compose up -d --build`. The models run on a node: [jett-node](https://github.com/HimanshuM685/jett-node), started with `./start.sh`. Never commit a Stellar secret key, an API key or `.env`; pass the key through `STELLAR_SECRET`.
