# Jett

[![CI](https://github.com/HimanshuM685/jett/actions/workflows/ci.yml/badge.svg)](https://github.com/HimanshuM685/jett/actions/workflows/ci.yml)

Jett is an AI inference API that you pay for in USDC on Stellar. The answers come from small open models running on other people's computers, and those people get paid for every answer their machine gives.

It works like any OpenAI-style chat API. You can top up credit and use an API key, or, if you're an agent with a wallet and no account, pay for each call as you make it.

**Where we are:** this is a hackathon project on Stellar testnet. The whole flow works and is tested on our machines, against a real Postgres database and stand-ins for the payment service and the Stellar network. We haven't run it against the real testnet yet, so there are no transaction hashes to show you. The list of [what isn't finished](#what-isnt-finished) is honest; please read it before you rely on anything here.

The web app has its own docs at `/docs`: getting started, running a node, the API, and running your own Jett. This README is the overview for people reading the code.

## Why we built it

AI agents are starting to call other services on their own. Most AI APIs want a human to sign up, add a card and paste an API key somewhere. An agent can't do that, but it can hold a Stellar wallet. So we wanted an API an agent can pay for with nothing but that wallet.

The other half is supply. Plenty of laptops and desktops sit idle most of the day, and a 1 to 2 billion parameter model runs fine on them. Jett lets anyone with a spare machine serve those models and earn a little for it. Their machine connects out to Jett, so it works from behind a home router.

## How it works

```mermaid
flowchart LR
    subgraph callers["Callers"]
        dev["Developer or app<br/>(API key)"]
        agent["Agent with a wallet<br/>(no account)"]
    end
    web["Web app<br/>sign-in, top-up, keys"]
    coord["Coordinator<br/>prices, routes, counts tokens,<br/>charges, signs receipts"]
    db[("Postgres<br/>balances, keys, jobs, payouts")]
    subgraph nodes["Contributor machines"]
        n1["jett-node + llama-server"]
        n2["jett-node + llama-server"]
    end
    fac["x402 facilitator<br/>(stellar.007575.xyz)"]
    stellar[("Stellar testnet<br/>USDC")]
    payout["Payouts, every 5 minutes<br/>(web app, or the script)"]

    dev -->|chat request| coord
    agent -->|chat request + payment| coord
    web --> coord
    web --> db
    coord --> db
    coord <-->|"jobs over WebSocket<br/>(the node dials out)"| n1
    coord <--> n2
    coord -->|verify and settle payments| fac
    fac --> stellar
    payout --> db
    payout -->|plain USDC payments| stellar
```

The **coordinator** is the centre of Jett. It's a Rust server that takes chat requests, works out the price, and sends each job to a node that serves the model asked for. It then counts the answer's tokens itself and charges for them.

A **node** is a small program on a contributor's machine. It keeps a WebSocket connection open to the coordinator and passes each job to a local `llama-server`, the model server from llama.cpp. It has its own repository, [jett-node](https://github.com/HimanshuM685/jett-node); this one holds the coordinator and the web app.

The **web app** is where people sign in, with Google or a Stellar wallet, top up, withdraw, create API keys, and set up their node. **Postgres** holds the balances, keys and a record of every answered call. API keys (`jett_sk_...`) and node tokens (`jett_nt_...`) are passwords kept in Postgres, not tokens on Stellar: the only asset Jett moves is USDC, and XLM only pays network fees.

Payments go through an **x402 facilitator**. [x402](https://www.x402.org/) is a way to pay for a web request: the server answers `402 Payment Required` with a price, and the client sends the request again with a signed payment attached. The facilitator is a service that checks those payments and submits them to Stellar. Jett uses [stellar.007575.xyz](https://stellar.007575.xyz/docs), which needs no account or key.

Here's a call with an API key, start to finish:

1. Your request reaches the coordinator. It counts the prompt's tokens with the model's own tokenizer and works out the most the call could cost (the prompt plus `max_tokens`).
2. It sets that amount aside from your balance. We call this a hold.
3. It sends the job to a random node that serves that model and has a free slot. A follow-up in a conversation goes back to the node that answered before. If the node fails or goes quiet, it tries another, up to three in all.
4. When the answer comes back, the coordinator counts its tokens. It never takes the node's word for that number.
5. You're charged for the tokens actually used, and the rest of the hold goes back to your balance. If the call failed, you pay nothing.
6. You get the answer with a receipt, signed by the coordinator, that you can check later.

[docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) goes through this in more detail, including what happens when things fail.

## Where the money goes

```mermaid
flowchart LR
    wallet["Your Stellar wallet"]
    treasury["Jett treasury account"]
    credit["Your credit in Jett"]
    earned["Node owner's earnings"]
    owner["Node owner's wallet"]

    wallet ==>|"top-up: x402 payment<br/>(on Stellar)"| treasury
    treasury -.->|same amount added| credit
    credit -.->|"each call: tokens used<br/>(in Postgres)"| earned
    treasury ==>|"payout: one transaction<br/>for up to 100 people (on Stellar)"| owner
```

Thick arrows are real Stellar transactions you can look up. Dotted arrows are bookkeeping in Postgres.

There are two ways to pay.

**With credit.** You top up once from your wallet, using Freighter in the web app or `examples/topup.mjs`. That one payment lands in Jett's treasury account and your balance goes up by the same amount. After that, each call with your API key costs only the tokens it used, and it doesn't need a Stellar transaction of its own.

**Per call, without an account.** This is for agents. Send the request with no key and you get a `402` with the price. Pay it, send the request again, and get the answer. The payment is checked before any work starts, and it's only taken after a good answer comes back. Here you pay for the full reservation (prompt plus `max_tokens`), because an x402 payment is a fixed amount signed in advance. The facilitator doesn't take payments under 0.01 USDC, so that's the least a call costs this way. With today's small models, every call comes to less than that and is charged 0.01. For many calls, credit is much cheaper.

Whichever way you pay, the node owner earns 80% of what the call cost and Jett keeps 20%. You can change the split with `JETT_NODE_SHARE`. Earnings build up in Postgres. Every 5 minutes the web app pays everyone who's owed more than `JETT_PAYOUT_MIN` (when it has the treasury's key; otherwise the operator runs [`web/scripts/payout.mjs`](web/scripts/payout.mjs)), in plain USDC payments, with up to 100 people in one Stellar transaction. The script is careful never to pay anyone twice, even if it crashes halfway. There's no smart contract: paying people is a list of transfers, and Stellar already does that well.

The public Contributors page shows every computer: whether it's online, for how long, its uptime, country, calls and earnings, with links to every payout and top-up on Stellar.

## Run it

You need Docker, a Postgres database (a free [Neon](https://neon.com) project is fine, and its Auth gives you Google sign-in) and a Stellar testnet account to be the treasury. [docs/DEPLOY.md](docs/DEPLOY.md) shows how to get each.

```bash
git clone https://github.com/HimanshuM685/jett && cd jett
cp .env.example .env && chmod 600 .env     # then fill in the six blanks
docker compose up -d --build
```

The web app is at http://localhost:3000 and the API at http://localhost:8787. To update:

```bash
git pull && docker compose up -d --build
```

`docker compose ps` says whether it's healthy, and `docker compose logs -f` shows what it's doing. The database tables are created and updated when it starts. To put it on a public server with HTTPS, follow [docs/DEPLOY.md](docs/DEPLOY.md).

Models run on contributors' computers, so add at least one, which can be this one: open **Dashboard**, then **Contributing**, add a computer, and paste the commands it gives you. You pick its models there too, and it downloads and runs them by itself. [jett-node](https://github.com/HimanshuM685/jett-node) has the details.

## Chat

Type a question on the front page. It opens in **Chat**, where past conversations are kept. You need to be signed in and have credit; each answer shows its sources and what it cost, and a long chat shows what the next message will cost. Behind it is the same call as in the API, made by the web app for the signed-in user, so the browser never holds a key.

## Use the API

With an API key from your dashboard:

```bash
curl -s https://<your-jett-host>/v1/chat/completions \
  -H "authorization: Bearer $JETT_API_KEY" -H 'content-type: application/json' \
  -d '{"model": "qwen2.5-1.5b-instruct", "max_tokens": 1000, "messages": [{"role": "user", "content": "Hello"}]}'
```

The answer is in `choices[0].message.content`, as with OpenAI. Jett adds `jett_receipt`, and `jett_receipt.fields.charged` tells you what the call cost.

### Answers with sources

Small models make things up about anything newer or rarer than what they learned. So Jett looks a question up before the model answers it: first in a short file of facts about Jett, x402, Stellar and USDC ([facts.md](crates/jett-coordinator/src/facts.md)), then on the web with [TinyFish](https://www.tinyfish.ai). The model gets the sources with the question, and you get their links in `jett_sources`. Greetings, sums, writing, translating and long texts aren't looked up.

An account has 50 free web searches a day. After that each one costs 0.005 USDC, which is what TinyFish charges. A search that fails, finds nothing, or was made in the last 24 hours is free. Your question goes to TinyFish, without your name or account. Send `"web_search": false` to keep it from being sent and to have your request reach the model exactly as you wrote it. That's also how it works without asking if you send your own system message or `tools`.

We asked four of the models 50 questions with known answers, about x402, Jett, crypto, AI, general knowledge, this year's news and things that don't exist. The questions weren't used while we wrote the instructions and facts. 31 December 2026, one answer per question, judged by a script:

| Model | Right without sources | Right with sources |
|---|---|---|
| `qwen3.5-4b` | 68% | 96% |
| `qwen2.5-1.5b-instruct` | 50% | 92% |
| `spark-x2.5-4b` | 60% | 90% |
| `spark-x2.5-1.7b` | 34% | 86% |

With 50 questions, each number can be off by about 10 points. What still goes wrong is mostly names that don't exist: three of the four explained how to install a Python package we had made up. You can repeat the test with [`eval/run.mjs`](eval/run.mjs).

### Pay per call

Without a key, send the same request and you'll get a `402` with a `PAYMENT-REQUIRED` header. A client like [`examples/pay.mjs`](examples/pay.mjs), built on `@x402/fetch` and `@x402/stellar`, pays it and sends the request again for you. `GET /v1/models` lists the models, their prices and how many nodes are serving each one right now.

Everything else is in [docs/API.md](docs/API.md): top-ups, balances, receipts, every error code, and the protocol nodes speak. If you're an AI agent, [AGENTS.md](AGENTS.md) is the short version.

## Models, prices and what a node earns

The coordinator only sells what's listed in [`models.json`](models.json). Each entry has a price, limits and a tokenizer, which is pinned to an exact version and checked against its SHA-256. It also says where nodes download the model (`gguf`, on huggingface.co only) and how much `memory` one call of the full `context` takes. Set `strict_template` to `true` if the model's chat template fails on a system message that isn't first. To add a model, add an entry and run `docker compose up -d --build`. It then shows up as a switch on every contributor's page, and nodes need no update.

| Model | Download size (Q4_K_M) | Context | Licence | Price, USDC per 1M tokens | A busy node earns per hour |
|---|---|---|---|---|---|
| `qwen3.5-4b` | 2.7 GB | 262,144 | Apache 2.0 | 0.10 | 0.007 USDC |
| `spark-x2.5-4b` | 2.6 GB | 500,000 | Apache 2.0 | 0.10 | 0.005 USDC |
| `spark-x2.5-1.7b` | 1.1 GB | 500,000 | Apache 2.0 | 0.10 | 0.013 USDC |
| `qwen2.5-1.5b-instruct` | 1.1 GB | 32,768 | Apache 2.0 | 0.10 | 0.016 USDC |
| `smollm2-1.7b-instruct` | 1.1 GB | 8,192 | Apache 2.0 | 0.10 | 0.015 USDC |
| `llama-3.2-1b-instruct` | 0.8 GB | 131,072 | Llama 3.2 Community | 0.10 | 0.020 USDC |

A node only takes calls it can handle: it works out from its memory how long a call fits, and times itself to see how long a call it can read before the coordinator gives up. Without a graphics chip it stops at 32,768 tokens. `GET /v1/models` says in `context_online` how long a call the nodes online now take.

In `models.json`, prices are written in USDC's smallest unit per 1,000 tokens. USDC has 7 decimal places, so `1000` there means 0.0001 USDC per 1,000 tokens, or 0.10 per million.

We picked 0.10 because that's what [Fireworks](https://docs.fireworks.ai/serverless/pricing) charges for models under 4 billion parameters. On 21 December 2026, [OpenRouter's price list](https://openrouter.ai/api/v1/models) had LFM-3 1.7B at $0.08 in and $0.20 out per million tokens, and Ministral 3B at $0.10 both ways. Gemma 3 4B was cheaper still, at $0.05 in and $0.10 out, and LFM-3 1.7B also has a free tier there. So Jett isn't cheaper than the hosted APIs, and we don't claim it is. What it offers is paying per call from a wallet, with no signup, and letting anyone serve.

The earnings column is honest arithmetic. It's the speed we measured on an Apple M5 laptop ([details](docs/JUDGES.md)), times the price, times the node's 80% share, for one request at a time and counting answer tokens only. It's very little money. Running a node makes sense on a machine that's on anyway, and bigger models would pay more.

## Configuration

[.env.example](.env.example) lists what you have to fill in. Everything else has a default, and you can set any of these in `.env` to change it:

| Variable | Default | What it does |
|---|---|---|
| `TINYFISH_API_KEY` | blank | Turns on web search. Without it, answers rest on the model and Jett's own facts. On TinyFish's free plan, all of Jett together gets 500 searches an hour and 30 a minute. When they're used up, questions are answered without. Their paid plan charges you for every search, also the 50 a day your users get free. |
| `JETT_NODE_SHARE` | `80` | Percent of each call's charge that goes to the node. Jett keeps the rest. |
| `JETT_PAYOUT_MIN` | `1000000` | Pay a contributor once they're owed this much, in USDC's smallest unit (0.1 USDC). |
| `JETT_PUBLIC_URL` | `http://127.0.0.1:8787` | The coordinator's address as callers and nodes see it. On a server behind NGINX, set it to `https://` plus your domain. |
| `JETT_JOB_TIMEOUT_SECS` | `120` | How long one node gets to answer before the coordinator tries another. Long prompts get a second more for every 25 tokens, and long answers one for every 10 tokens of `max_tokens` above 1,024. A call paid without an account gets 180 seconds in all, whatever this says. While another node is free to take over, it gets no extra time for a long answer and half as much for a long prompt. |
| `JETT_WEB_PORT`, `JETT_API_PORT` | `3000`, `8787` | The ports on this machine, if those are taken. |

A node's own settings are in the [jett-node README](https://github.com/HimanshuM685/jett-node#settings).

Jett runs on Stellar testnet and takes testnet USDC unless you say otherwise. To use another network, set `JETT_NETWORK` (for example `stellar:pubnet`). The testnet defaults then switch off, so you also have to set `JETT_PAYOUT_ASSET` (the token as `CODE:ISSUER`), `JETT_ASSET` (the same token's `C...` address), `STELLAR_HORIZON_URL`, `JETT_PUBLIC_URL`, `JETT_COORDINATOR_URL` and `JETT_PAYOUT_MIN`. The facilitator has mainnet payments switched off for now, so check its [status](https://stellar.007575.xyz/health) first.

## On-chain evidence

Everything runs on Stellar testnet, using testnet USDC (contract `CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA`). We'll list the treasury account and the hashes of real top-ups, calls and payouts in [docs/onchain.md](docs/onchain.md). That page is empty for now, because we haven't done the first real run yet.

## What isn't finished

We'd rather you hear the gaps from us. Jett isn't ready for real money yet.

Nothing has run on Stellar testnet yet. Every payment path is tested, but against stand-ins, so there are no real transactions to show.

Jett holds people's money. Credit balances live in our database, and the money sits in the treasury until payouts run. People who sign in with Google get a wallet whose key Jett holds, encrypted. People who sign in with Freighter keep their own key. On mainnet that would be a legal question as well as a technical one.

Payouts and withdrawals run on their own only when the server holds the treasury's key (`JETT_TREASURY_SECRET`), which makes it a hot wallet. Without it, someone has to run the payout script, and withdrawals are off.

We can't prove a node ran the model it says it did. Receipts record a hash of the request and of the answer's text (tool calls aren't covered), but nothing checks the inference itself. We plan to add spot checks with known prompts.

The coordinator is central. It sees every prompt and answer, signs the receipts, and decides who gets credited. With web search on, the question also goes to TinyFish.

If a top-up's payment outcome is unknown (the API returns `424`), it isn't credited on its own. An operator has to check the transaction on Stellar and add the credit by hand.

The list of connected nodes, and the record of payments already used, are kept in memory. After a restart, nodes reconnect on their own, and the database still refuses a Stellar transaction that already paid for something.

The node and its model server run in ordinary Docker containers. We haven't locked them down further yet.

Answers aren't streamed. You get the whole answer at once.

## What was built when

We started on 20 December 2026. The tag [`baseline-2026-12-25`](https://github.com/HimanshuM685/jett/tree/baseline-2026-12-25) marks the project as it was on 25 December, after 11 commits. [Everything since then](https://github.com/HimanshuM685/jett/compare/baseline-2026-12-25...main) is in the commits after it.

**Already there on 25 December:** the coordinator with credit, holds, x402 payments and signed receipts, the node program, a web app with Google sign-in, top-ups, API keys and contributor pages, the payout script, the example clients and the tests.

**Added since:**

- chat on the website, with saved conversations
- answers with sources, from a web search and our own notes
- sign-in with a Stellar wallet, credit withdrawals, and payouts every 5 minutes
- our own x402 facilitator in place of OpenZeppelin's
- models that contributors switch on and off from the website, uptime records, and calls of up to 500,000 tokens
- the Spark models and `qwen3.5-4b`
- the documentation pages, and an NGINX setup for the public server in place of Caddy
- the node program moved to [its own repository](https://github.com/HimanshuM685/jett-node)

## Development

```bash
cargo fmt --check && cargo clippy --workspace --all-targets -- -D warnings && cargo test --workspace
```

```bash
cd web && npm run lint && npx next typegen && npx tsc --noEmit && npm test && npm run build
```

The tests need a Postgres server they're allowed to create databases on. Set `JETT_TEST_DATABASE_URL`, or leave it unset to use `postgres://postgres@127.0.0.1:54329/postgres`.

The tests use a fake facilitator, a fake Stellar network and fake nodes, all defined in the test files. They cover payments, credit, top-ups, replayed payments, retries, timeouts, routing, billing, payouts and chats.

To run the coordinator or the web app outside Docker while you work on them, fetch the tokenizers once with `./scripts/fetch-tokenizers.sh` (it needs `curl` and `jq`), set the same `JETT_INTERNAL_TOKEN` for both, then use `cargo run` here and `node --env-file=../.env node_modules/.bin/next dev` in `web/`.

To check every model through a real node, clone jett-node next to this repository, run `cargo build` and `LLAMA_PORT=8080 ./scripts/llama.sh` there (it needs `llama-server`), then run this here. It downloads the models you don't have yet, about 7 GB for all of them:

```bash
JETT_LOCAL=http://127.0.0.1:8080 cargo test real_models -- --ignored --nocapture
```

## What's where

| Path | What it is |
|---|---|
| `crates/jett-coordinator` | The coordinator (Rust): API, payments, credit, routing, receipts. |
| `web/` | The web app (Next.js), its docs at `/docs` (`web/app/docs`), and the payout script in `web/scripts`. |
| `db/migrations` | The database schema. The coordinator applies it when it starts. |
| `models.json` | The models for sale, with their prices. |
| `scripts/` | Used by the Docker image: tokenizer downloads and the start script. |
| `examples/` | Small clients: pay per call, top up, check a receipt. |

The node, the program contributors run next to `llama-server`, is in [jett-node](https://github.com/HimanshuM685/jett-node). The messages the two send each other are defined in both repositories (`crates/jett-coordinator/src/proto.rs` here), so change them together.

More reading: [architecture](docs/ARCHITECTURE.md), [API](docs/API.md), [deploying](docs/DEPLOY.md), [on-chain evidence](docs/onchain.md), [questions judges ask](docs/JUDGES.md) and [for agents](AGENTS.md).
