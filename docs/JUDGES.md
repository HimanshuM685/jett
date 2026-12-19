# Likely questions, with honest answers

**What happens on Stellar for each request, and where is the tx hash?**
Each paid call is one x402 `exact` settlement: a SEP-41 USDC `transfer` from the caller to the coordinator account, submitted by the facilitator with fees sponsored. The hash is returned in the `PAYMENT-RESPONSE` header and in `jett_receipt.fields.x402_tx`, and is recorded in [onchain.md](onchain.md). Node payouts are not on-chain yet.

**How do you know a node ran the model it claims?**
We don't, yet. Receipts bind the request hash and the response hash, so a caller can show what it was sent. Planned: canary prompts at temperature 0 compared against known outputs. That is a spot check, not proof of inference.

**What stops a node billing zero tokens, or the maximum?**
The coordinator counts the answer's tokens itself (a byte-based estimate, not a tokenizer) and bills the larger of its measurement and the node's report, capped at what the caller reserved. Nodes whose report differs by more than 20% are logged. A test covers a node reporting 0 tokens with a long answer.

**Why would an agent use this instead of OpenRouter, and who is the first user?**
No account and no API key: any agent with a Stellar wallet pays per call. The first user is our own agent work and the demo client in `examples/`. We have not measured demand beyond that.

**What does a contributor with one GPU earn per hour?**
Not measured. It depends on price per 1000 tokens, the node share and real tokens per second, none of which are final. Node share and payouts are not implemented, so we make no earnings claim.

**The coordinator holds the payment account and the signing key. What is decentralized?**
Compute is: nodes are independent machines that dial in. Routing, pricing, receipts and the payment account are centralized today, and the coordinator sees every prompt. Next steps: on-chain node balances claimable by nodes (Soroban), then several coordinators.

**What can be checked by the deadline?**
Commit history from Dec 20, `cargo test --workspace` (offline), the free-mode demo script, and (once recorded) the testnet transactions in [onchain.md](onchain.md). Anything not in that list is not claimed.
