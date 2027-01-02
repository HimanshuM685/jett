# API reference

This page lists every endpoint Jett has, what it returns, and every error you can get. If you only want to make a first call, the README's "Use the API" section is quicker. Each section here stands on its own, so jump to the one you need.

All paths are relative to your coordinator, for example `https://jett.example.com`. Payments use x402 version 2 with the `exact` scheme on Stellar ([spec](https://github.com/x402-foundation/x402/blob/main/specs/schemes/exact/scheme_exact_stellar.md)). An `exact` payment is for a fixed amount, signed by the payer before the call runs.

There are two ways to pay. With credit, you send an API key from your dashboard as `Authorization: Bearer jett_sk_...`, after topping up with `POST /v1/credits/topup`. You pay for the tokens each call actually uses. Per call, you send no key and attach an x402 payment to each request instead. You pay for the tokens reserved (the prompt plus `max_tokens`), because the amount is fixed before the call runs, and at least 0.01 USDC.

## `POST /v1/chat/completions`

OpenAI-compatible chat completion.

### With an API key

The coordinator holds the most the call can cost (`ceil(reserve * price_per_1k_tokens / 1000)`, with `reserve` as below) from your credit, runs it, charges `ceil(tokens * price_per_1k / 1000)` for the tokens billed, plus the search fee if there is one, and returns the rest. A failed call costs nothing. Not enough credit: `402` with `{"error": "insufficient credit: ..."}` and no `PAYMENT-REQUIRED` header. Unknown or revoked key: `401`.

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

The amount depends on the request: `price = max(100000, ceil(reserve * price_per_1k_tokens / 1000))`, where `reserve = prompt tokens + max_tokens`, plus 2000 for sources unless they are off (see Web search). The price per 1000 tokens is set per model, and prompt tokens are counted with that model's tokenizer over the JSON of `messages` and `tools`. `100000` base units is 0.01 USDC, the smallest payment the facilitator takes. If changing the body changes the price, you have to sign a new payment. You pay for the reservation, not tokens used. `maxTimeoutSeconds` covers up to three job attempts (`3 * JETT_JOB_TIMEOUT_SECS`, but at most 180 seconds in all) plus 120 seconds to verify and settle. The facilitator takes 300 at most.

### Request normalisation

| Field | Behaviour |
|---|---|
| `stream` | Forced to `false`. |
| `max_tokens` | Falls back to `max_completion_tokens`, then 1024. Capped at the model's `max_output_tokens`. |
| `messages` | Required, forwarded. Text only: `content` is a string, `null` or missing, or an array of `{"type": "text", ...}` parts. Images, audio and other media are refused with `400`. `qwen3.5-4b` needs at least one `user` message (else `400`), and its system messages are joined into one at the start. |
| `temperature`, `top_p`, `top_k`, `min_p`, `stop`, `seed`, `presence_penalty`, `frequency_penalty`, `repeat_penalty`, `tools`, `tool_choice`, `parallel_tool_calls` | Forwarded. |
| `model` | Required. An id from `GET /v1/models`. |
| `web_search` | `true` or `false`, not forwarded. See below. |
| Anything else (`n`, `grammar`, `response_format`, `logprobs`, ...) | Removed. |

### Web search

Before the model answers, the coordinator adds what it can find about the question, and `jett_sources` in the response lists it: `[{"title": "...", "url": "https://..."}]`, in the order the model saw it, so `[2]` in the answer is the second one. The field is missing if nothing was added. The titles, links and texts come from web pages. Treat them as untrusted.

| `web_search` | What happens |
|---|---|
| not set | On, unless the request has a `system` or `developer` message or `tools`. |
| `true` | On. Our instructions go after your own system message. |
| `false` | Nothing is added or looked up. The model gets the messages as you sent them. |

It needs the last message to be from the `user`. What is added: a short instruction with today's date, up to eight results and Jett's own facts, together at most 2000 tokens, and `temperature` 0.3 and `repeat_penalty` 1.1 if you set none. They are billed as prompt tokens. If your prompt leaves no room for them in the model's context, nothing is added.

Not every question is searched for. Small talk, sums, requests to write, translate or change text, questions over 600 characters, and chats with a message over 2000 characters are not. Neither is a follow-up that reworks the conversation, such as "Make a table of that": the model gets the conversation as you sent it. "Make a table of this week's IPOs" names something new, so it is searched. A follow-up such as "What does it do?" is searched together with the question before it. The query goes to TinyFish without any account data.

Each account has 50 free searches a day (UTC). After that each costs 50000 base units (0.005 USDC), which is held with the rest of the call and shown in `jett_receipt.fields.search_fee`. It is part of `charged` and goes to Jett, not to the node. A search is free and not counted if it fails, finds nothing, or repeats one from the last 24 hours. Calls without a key pay no extra fee. If your credit covers the call but not the fee, you get the `402` with a hint to set `web_search` to `false`.

### Receipt

```json
"jett_receipt": {
  "msg": "jett-receipt-v3|<job>|<payer>|<node payout address>|<model>|<tokens>|<sha256 request>|<sha256 response content>|<x402 tx>|<unix ts>",
  "sig": "<128 hex, ed25519 over msg>", "pubkey": "<64 hex>",
  "fields": {"job": "...", "payer": "...", "node": "...", "node_payout": "G...", "model": "...", "tokens": 46,
             "charged": "46", "search_fee": "0", "request_sha256": "...", "response_sha256": "...", "x402_tx": "...", "ts": 1797716103}
}
```

`request_sha256` is over your request as normalised above (keys sorted), before sources are added to it, so you can check it. `response_sha256` is over the answer text (`choices[*].message.content` joined with `\n`). `tokens` is the prompt tokens (with the sources) plus the coordinator's own count of the answer (its text, and any `tool_calls` as JSON), capped at the reservation. The node's reported usage is not billed. Only what is counted is returned: each message has `role`, `content` and `tool_calls`, and anything else a node sends (such as `reasoning_content`) is dropped. Tool calls are counted but not covered by `response_sha256`. `model` is the catalog id the caller asked for. `charged` is what the call cost in asset base units (not part of the signed message). For a credit call, `payer` is `account:<user id>` and `x402_tx` is empty.

### Errors

JSON `{"error": "..."}` unless noted.

| Status | Meaning |
|---|---|
| 401 | API key unknown or revoked. |
| 400 | Body is not a JSON object, `web_search` is not true or false, `model` or `messages` is missing, a message holds anything but text, the prompt plus `max_tokens` does not fit the model's context, a prompt without a key is over 8192 tokens, or `PAYMENT-SIGNATURE` is malformed or carries no signed auth entry. |
| 402 | Payment required or rejected (with a fresh `PAYMENT-REQUIRED` header): missing, does not match the requirements, already used, rejected by the facilitator, or settlement failed. The node did no work unless the message says settlement failed. |
| 404 | `model` is not in the catalog. Checked before any payment. |
| 413 / 415 | Body too large (over 8 MB): plain text from the HTTP layer. |
| 424 | Settlement outcome unknown: you **may have been charged**. Body has `"settlement": "unknown"` and `x402_tx` (the hash, or `null` if not known). The answer is withheld. Check the transaction or your balance before paying again. |
| 502 | Every node tried failed (`error` holds the last node's error, if it sent one), invalid or empty node response, or the facilitator is unreachable or refusing requests. Nothing is settled. |
| 503 | No node serves the model, none of them takes a call this long, all matching nodes are busy, or the database is unreachable. Nothing is settled or charged. |
| 504 | No node answered within `JETT_JOB_TIMEOUT_SECS` (plus a second for every 25 prompt tokens and for every 10 tokens of `max_tokens` above 1024), or within 180 seconds in all for a call without a key, which moves on without the extra time for a long answer, and with half of it for a long prompt, if another node is free. Nothing is settled. |

For x402, a payment is only settled after a node returned a valid answer. If the job fails, the same signed payment can be retried until it expires. A payment the facilitator tried to settle can never be reused, even re-wrapped in another transaction: it is identified by the address and nonce of its signed auth entry.

## `GET /v1/models`

The models on sale. `nodes` is how many connected nodes serve the model now; 0 means a paid request gets a 503 (and is not charged). `context_online` is the longest call (prompt plus `max_tokens`) that one of them takes now. `download_bytes` and `memory_bytes` are for contributors: the size of the file, and the memory for one call of `context_length` tokens.

```json
{"object": "list", "data": [{"id": "qwen2.5-1.5b-instruct", "object": "model", "owned_by": "jett",
  "context_length": 32768, "context_online": 32768, "max_output_tokens": 2048, "nodes": 1,
  "download_bytes": 1117320736, "memory_bytes": 3000000000,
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
2. Within 10 seconds send one text frame, or the coordinator drops the socket: `{"models":[],"capacity":2,"reports":true}`. `capacity`, 1 to 64, is for all models together. `reports` says that you follow the owner's picks (step 3) and report on them. Without it, list the models you serve in `models`, at least one from the coordinator's catalog; they never change, and you get calls of up to 4096 tokens.
3. Receive:
   - `{"t":"job","id":"<uuid>","body":{...},"timeout_secs":120}`: run the OpenAI chat body against your local server; `body.model` is one of the ids you sent. The coordinator stops waiting after `timeout_secs`.
   - `{"t":"cancel","id":"<uuid>"}`: stop that job; no reply needed.
   - `{"t":"models","models":[{"id":"...","url":"https://huggingface.co/...","sha256":"...","size":1107457856,"context":500000,"memory":8300000000}]}`: with `reports`, what the owner picked on the site. It comes at the start and after each change, always as the whole list. Download what's new, check it, and stop serving what's gone. `memory` is what one call of `context` tokens takes in bytes, the file included.
4. With `reports`, send `{"report":[{"id":"...","state":"downloading","percent":43}]}` when something changes, always for all picked models. `state` is `waiting`, `downloading`, `starting`, `ready` (with `context`, the longest call you take) or `failed` (with `error`, which the owner sees). Only models that are `ready` get calls.
5. Answer each job with `{"id":"<uuid>","ok":true,"body":{...}}` where `body` is an OpenAI chat completion with `choices[*].message.content`. Include `usage` if you have it; the coordinator measures the answer itself. An answer with no content and no tool calls counts as a failure. Keep the message under 4 MiB or the connection is dropped. On failure send `ok:false` and a body such as `{"error":"..."}`.
6. The coordinator pings every 20 seconds. Answer with a pong (WebSocket libraries do it for you), or it drops the connection after a minute of silence. If you hear nothing for a minute, reconnect. Binary frames are ignored.

Do not exceed `capacity` concurrent jobs; the coordinator will not send more.
