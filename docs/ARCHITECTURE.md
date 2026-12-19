# Architecture

## Components

| Crate | Role |
|---|---|
| `jett-coordinator` | HTTP API for clients, WebSocket endpoint for nodes, routing, credit ledger, receipt signing. Holds no weights. |
| `jett-node` | Contributor client. Connects outbound, receives jobs, calls a local OpenAI-compatible server, returns results. |
| `jett-proto` | Wire types: `Hello`, `Job`, `ToNode` (`Job` or `Cancel`), `JobResult`. JSON over WebSocket text frames. |

## Request flow

1. Client calls `POST /v1/chat/completions` with `Authorization: Bearer <api key>`.
2. The coordinator validates the key and normalises the body: `stream=false`, `max_tokens` defaulted to 1024 and capped at 4096, `max_completion_tokens` removed.
3. **Reserve.** It computes `reserve = prompt_estimate + max_tokens` and subtracts it from the key's credit. If the balance is too low the request fails with 402 and nothing is dispatched.
4. **Route.** It picks a node that serves the requested `model` (any node if none is given), has a free slot (`inflight < capacity`), and has the fewest jobs in flight. Ties rotate round-robin.
5. **Dispatch.** The job goes to the node over its WebSocket. The coordinator records which node holds it.
6. The node posts the body to its local server and returns a `JobResult`.
7. **Settle.** The coordinator reads `usage.total_tokens` from the result. A missing or negative value fails the request (502, no charge). The charge is `min(tokens, reserve)`; the rest of the reservation is returned.
8. It signs a receipt and returns the completion with `jett_receipt` attached.

## Failure handling

- **Node disconnects mid-job:** its pending jobs are dropped and the request retries on another node, up to 3 attempts.
- **Caller disconnects or the 120s timeout hits:** the coordinator frees the node slot, sends a `Cancel`, and refunds the reservation. The node aborts the local request.
- **Node reports failure (`ok: false`):** 502, full refund.
- **Hung local server:** the node's HTTP client times out at 110s and reports failure.
- **Result from the wrong node:** ignored. A result only counts if it comes from the node the job was sent to.

Reservation and dispatch are drop guards, so every exit path (including cancelled futures) releases credit and slots.

## Receipts

Each successful response carries:

```json
"jett_receipt": {
  "msg": "jett-receipt-v1|<job id>|<node id>|<tokens>|<unix ts>",
  "sig": "<128 hex chars, ed25519 over the msg bytes>",
  "pubkey": "<64 hex chars>"
}
```

The coordinator's public key is also served at `GET /pubkey`. Receipts are the unit that will later be batched into a Merkle root for on-chain settlement. Today the coordinator attests that a node served `tokens` tokens; the node does not co-sign.

## Trust model (current)

| Party | Can do |
|---|---|
| Coordinator operator | Read all prompts and answers, mint credits, forge receipts. |
| Node operator | Read the prompts routed to it, return wrong answers. Cannot raise its token count above the request's reserve or touch credits. |
| Client | Spend only the credit on its key. |

Protections today: nodes need the shared `JETT_NODE_TOKEN`; billing is bounded by a coordinator-side ceiling; results are accepted only from the assigned node.

## Known gaps

- Shared node token, no per-node identity, no stake. A leaked token lets anyone join as a node.
- State is in memory; there is no ledger persistence.
- No verification of answer quality. Spot-checking is the next step.
- Prompt token estimate is a byte heuristic (`bytes / 3 + 1`), not a tokenizer.
- No streaming.
- Plain HTTP/WS; TLS is expected from a reverse proxy.

## Planned

- **Spot-check:** duplicate about 5% of requests to a second node with a fixed seed and temperature 0; mismatches lower trust and later slash stake.
- **Stellar settlement:** a Soroban contract holds USDC top-ups and contributor stake. Credits are metered off-chain. Per epoch the coordinator posts a Merkle root of receipts and the contract pays contributors pro rata.
- **Trust tiers:** attested hardware nodes (TEE) for private traffic; unattested nodes only for public, spot-checked traffic. Consumer-device TEEs mostly cannot cover GPU inference yet, so privacy claims will be limited to what a platform actually proves.
- **Sharding:** layer-split serving for models too large for one device, restricted to low-latency groups of nodes, since pipeline parallelism over the internet costs a network hop per token.
