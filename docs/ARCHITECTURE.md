# Architecture

## Components

| Crate / dir | Role |
|---|---|
| `jett-coordinator` | HTTP API for callers, WebSocket endpoint for nodes, x402 paywall, routing, billing, receipt signing. Holds no model weights. `lib.rs` has the logic (so tests can drive it), `x402.rs` the payment protocol, `catalog.rs` the models with their prices and tokenizers, `db.rs` the Postgres queries (credit, keys, top-ups, jobs), `main.rs` only wires config. |
| `jett-node` | Contributor client. Reads the models from a local OpenAI-compatible server, connects outbound, receives jobs, calls that server, returns results. |
| `jett-proto` | Wire types: `Hello`, `Job`, `ToNode` (`Job` or `Cancel`), `JobResult`. JSON over WebSocket text frames. |
| `web/` | Next.js app: Google sign-in (Neon Auth), top-up with Freighter, API keys, node tokens, payout address, public contributors page. `scripts/payout.mjs` pays nodes. |
| `db/migrations` | Postgres schema. The coordinator applies it at start; the web app and payout script use the same tables. |
| `models.json` | The catalog: for each model its download, hashes, context, output limit and price. The coordinator refuses to start if a tokenizer is missing or its hash differs. |
| `scripts/` | `fetch-models.sh` (verified downloads), `llama.sh` (one `llama-server` for all models), `demo.sh` (everything on one machine). |
| `examples/` | `pay.mjs` (per-call x402 client), `topup.mjs` (buy credit), `verify_receipt.mjs` (receipt check). |

## Request flow

A call carries either an account (`Authorization: Bearer jett_sk_...`, or the web app's internal token plus a user id) or an x402 payment. Steps 2, 3 and 7 differ; the rest is the same.

1. Caller posts a chat request for a model in the catalog (404 otherwise). The coordinator normalises it (`stream=false`, `max_tokens` default 1024 and capped at the model's limit, forwards only an allowlist of fields so a caller cannot widen the work).
2. **Price.** `reserve = prompt tokens + max_tokens`, counted with the model's tokenizer; more than the model's context is a 400. `amount = ceil(reserve * price_per_1k / 1000)` in asset base units, at that model's price. x402 without `PAYMENT-SIGNATURE`: respond 402 with the requirements.
3. **Account: hold the credit.** One statement debits `accounts.balance` (only if it covers the amount) and inserts a `holds` row. Not enough: 402 "insufficient credit". A drop guard gives it back on every failure path.
   **x402: check the payment, before any work.** Decode the header, require `accepted` to equal our requirements (scheme, network, amount, asset, payTo), reject a payment already seen, then ask the facilitator's `/verify` using our requirements (so an underpaying transaction fails there). Any failure is a 402 and no node is touched.
4. **Route.** Pick a node serving the requested `model` with a free slot (`inflight < capacity`), fewest jobs in flight, round-robin on ties.
5. **Dispatch.** Send the job over the node's WebSocket. Up to 3 attempts across different nodes: a node that returns an error, disconnects mid-job, or does not answer within the timeout, is skipped and the next one tried. Nothing is settled yet, so retrying is safe.
6. **Measure.** An answer with no content and no tool calls is a 502. Otherwise the node's slot is freed and the coordinator counts the answer's tokens (`choices[*].message.content`, plus any `tool_calls` as JSON) with the model's tokenizer. `billed = prompt tokens + measured`, capped at the reservation. The node's report is never billed; one that differs from the measurement by more than 20% is logged. If counting fails, the caller gets a 500 and pays nothing.
7. **Charge.** Account: `charged = ceil(billed * price_per_1k / 1000)`, at most the hold; the rest goes back. x402: call the facilitator's `/settle`; success returns the Stellar transaction hash and `charged = amount`. Only then is the answer released.
8. **Receipt and record.** Sign `jett-receipt-v3|job|payer|node_payout|model|tokens|sha256(request)|sha256(response)|x402_tx|ts` with ed25519. One transaction ends the hold, refunds what was not used and inserts the `jobs` row: charged, the node owner's share (`JETT_NODE_SHARE` percent), the fee, the receipt. If that insert fails on the credit path the whole hold is returned and the caller gets 503. What a node says about its token count changes nothing. It can still pad the answer itself, up to `max_tokens`.

## Failure handling

- **Job fails, times out or all nodes fail:** the payment is never settled. The signed payment can be sent again (until it expires).
- **Caller disconnects or the job times out:** the node slot is freed and a `Cancel` is sent; the node aborts its local request.
- **Facilitator refuses to settle a good answer:** the answer is withheld (402) and the payment stays marked used.
- **Settlement outcome unknown** (timeout, 5xx, or submitted but not confirmed): 424 with the transaction hash if known, and no new payment terms, because the transfer may still land. There is no on-chain lookup yet, so the answer is withheld.
- **Facilitator never processed the settlement** (connection refused, rate limit, bad key): 502, and the payment can be used again.
- **Top-up outcome unknown** (424): not credited. The log line `TOP-UP OUTCOME UNKNOWN` names the payer; the operator checks the hash and credits by hand.
- **Coordinator crash mid-call:** the caller's `holds` row stays. A sweep, at start and every minute, refunds holds older than any call can run (3 x `JETT_JOB_TIMEOUT_SECS` + 120 s). A call that finishes after its hold was refunded charges nothing.
- **Coordinator restart:** on SIGTERM it stops accepting requests and finishes those in flight. Compose allows 8 minutes; raise `stop_grace_period` along with `JETT_JOB_TIMEOUT_SECS`.
- **Replay:** the (address, nonce) of each payment's signed auth entries is kept while in flight and after settlement attempts. The same signed payment cannot buy a second answer.
- **Result from the wrong node** is ignored: a result counts only from the node the job was sent to.
- **Hung local server:** the coordinator cancels the job after `JETT_JOB_TIMEOUT_SECS`. That limit is also sent with the job, and the node's HTTP client enforces it as a backstop.

Guards (`Dispatch`, `PayGuard`, `Hold`) are drop guards, so every exit path, including cancelled requests, releases slots and the payment mark.

## Payments

x402 v2, `exact` scheme on Stellar (SEP-41 token transfer authorised by a signed Soroban auth entry). The facilitator (OpenZeppelin "Built on Stellar" on testnet) sponsors fees, re-simulates and submits the transaction. The coordinator never holds a client key and never builds transactions; it only relays `PaymentPayload` to the facilitator over HTTP. `JETT_PAY_TO` receives the USDC.

## Accounts and nodes

- A user signs in with Google through Neon Auth. The web app creates an `accounts` row and lets them create API keys and node tokens. Only a sha256 of each is stored; the key is shown once.
- A node connects with `Bearer jett_nt_...`. The coordinator looks up the owner and refuses the node (403) until the owner has a valid `G...` payout address with a trustline for the payout asset.
- Earnings are a view: `contributor_totals.owed` = sum of `jobs.node_share` minus payouts not `failed`. There is no second balance to drift.

## Node payouts

`web/scripts/payout.mjs`, run by the operator with the treasury key in `STELLAR_SECRET`:

1. Takes a Postgres advisory lock, so two runs cannot overlap.
2. Resolves earlier `pending` payouts: a hash found on Horizon is `sent` (or `failed` if the transaction failed); one still missing after its 5-minute time limit can never land and is `failed`. One that could still land stops the run.
3. Builds one transaction with a payment per contributor owed at least `JETT_PAYOUT_MIN` (up to 100), skipping addresses without the trustline or that need a memo, and checks the treasury can cover it.
4. Saves the rows as `pending` with the transaction hash, then submits. A rejected transaction marks them `failed`; if only some destinations caused it, the others are paid in a new transaction right away. An unknown outcome leaves them `pending` for the next run.

So a crash at any point pays nobody twice: `pending` already counts as paid, and the time limit decides it for good.

## Trust model (current)

| Party | Can do |
|---|---|
| Coordinator operator | Read all prompts and answers, withhold answers, forge receipts (holds the signing key), edit credit balances and earnings in the database, keep the treasury's money until payouts run. |
| Node operator | Read prompts routed to it, return wrong answers. Cannot raise what it earns above the reservation, and a lie in its token count is overridden by measurement. |
| Caller | Spend only what it signs. Cannot widen the work a node does, replay a payment, or get an answer without a valid payment. |
| Facilitator | Sees payments before the network does and can refuse to settle. |

## Known gaps

- Custodial: credit lives in the database and the treasury holds the money; nodes rely on the operator to run payouts. Nothing has run on testnet yet.
- A leaked node token lets anyone serve as that account's node until it is revoked. No stake.
- Prompt tokens are counted over the request JSON, not the chat template the node renders, so they differ slightly from the model server's number.
- No check that a node runs the model it names.
- Routing state and the replay guard are in memory; no streaming.
- Plain HTTP/WS; TLS comes from a reverse proxy.
- Cancelled work is free to the caller: a caller can drop the connection just before a node finishes.

## Planned

- **Node in its own repository**, in a hardened container.
- **Scheduled payouts.**
- **Model honesty:** canary prompts at temperature 0 compared with known hashes; a spot check, not proof.
- **Streaming.**
- **Sharding** for models too large for one device, and hardware attestation tiers, later.
