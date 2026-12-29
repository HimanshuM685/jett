# API reference

This page lists every endpoint Jett has, what it returns, and every error you can get. If you only want to make a first call, the README's "Use the API" section is quicker. Each section here stands on its own, so jump to the one you need.

All paths are relative to your coordinator, for example `https://jett.example.com`. Payments use x402 version 2 with the `exact` scheme on Stellar ([spec](https://github.com/x402-foundation/x402/blob/main/specs/schemes/exact/scheme_exact_stellar.md)). An `exact` payment is for a fixed amount, signed by the payer before the call runs.

There are two ways to pay. With credit, you send an API key from your dashboard as `Authorization: Bearer jett_sk_...`, after topping up with `POST /v1/credits/topup`. You pay for the tokens each call actually uses. Per call, you send no key and attach an x402 payment to each request instead. You pay for the tokens reserved (the prompt plus `max_tokens`), because the amount is fixed before the call runs, and at least 0.01 USDC.

## `POST /v1/chat/completions`

OpenAI-compatible chat completion.

### With an API key

The coordinator holds the most the call can cost (`ceil(reserve * price_per_1k_tokens / 1000)`, with `reserve` as below) from your credit, runs it, charges `ceil(tokens * price_per_1k / 1000)` for the tokens billed and returns the rest. A failed call costs nothing. Not enough credit: `402` with `{"error": "insufficient credit: ..."}` and no `PAYMENT-REQUIRED` header. Unknown or revoked key: `401`.

### Without a key (x402)

1. Send the request with no payment. Response `402` with header `PAYMENT-REQUIRED` (base64 JSON):

```json
{"x402Version": 2, "error": "PAYMENT-SIGNATURE header is required",
 "resource": {"url": "https://jett.example.com/v1/chat/completions", "mimeType": "application/json"},
 "accepts": [{"scheme": "exact", "network": "stellar:testnet", "amount": "100000",
   "asset": "CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA",
   "payTo": "G...", "maxTimeoutSeconds": 300, "extra": {"areFeesSponsored": true}}]}
```

2. Build and sign the payment for `accepts[0]` and send the **same body** again with `PAYMENT-SIGNATURE` (base64 JSON `PaymentPayload`: `x402Version`, `resource`, `accepted`, `payload.transaction`). The `@x402/fetch` client does both steps ([examples/pay.mjs](../examples/pay.mjs)).
3. On success: `200`, the completion JSON, header `PAYMENT-RESPONSE` (base64 JSON `{success, transaction, network, payer}`), and `jett_receipt` in the body.

The amount depends on the request: `price = max(100000, ceil(reserve * price_per_1k_tokens / 1000))`, where `reserve = prompt tokens + max_tokens`. The price per 1000 tokens is set per model, and prompt tokens are counted with that model's tokenizer over the JSON of `messages` and `tools`. `100000` base units is 0.01 USDC, the smallest payment the facilitator takes. If changing the body changes the price, you have to sign a new payment. You pay for the reservation, not tokens used. `maxTimeoutSeconds` covers up to three job attempts (`3 * JETT_JOB_TIMEOUT_SECS`, but at most 180 seconds in all) plus 120 seconds to verify and settle. The facilitator takes 300 at most.

### Request normalisation

| Field | Behaviour |
|---|---|
| `stream` | Forced to `false`. |
| `max_tokens` | Falls back to `max_completion_tokens`, then 1024. Capped at the model's `max_output_tokens`. |
| `messages` | Required, forwarded. Text only: `content` is a string, `null` or missing, or an array of `{"type": "text", ...}` parts. Images, audio and other media are refused with `400`. |
| `temperature`, `top_p`, `top_k`, `min_p`, `stop`, `seed`, `presence_penalty`, `frequency_penalty`, `repeat_penalty`, `tools`, `tool_choice`, `parallel_tool_calls` | Forwarded. |
| `model` | Required. An id from `GET /v1/models`. |
| Anything else (`n`, `grammar`, `response_format`, `logprobs`, ...) | Removed. |

### Receipt

```json
"jett_receipt": {
  "msg": "jett-receipt-v3|<job>|<payer>|<node payout address>|<model>|<tokens>|<sha256 request>|<sha256 response content>|<x402 tx>|<unix ts>",
  "sig": "<128 hex, ed25519 over msg>", "pubkey": "<64 hex>",
  "fields": {"job": "...", "payer": "...", "node": "...", "node_payout": "G...", "model": "...", "tokens": 46,
             "charged": "46", "request_sha256": "...", "response_sha256": "...", "x402_tx": "...", "ts": 1797716103}
}
```

`request_sha256` is over the normalised JSON forwarded to the node (keys sorted). `response_sha256` is over the answer text (`choices[*].message.content` joined with `\n`). `tokens` is the prompt tokens plus the coordinator's own count of the answer (its text, and any `tool_calls` as JSON), capped at the reservation. The node's reported usage is not billed. Only what is counted is returned: each message has `role`, `content` and `tool_calls`, and anything else a node sends (such as `reasoning_content`) is dropped. Tool calls are counted but not covered by `response_sha256`. `model` is the catalog id the caller asked for. `charged` is what the call cost in asset base units (not part of the signed message). For a credit call, `payer` is `account:<user id>` and `x402_tx` is empty.

### Errors

JSON `{"error": "..."}` unless noted.

| Status | Meaning |
|---|---|
| 401 | API key unknown or revoked. |
| 400 | Body is not a JSON object, `model` or `messages` is missing, a message holds anything but text, the prompt plus `max_tokens` does not fit the model's context, or `PAYMENT-SIGNATURE` is malformed or carries no signed auth entry. |
| 402 | Payment required or rejected (with a fresh `PAYMENT-REQUIRED` header): missing, does not match the requirements, already used, rejected by the facilitator, or settlement failed. The node did no work unless the message says settlement failed. |
| 404 | `model` is not in the catalog. Checked before any payment. |
| 413 / 415 | Body too large (over 2 MB): plain text from the HTTP layer. |
| 424 | Settlement outcome unknown: you **may have been charged**. Body has `"settlement": "unknown"` and `x402_tx` (the hash, or `null` if not known). The answer is withheld. Check the transaction or your balance before paying again. |
| 502 | Every node tried failed (`error` holds the last node's error, if it sent one), invalid or empty node response, or the facilitator is unreachable or refusing requests. Nothing is settled. |
| 503 | No node serves the model, or all matching nodes are busy, or the database is unreachable. Nothing is settled or charged. |
| 504 | No node answered within `JETT_JOB_TIMEOUT_SECS`, or within 180 seconds in all for a call without a key. Nothing is settled. |

For x402, a payment is only settled after a node returned a valid answer. If the job fails, the same signed payment can be retried until it expires. A payment the facilitator tried to settle can never be reused, even re-wrapped in another transaction: it is identified by the address and nonce of its signed auth entry.

## `GET /v1/models`

The models on sale. `nodes` is how many connected nodes serve the model now; 0 means a paid request gets a 503 (and is not charged).

```json
{"object": "list", "data": [{"id": "qwen2.5-1.5b-instruct", "object": "model", "owned_by": "jett",
  "context_length": 4096, "max_output_tokens": 2048, "nodes": 1,
  "pricing": {"per_1k_tokens": "1000", "asset": "C...", "network": "stellar:testnet"}}]}
```

`per_1k_tokens` is in asset base units (USDC has 7 decimals).

## `GET /pubkey`

Receipt-signing public key, 64 hex characters (plain text). Verify with [examples/verify_receipt.mjs](../examples/verify_receipt.mjs).

## `POST /v1/credits/topup`

Buys credit for the account that owns the API key: `Authorization: Bearer jett_sk_...`, body `{"amount": "1000000"}` (asset base units, an integer as a number or string, at least `100000`, which is 0.01 USDC). Paid with x402 exactly like a keyless chat call: the first request gets `402` and `PAYMENT-REQUIRED` for that amount, the retry carries `PAYMENT-SIGNATURE`. The payment is settled at once.

`200`: `{"credited": true, "amount": "1000000", "balance": "1000000", "x402_tx": "<hash>"}` and `PAYMENT-RESPONSE`. `credited` is `false` if that transaction was already credited. `400` bad amount, `401` no or unknown key, `402` payment missing or rejected, `424` outcome unknown (you may have paid: check `x402_tx` before paying again; an operator credits it), `502` facilitator unreachable (not paid).

[examples/topup.mjs](../examples/topup.mjs) is a client. The web app's dashboard does the same with Freighter.

## `GET /v1/credits`

`{"balance": "<base units>", "asset": "C...", "network": "stellar:testnet"}` for the API key's account.

## `WS /node`: node protocol

For people writing their own node; [jett-node](https://github.com/HimanshuM685/jett-node) implements it.

1. Connect with header `Authorization: Bearer <node token>` (from the contributor page). Unknown or revoked token: HTTP 401. Owner's account has no wallet yet: HTTP 403. Earnings go to that owner.
2. Within 10 seconds send one text frame: `{"models":["qwen2.5-1.5b-instruct"],"capacity":2}` (`capacity` 1 to 64 over all models, at least one model from the coordinator's catalog, others are ignored). Otherwise the coordinator drops the socket.
3. Receive:
   - `{"t":"job","id":"<uuid>","body":{...},"timeout_secs":120}`: run the OpenAI chat body against your local server; `body.model` is one of the ids you sent. The coordinator stops waiting after `timeout_secs`.
   - `{"t":"cancel","id":"<uuid>"}`: stop that job; no reply needed.
4. Answer each job with `{"id":"<uuid>","ok":true,"body":{...}}` where `body` is an OpenAI chat completion with `choices[*].message.content`. Include `usage` if you have it; the coordinator measures the answer itself. An answer with no content and no tool calls counts as a failure. Keep the message under 4 MiB or the connection is dropped. On failure send `ok:false` and a body such as `{"error":"..."}`.
5. The coordinator pings every 20 seconds. Answer with a pong (WebSocket libraries do it for you), or it drops the connection after a minute of silence. If you hear nothing for a minute, reconnect. Binary frames are ignored.

Do not exceed `capacity` concurrent jobs; the coordinator will not send more.
