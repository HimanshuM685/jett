# API reference

Base URL: your coordinator, e.g. `https://jett.example.com`. Payments follow x402 **v2** with the `exact` scheme on Stellar ([spec](https://github.com/x402-foundation/x402/blob/main/specs/schemes/exact/scheme_exact_stellar.md)).

## `POST /v1/chat/completions`

OpenAI-compatible chat completion, paid per call.

### Flow

1. Send the request with no payment. Response `402` with header `PAYMENT-REQUIRED` (base64 JSON):

```json
{"x402Version": 2, "error": "PAYMENT-SIGNATURE header is required",
 "resource": {"url": "https://jett.example.com/v1/chat/completions", "mimeType": "application/json"},
 "accepts": [{"scheme": "exact", "network": "stellar:testnet", "amount": "1051",
   "asset": "CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA",
   "payTo": "G...", "maxTimeoutSeconds": 480, "extra": {"areFeesSponsored": true}}]}
```

2. Build and sign the payment for `accepts[0]` and send the **same body** again with `PAYMENT-SIGNATURE` (base64 JSON `PaymentPayload`: `x402Version`, `resource`, `accepted`, `payload.transaction`). The `@x402/fetch` client does both steps ([examples/pay.mjs](../examples/pay.mjs)).
3. On success: `200`, the completion JSON, header `PAYMENT-RESPONSE` (base64 JSON `{success, transaction, network, payer}`), and `jett_receipt` in the body.

The amount depends on the request: `price = ceil(reserve * price_per_1k_tokens / 1000)`, where `reserve = prompt tokens + max_tokens`. The price per 1000 tokens is set per model, and prompt tokens are counted with that model's tokenizer over the JSON of `messages` and `tools`. Changing the body changes the price, so a signed payment is only valid for the body it was priced from. You pay for the reservation, not tokens used. `maxTimeoutSeconds` covers three job attempts (`3 * JETT_JOB_TIMEOUT_SECS`) plus 120 seconds to verify and settle.

### Request normalisation

| Field | Behaviour |
|---|---|
| `stream` | Forced to `false`. |
| `max_tokens` | Falls back to `max_completion_tokens`, then 1024. Capped at the model's `max_output_tokens`. |
| `messages`, `temperature`, `top_p`, `top_k`, `min_p`, `stop`, `seed`, `presence_penalty`, `frequency_penalty`, `repeat_penalty`, `tools`, `tool_choice`, `parallel_tool_calls` | Forwarded. |
| `model` | Required. An id from `GET /v1/models`. |
| Anything else (`n`, `grammar`, `response_format`, `logprobs`, ...) | Removed. |

### Receipt

```json
"jett_receipt": {
  "msg": "jett-receipt-v3|<job>|<payer>|<node payout address>|<model>|<tokens>|<sha256 request>|<sha256 response content>|<x402 tx>|<unix ts>",
  "sig": "<128 hex, ed25519 over msg>", "pubkey": "<64 hex>",
  "fields": {"job": "...", "payer": "...", "node": "...", "node_payout": "G...", "model": "...", "tokens": 46,
             "request_sha256": "...", "response_sha256": "...", "x402_tx": "...", "ts": 1797716103}
}
```

`request_sha256` is over the normalised JSON forwarded to the node (keys sorted). `response_sha256` is over the answer text (`choices[*].message.content` joined with `\n`). `tokens` is the prompt tokens plus the larger of the node's reported and the measured completion tokens, capped at the reservation. `model` is the catalog id the caller asked for.

### Errors

JSON `{"error": "..."}` unless noted.

| Status | Meaning |
|---|---|
| 400 | Body is not a JSON object, `model` or `messages` is missing, the prompt plus `max_tokens` does not fit the model's context, or `PAYMENT-SIGNATURE` is malformed or carries no signed auth entry. |
| 402 | Payment required or rejected (with a fresh `PAYMENT-REQUIRED` header): missing, does not match the requirements, already used, rejected by the facilitator, or settlement failed. The node did no work unless the message says settlement failed. |
| 404 | `model` is not in the catalog. Checked before any payment. |
| 413 / 415 | Body too large (over 2 MB): plain text from the HTTP layer. |
| 424 | Settlement outcome unknown: you **may have been charged**. Body has `"settlement": "unknown"` and `x402_tx` (the hash, or `null` if not known). The answer is withheld. Check the transaction or your balance before paying again. |
| 502 | Every node tried failed (`error` holds the last node's error, if it sent one), invalid or empty node response, or the facilitator is unreachable or refusing requests. Nothing is settled. |
| 503 | No node serves the model, or all matching nodes are busy. Nothing is settled. |
| 504 | No node answered within `JETT_JOB_TIMEOUT_SECS`. Nothing is settled. |

A payment is only settled after a node returned a valid answer. If the job fails, the same signed payment can be retried until it expires. A payment the facilitator tried to settle can never be reused, even re-wrapped in another transaction: it is identified by the address and nonce of its signed auth entry.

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

## `GET /receipts/{job}/proof`

Proof that a paid receipt is part of a posted epoch: `{"epoch": 1, "root": "<hex>", "proof": ["<hex>", ...]}`. 404 if the job is unknown, was not paid, or is not posted yet.

The leaf is `sha256(0x00 || msg)`. For each proof entry, hash `sha256(0x01 || smaller || larger)` of the current value and the entry. The result must equal `root(epoch)` on the `jett-settle` contract. `verify_receipt.mjs` does this when `JETT_SETTLE_CONTRACT` is set.

## `/admin` routes

Used by `scripts/settle.sh`. They need `Authorization: Bearer <JETT_ADMIN_TOKEN>` and answer 404 when no token is configured.

- `POST /admin/epoch`: freezes and returns the batch to post, `{"root", "receipts", "payouts": [["G...", "400"]]}`. Returns the same batch until it is marked posted; 204 if there is nothing to pay.
- `POST /admin/epoch/{epoch}/posted` with `{"root": "<hex>"}`: marks that batch posted. 409 if the root is not the frozen batch.

## `WS /node`: node protocol

For people writing their own node; `jett-node` implements it.

1. Connect with header `Authorization: Bearer <JETT_NODE_TOKEN>`. Wrong or missing token: HTTP 401.
2. Within 10 seconds send one text frame: `{"models":["qwen2.5-1.5b-instruct"],"capacity":2,"payout":"G..."}` (`capacity` 1 to 64 over all models, at least one model from the coordinator's catalog, others are ignored, `payout` a valid Stellar `G...` or `C...` address). Otherwise the coordinator drops the socket.
3. Receive:
   - `{"t":"job","id":"<uuid>","body":{...},"timeout_secs":120}`: run the OpenAI chat body against your local server; `body.model` is one of the ids you sent. The coordinator stops waiting after `timeout_secs`.
   - `{"t":"cancel","id":"<uuid>"}`: stop that job; no reply needed.
4. Answer each job with `{"id":"<uuid>","ok":true,"body":{...}}` where `body` is an OpenAI chat completion with `choices[*].message.content`. Include `usage` if you have it; the coordinator measures the answer itself. An answer with no content and no tool calls counts as a failure. Keep the message under 4 MiB or the connection is dropped. On failure send `ok:false` and a body such as `{"error":"..."}`.
5. Ping, pong and binary frames are ignored. Reconnect after a drop.

Do not exceed `capacity` concurrent jobs; the coordinator will not send more.
