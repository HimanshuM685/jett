# Likely questions, with honest answers

**What happens on Stellar for each request, and where is the tx hash?**
Each paid call is one x402 `exact` settlement: a SEP-41 USDC `transfer` from the caller to the coordinator account, submitted by the facilitator with fees sponsored. The hash is returned in the `PAYMENT-RESPONSE` header and in `jett_receipt.fields.x402_tx`, and is recorded in [onchain.md](onchain.md). Nodes are paid per epoch through the `jett-settle` Soroban contract. It is written and tested but has no on-chain transactions yet.

**How do you know a node ran the model it claims?**
We don't, yet. Receipts bind the request hash and the response hash, so a caller can show what it was sent. Planned: canary prompts at temperature 0 compared against known outputs. That is a spot check, not proof of inference.

**What stops a node billing zero tokens, or the maximum?**
The coordinator counts the answer's tokens itself with the model's own tokenizer and bills the larger of its measurement and the node's report, capped at what the caller reserved. Nodes whose report differs by more than 20% are logged. A test covers a node reporting 0 tokens with a long answer.

**Why would an agent use this instead of OpenRouter, and who is the first user?**
No account and no API key: any agent with a Stellar wallet pays per call. The first user is our own agent work and the demo client in `examples/`. We have not measured demand beyond that.

**What does a contributor with one GPU earn per hour?**
At the placeholder price, about 0.015 to 0.02 USDC, and only if it is busy the whole hour and callers reserve exactly what they use. That is measured speed x price per 1000 tokens (0.0001 USDC) x the node share (80%). So today's price is for testing; the operator sets real ones in `models.json`. Payout is `claim` on `jett-settle`.

Measured 2026-12-21 on an Apple M5 laptop (16 GB, on battery), one request at a time, median of 5 answers of up to 400 tokens, models already loaded:

| Model (Q4_K_M) | Tokens/s |
|---|---|
| `qwen2.5-1.5b-instruct` | 54 |
| `smollm2-1.7b-instruct` | 52 |
| `llama-3.2-1b-instruct` | 69 |

**The coordinator holds the payment account and the signing key. What is decentralized?**
Compute is: nodes are independent machines that dial in. Routing, pricing, receipts and the payment account are centralized today, and the coordinator sees every prompt. Once an epoch is posted, node balances sit in the contract and only the node can claim them. Next step: several coordinators.

**What can be checked by the deadline?**
Commit history from Dec 20, `cargo test --workspace` and the contract tests (offline), the models answering locally (`real_models` test), and (once recorded) the testnet transactions in [onchain.md](onchain.md). Anything not in that list is not claimed.
