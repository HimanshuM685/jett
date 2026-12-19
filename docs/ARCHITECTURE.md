# Architecture

## Components

| Crate / dir | Role |
|---|---|
| `jett-coordinator` | HTTP API for callers, WebSocket endpoint for nodes, x402 paywall, routing, billing, receipt signing. Holds no model weights. `lib.rs` has the logic (so tests can drive it), `x402.rs` the payment protocol, `main.rs` only wires config. |
| `jett-node` | Contributor client. Connects outbound, receives jobs, calls a local OpenAI-compatible server, returns results. |
| `jett-proto` | Wire types: `Hello`, `Job`, `ToNode` (`Job` or `Cancel`), `JobResult`. JSON over WebSocket text frames. |
| `examples/` | `pay.mjs` (paying client), `verify_receipt.mjs` (receipt check). |

## Request flow

1. Caller posts a chat request. The coordinator normalises it (`stream=false`, `max_tokens` default 1024 and cap 4096, forwards only an allowlist of fields so a caller cannot widen the work).
2. **Price.** `reserve = bytes(normalised body)/3 + 1 + max_tokens`; `amount = ceil(reserve * price_per_1k / 1000)` in asset base units. No `PAYMENT-SIGNATURE`: respond 402 with the requirements.
3. **Check the payment, before any work.** Decode the header, require `accepted` to equal our requirements (scheme, network, amount, asset, payTo), reject a payment already seen, then ask the facilitator's `/verify` using our requirements (so an underpaying transaction fails there). Any failure is a 402 and no node is touched.
4. **Route.** Pick a node serving the requested `model` with a free slot (`inflight < capacity`), fewest jobs in flight, round-robin on ties.
5. **Dispatch.** Send the job over the node's WebSocket. Up to 3 attempts across different nodes: a node that disconnects mid-job, or does not answer within the timeout, is skipped and the next one tried. Nothing is settled yet, so retrying is safe.
6. **Measure.** An answer with no content and no tool calls is a 502. Otherwise the node's slot is freed and the coordinator concatenates `choices[*].message.content` and estimates its tokens itself. `billed = prompt estimate + max(node-reported completion tokens, measured)`, capped at the reservation. A node whose report differs from the measurement by more than 20% is logged.
7. **Settle.** Call the facilitator's `/settle`. Success returns the Stellar transaction hash. Only then is the answer released.
8. **Receipt.** Sign `jett-receipt-v2|job|payer|node|model|tokens|sha256(request)|sha256(response)|x402_tx|ts` with ed25519 and return it with the answer and the `PAYMENT-RESPONSE` header.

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

## Trust model (current)

| Party | Can do |
|---|---|
| Coordinator operator | Read all prompts and answers, withhold answers, forge receipts (holds the signing key), keep all payments. |
| Node operator | Read prompts routed to it, return wrong answers. Cannot raise what it earns above the reservation, and a lie in its token count is overridden by measurement. |
| Caller | Spend only what it signs. Cannot widen the work a node does, replay a payment, or get an answer without a valid payment. |
| Facilitator | Sees payments before the network does and can refuse to settle. |

## Known gaps

- Contributors are not paid on-chain; payments land in one coordinator account.
- Shared node token: no per-node identity, no stake. A leaked token lets anyone register nodes.
- Token counts are a byte heuristic.
- No check that a node runs the model it names.
- In-memory state; no streaming.
- Plain HTTP/WS; TLS comes from a reverse proxy.
- Cancelled work is free to the caller: a caller can drop the connection just before a node finishes.

## Planned

- **Soroban `jett-settle` contract:** per-epoch payouts to nodes, claimable by the node, with a Merkle root of receipts so inclusion can be checked on-chain. Nodes register a Stellar payout address.
- **Per-node keys:** nodes sign a challenge with their payout key.
- **Model honesty:** canary prompts at temperature 0 compared with known hashes; a spot check, not proof.
- **Tokenizer-based counting, streaming, persistence of unsettled earnings.**
- **Sharding** for models too large for one device, and hardware attestation tiers, later.
