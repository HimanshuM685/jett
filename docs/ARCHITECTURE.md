# Architecture

## Components

| Crate / dir | Role |
|---|---|
| `jett-coordinator` | HTTP API for callers, WebSocket endpoint for nodes, x402 paywall, routing, billing, receipt signing. Holds no model weights. `lib.rs` has the logic (so tests can drive it), `x402.rs` the payment protocol, `catalog.rs` the models with their prices and tokenizers, `ledger.rs` unpaid node earnings and receipt Merkle trees, `main.rs` only wires config. |
| `jett-node` | Contributor client. Reads the models from a local OpenAI-compatible server, connects outbound, receives jobs, calls that server, returns results. |
| `jett-proto` | Wire types: `Hello`, `Job`, `ToNode` (`Job` or `Cancel`), `JobResult`. JSON over WebSocket text frames. |
| `contracts/jett-settle` | Soroban contract that holds node balances: `post_epoch` (admin), `claim` (node). Its own Cargo workspace. |
| `scripts/settle.sh` | Posts a batch of earnings to the contract through the Stellar CLI. |
| `models.json` | The catalog: for each model its download, hashes, context, output limit and price. The coordinator refuses to start if a tokenizer is missing or its hash differs. |
| `scripts/` | `fetch-models.sh` (verified downloads), `llama.sh` (one `llama-server` for all models), `demo.sh` (everything on one machine). |
| `examples/` | `pay.mjs` (paying client), `verify_receipt.mjs` (receipt check). |

## Request flow

1. Caller posts a chat request for a model in the catalog (404 otherwise). The coordinator normalises it (`stream=false`, `max_tokens` default 1024 and capped at the model's limit, forwards only an allowlist of fields so a caller cannot widen the work).
2. **Price.** `reserve = prompt tokens + max_tokens`, counted with the model's tokenizer; more than the model's context is a 400. `amount = ceil(reserve * price_per_1k / 1000)` in asset base units, at that model's price. No `PAYMENT-SIGNATURE`: respond 402 with the requirements.
3. **Check the payment, before any work.** Decode the header, require `accepted` to equal our requirements (scheme, network, amount, asset, payTo), reject a payment already seen, then ask the facilitator's `/verify` using our requirements (so an underpaying transaction fails there). Any failure is a 402 and no node is touched.
4. **Route.** Pick a node serving the requested `model` with a free slot (`inflight < capacity`), fewest jobs in flight, round-robin on ties.
5. **Dispatch.** Send the job over the node's WebSocket. Up to 3 attempts across different nodes: a node that returns an error, disconnects mid-job, or does not answer within the timeout, is skipped and the next one tried. Nothing is settled yet, so retrying is safe.
6. **Measure.** An answer with no content and no tool calls is a 502. Otherwise the node's slot is freed and the coordinator concatenates `choices[*].message.content` and counts its tokens with the model's tokenizer. `billed = prompt tokens + max(node-reported completion tokens, measured)`, capped at the reservation. A node whose report differs from the measurement by more than 20% is logged.
7. **Settle.** Call the facilitator's `/settle`. Success returns the Stellar transaction hash. Only then is the answer released.
8. **Receipt.** Sign `jett-receipt-v3|job|payer|node_payout|model|tokens|sha256(request)|sha256(response)|x402_tx|ts` with ed25519 and return it with the answer and the `PAYMENT-RESPONSE` header. The node's payout address is credited `JETT_NODE_SHARE` percent of the amount paid. That amount is fixed before the job runs, so a node cannot raise its earnings by misreporting tokens.

## Failure handling

- **Job fails, times out or all nodes fail:** the payment is never settled. The signed payment can be sent again (until it expires).
- **Caller disconnects or the job times out:** the node slot is freed and a `Cancel` is sent; the node aborts its local request.
- **Facilitator refuses to settle a good answer:** the answer is withheld (402) and the payment stays marked used.
- **Settlement outcome unknown** (timeout, 5xx, or submitted but not confirmed): 424 with the transaction hash if known, and no new payment terms, because the transfer may still land. There is no on-chain lookup yet, so the answer is withheld.
- **Facilitator never processed the settlement** (connection refused, rate limit, bad key): 502, and the payment can be used again.
- **Coordinator restart:** on SIGTERM it stops accepting requests and finishes those in flight. Compose allows 8 minutes; raise `stop_grace_period` along with `JETT_JOB_TIMEOUT_SECS`.
- **Replay:** the (address, nonce) of each payment's signed auth entries is kept while in flight and after settlement attempts. The same signed payment cannot buy a second answer.
- **Result from the wrong node** is ignored: a result counts only from the node the job was sent to.
- **Hung local server:** the coordinator cancels the job after `JETT_JOB_TIMEOUT_SECS`. That limit is also sent with the job, and the node's HTTP client enforces it as a backstop.

Credit-style guards (`Dispatch`, `PayGuard`) are drop guards, so every exit path, including cancelled requests, releases slots and the payment mark.

## Payments

x402 v2, `exact` scheme on Stellar (SEP-41 token transfer authorised by a signed Soroban auth entry). The facilitator (OpenZeppelin "Built on Stellar" on testnet) sponsors fees, re-simulates and submits the transaction. The coordinator never holds a client key and never builds transactions; it only relays `PaymentPayload` to the facilitator over HTTP. `JETT_PAY_TO` receives the USDC.

## Node payouts

1. The ledger collects credits and receipt hashes and saves them to `JETT_STATE_FILE` after each paid call.
2. `scripts/settle.sh` asks the coordinator to freeze the batch, calls `post_epoch` signed by the admin account, then marks the batch posted. The coordinator never holds the admin's Stellar secret.
3. `post_epoch` pulls the exact total from the admin account in the same transaction, so balances are always covered. Epochs go up by one, so none can be replayed.
4. If the script dies after posting, the next run finds the same root on-chain and only marks the batch.
5. The node calls `claim`. Only its own signature can move its balance.

## Trust model (current)

| Party | Can do |
|---|---|
| Coordinator operator | Read all prompts and answers, withhold answers, forge receipts (holds the signing key), keep payments until an epoch is posted. Cannot take back a posted balance. |
| Node operator | Read prompts routed to it, return wrong answers. Cannot raise what it earns above the reservation, and a lie in its token count is overridden by measurement. |
| Caller | Spend only what it signs. Cannot widen the work a node does, replay a payment, or get an answer without a valid payment. |
| Facilitator | Sees payments before the network does and can refuse to settle. |

## Known gaps

- Payments land in one coordinator account; nodes rely on the operator to post epochs. Nothing is deployed yet.
- One epoch holds every unpaid address, so a very large batch could exceed Stellar's per-transaction limits.
- Shared node token: no per-node identity, no stake. A leaked token lets anyone register nodes.
- Prompt tokens are counted over the request JSON, not the chat template the node renders, so they differ slightly from the model server's number.
- No check that a node runs the model it names.
- Routing state and the replay guard are in memory; no streaming.
- Plain HTTP/WS; TLS comes from a reverse proxy.
- Cancelled work is free to the caller: a caller can drop the connection just before a node finishes.

## Planned

- **Per-node keys:** nodes sign a challenge with their payout key.
- **Model honesty:** canary prompts at temperature 0 compared with known hashes; a spot check, not proof.
- **Streaming.**
- **Sharding** for models too large for one device, and hardware attestation tiers, later.
