# Questions we expect, and our honest answers

These are the questions we'd ask if we were judging Jett. Where the answer is "we haven't done that yet", we say so.

## What happens on Stellar, and where are the transaction hashes?

Three kinds of transaction touch Stellar, and none of them uses a contract of our own.

A top-up is one x402 payment: a USDC transfer from the user's wallet to Jett's treasury. The facilitator submits it and pays the fee. Its hash is the key of the top-up's row in our database, so the same payment can never be credited twice.

A call paid without an account is the same kind of transfer, one per call. Its hash comes back in the `PAYMENT-RESPONSE` header and in the receipt, as `jett_receipt.fields.x402_tx`.

A payout is one transaction from the treasury, with a payment to each contributor in it.

Calls paid from credit don't get a transaction each. They're rows in Postgres, and they show up on the contributors page. Every hash will be listed in [onchain.md](onchain.md). We haven't run on testnet yet, so that page is still empty.

## How do you know a node ran the model it says it did?

We don't, yet. Each receipt records a hash of the request and a hash of the answer's text, so a caller can prove what they were given. Tool calls aren't covered by that hash yet. We plan to send nodes known prompts at temperature 0 and compare the answers. That would be a spot check, not a proof.

## Can a node charge for tokens it didn't produce?

Not by lying about the count. The coordinator counts every answer itself, with the model's own tokenizer, and that count is the bill, capped at what the caller reserved. The number the node reports is only compared and logged. Our tests send a long answer reported as 0 tokens, and a five-letter answer reported as 9,999,999 tokens, and both are billed at the real count.

What a node can still do is pad a real answer with extra text, up to `max_tokens`. We don't catch that.

## Why top up with x402 instead of paying for every call?

Paying per call works well for agents, and Jett still supports it. Each of those payments is at least 0.01 USDC, though, which is far more than a short answer costs. But most developers want an API key, and they want to pay for the tokens they used, not the most a call could have used. A top-up is one transaction on Stellar. After that, the coordinator can charge each call exactly.

## Why no smart contract?

Paying contributors is a list of transfers. Stellar does that natively, with up to 100 payments in one transaction. The hard part is never paying anyone twice, and the payout script handles that: each transaction has a time limit, and its hash is saved before it's sent. A contract would have added a deployment, an audit and another tool to keep up to date, without a guarantee we don't already have. Either way, the coordinator decides who earned what.

The test that shows a payout isn't sent twice is "an unknown outcome that later lands is not paid again", in [payout.test.mjs](../web/scripts/payout.test.mjs).

## Why does Jett hold wallets for Google users?

So that someone with no Stellar wallet can still top up, get paid for a node and withdraw, in one click each. Their wallet's key is encrypted with `JETT_WALLET_KEY` and never leaves the server. Anyone who wants to hold their own key signs in with Freighter instead: Jett then only learns the address, and every top-up is approved in the extension. On mainnet, holding keys for people would need much more than encryption, and we say so in the docs.

## Why would an agent use this instead of OpenRouter? Who's the first user?

Because it doesn't need an account. Any agent with a Stellar wallet can pay per call. Our first users are our own agents and the demo clients in `examples/`. We haven't measured demand beyond that.

## What does someone running a node earn?

About 0.015 to 0.02 USDC an hour, and only if their node is busy the whole hour. That's the speed we measured, times 0.10 USDC per million tokens, times the node's 80% share. It's for one request at a time, counting answer tokens only.

That's very little, and on a bigger machine it may not cover the electricity. We can't charge much more, because 0.10 is already what hosted APIs ask for models this small (the [README](../README.md#models-prices-and-what-a-node-earns) has the sources). So a node makes sense on a machine that's switched on anyway. Jett's point isn't high pay or the lowest price. It's that an agent can pay per call with no signup, and that anyone can serve. Bigger models would pay better. The biggest one on offer today is `spark-x2.5-4b`.

Payouts are plain USDC payments, sent once someone is owed more than `JETT_PAYOUT_MIN`.

We measured these speeds on 21 December 2026, on an Apple M5 laptop with 16 GB, running on battery. It was one request at a time, with the models already loaded, and each number is the median of 5 answers of up to 400 tokens.

| Model (Q4_K_M) | Tokens per second |
|---|---|
| `qwen2.5-1.5b-instruct` | 54 |
| `smollm2-1.7b-instruct` | 52 |
| `llama-3.2-1b-instruct` | 69 |

We measured these three models on 31 December 2026, on the same laptop (the Spark models on battery, Qwen plugged in), with room for 100,000 tokens of context. Again it's the median of 5 answers of 400 tokens.

| Model (Q4_K_M) | Tokens per second |
|---|---|
| `spark-x2.5-1.7b` | 45 |
| `spark-x2.5-4b` | 19 |
| `qwen3.5-4b` | 24 |

The longest call we ran was 499,320 tokens, with `spark-x2.5-1.7b` through a real node. It took 60 minutes on that laptop, and the answer, one line hidden in the text, was right.

## The coordinator holds the money and the signing key. So what's decentralized?

The compute is. Nodes are independent machines that connect in. Routing, pricing, receipts, credit balances and the treasury are all central today, and the coordinator sees every prompt.

What anyone can check is the money. Every top-up and every payout is a public Stellar transaction, so the totals can be compared with the contributors page. The next step would be several coordinators.

## What can we check ourselves before the deadline?

These, and nothing we don't list:

- the commit history, starting 20 December. The tag `baseline-2026-12-25` separates what existed on 25 December from what came after ([summary](../README.md#what-was-built-when))
- `cargo test --workspace`, and `npm test` in `web/`, both against a local Postgres
- the models answering through a real node, in the `real_models` test (it needs [jett-node](https://github.com/HimanshuM685/jett-node) next to this repository)
- the testnet transactions in [onchain.md](onchain.md), once we've recorded them
