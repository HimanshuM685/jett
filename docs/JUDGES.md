# Likely questions, with honest answers

**What happens on Stellar for each request, and where is the tx hash?**
Three kinds of transaction, no contract of our own:
- A **top-up** is one x402 `exact` settlement: a SEP-41 USDC `transfer` from the user's wallet to the treasury, submitted by the facilitator with fees sponsored. The hash is the primary key of the top-up row, so it is credited once.
- A **keyless call** is the same kind of settlement, per call. The hash is in the `PAYMENT-RESPONSE` header and `jett_receipt.fields.x402_tx`.
- A **payout** is one Stellar transaction with a `payment` operation per contributor, from the treasury.
Calls paid from credit have no transaction each; they are rows in Postgres, shown on the contributors page. All hashes go in [onchain.md](onchain.md). None has run on testnet yet.

**How do you know a node ran the model it claims?**
We don't, yet. Receipts bind the request hash and the response hash, so a caller can show what it was sent. Planned: canary prompts at temperature 0 compared against known outputs. That is a spot check, not proof of inference.

**What stops a node billing zero tokens, or the maximum?**
The coordinator bills its own count of the answer, made with the model's own tokenizer and capped at what the caller reserved. The node's report is only compared and logged. Tests cover a node reporting 0 tokens for a long answer and 9,999,999 for a short one. What this does not stop: a node can pad the answer itself, up to `max_tokens`.

**Why x402 for top-ups instead of per call only?**
A Stellar transaction per call is fine for agents, but people want an API key and to pay for tokens used, not reserved. Top-ups keep one on-chain transaction per deposit and let the coordinator meter exactly. Agents can still pay per call.

**Why no smart contract?**
Paying nodes is a list of transfers. Plain payment operations do that, up to 100 per transaction, and the payout script makes it idempotent with a time-limited transaction whose hash is saved first. A contract would add a deploy, an audit and CLI version pinning for no new guarantee while the coordinator already decides who earned what. The test for not paying twice is "an unknown outcome that later lands is not paid again" in [payout.test.mjs](../web/scripts/payout.test.mjs).

**Why would an agent use this instead of OpenRouter, and who is the first user?**
No account needed: any agent with a Stellar wallet pays per call. The first user is our own agent work and the demo client in `examples/`. We have not measured demand beyond that.

**What does a contributor with one GPU earn per hour?**
About 0.015 to 0.02 USDC, and only if it is busy the whole hour: measured speed x 0.10 USDC per 1M tokens x the node share (80%), one request at a time, answer tokens only. That is very little, and may not cover the electricity of a larger machine. We cannot charge much more: 0.10 is already what hosted APIs ask for models this small ([README](../README.md#models)). Running a node makes sense on hardware that is on anyway. The point of Jett is not a high income or the lowest price; it is that an agent can pay per call with no signup, and that anyone can serve. Better pay needs larger models, which the catalog allows but we have not tried. Payout is a plain USDC payment once the node's account is owed more than `JETT_PAYOUT_MIN`.

Measured 2026-12-21 on an Apple M5 laptop (16 GB, on battery), one request at a time, median of 5 answers of up to 400 tokens, models already loaded:

| Model (Q4_K_M) | Tokens/s |
|---|---|
| `qwen2.5-1.5b-instruct` | 54 |
| `smollm2-1.7b-instruct` | 52 |
| `llama-3.2-1b-instruct` | 69 |

**The coordinator holds the payment account and the signing key. What is decentralized?**
Compute is: nodes are independent machines that dial in. Routing, pricing, receipts, credit balances and the treasury are centralized today, and the coordinator sees every prompt. Every top-up and payout is a public transaction, so totals can be checked against the contributors page. Next step: several coordinators.

**What can be checked by the deadline?**
Commit history from Dec 20, `cargo test --workspace` and `npm test` in `web/` (against a local Postgres), the models answering locally (`real_models` test), and (once recorded) the testnet transactions in [onchain.md](onchain.md). Anything not in that list is not claimed.
