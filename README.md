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
3. It sends the job to the least busy node serving that model. If the node fails or goes quiet, it tries another, up to three in all.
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

The public contributors page shows what each node has earned and been paid, with links to every top-up and payout on Stellar.

## Try it

You'll need:

- Rust, Node 22 or newer, `python3` and `jq`
- [llama.cpp](https://github.com/ggml-org/llama.cpp), for `llama-server` (`brew install llama.cpp` on a Mac)
- the [Stellar CLI](https://developers.stellar.org/docs/tools/cli)
- a Postgres database (a free [Neon](https://neon.com) project is fine)
- [jett-node](https://github.com/HimanshuM685/jett-node), cloned next to this repository: `git clone https://github.com/HimanshuM685/jett-node ../jett-node`
- about 3 GB of disk for the models
- testnet wallets holding some USDC. [examples/README.md](examples/README.md) shows how to make and fund them.

Copy the settings file and fill it in. There are six blanks, each with a comment saying where the value comes from. The demo script needs only `DATABASE_URL`, `JETT_PAY_TO` and `JETT_SIGNING_KEY`; the web app needs the rest.

```bash
cp .env.example .env
```

Then run everything on your machine with one command:

```bash
./scripts/demo.sh "Why does a blockchain need consensus?"
```

The script does the whole flow:

1. It downloads the models (checking each file's hash) and starts `llama-server`, the coordinator and a node from `../jett-node`. If you cloned it somewhere else, set `JETT_NODE_DIR`.
2. It creates a demo account and tops it up with 0.1 USDC over x402.
3. It asks each model your question using the API key, then makes one call paid per call with x402.
4. It checks every receipt.
5. If the treasury's key is on this machine as the Stellar identity `jett-admin`, it pays the node.

Each payment prints its transaction hash and a link to it on stellar.expert.

### With Docker

The coordinator and the web app also come as one container. With `.env` filled in and the tokenizers downloaded (`./scripts/fetch-tokenizers.sh`), one command builds and starts both:

```bash
docker compose up --build
```

The web app is then at http://localhost:3000 and the API at http://localhost:8787. Inside the container the web app finds the coordinator on its own, so there's nothing to connect. Models still run on a node, which you start from [jett-node](https://github.com/HimanshuM685/jett-node). On a public server, put your own NGINX in front: [deploy/nginx.conf](deploy/nginx.conf) sends `/v1/`, `/node` and `/pubkey` to port 8787 and everything else to port 3000, on one domain. [docs/DEPLOY.md](docs/DEPLOY.md) has the whole setup.

To run the web app on its own, outside Docker (set the same `JETT_INTERNAL_TOKEN` for it and the coordinator):

```bash
cd web && npm install && node --env-file=../.env node_modules/.bin/next dev
```

Signing in needs a Neon project with Neon Auth and Google sign-in turned on. [docs/DEPLOY.md](docs/DEPLOY.md#6-neon) shows how.

## Use the API

With an API key from your dashboard:

```bash
curl -s https://<your-jett-host>/v1/chat/completions \
  -H "authorization: Bearer $JETT_API_KEY" -H 'content-type: application/json' \
  -d '{"model": "qwen2.5-1.5b-instruct", "max_tokens": 200, "messages": [{"role": "user", "content": "Hello"}]}'
```

The answer is in `choices[0].message.content`, as with OpenAI. Jett adds `jett_receipt`, and `jett_receipt.fields.charged` tells you what the call cost.

Without a key, send the same request and you'll get a `402` with a `PAYMENT-REQUIRED` header. A client like [`examples/pay.mjs`](examples/pay.mjs), built on `@x402/fetch` and `@x402/stellar`, pays it and sends the request again for you. `GET /v1/models` lists the models, their prices and how many nodes are serving each one right now.

Everything else is in [docs/API.md](docs/API.md): top-ups, balances, receipts, every error code, and the protocol nodes speak. If you're an AI agent, [AGENTS.md](AGENTS.md) is the short version.

## Run a node

Sign in to the web app and create a node token on the "Run a node" page. Earnings go to your account's wallet, so there's no address to enter. The full guide is at `/docs/nodes` in the web app. With Rust and llama.cpp installed:

```bash
cd ~ && git clone https://github.com/HimanshuM685/jett-node && cd jett-node
cp .env.example .env && chmod 600 .env
```

In `.env`, set `JETT_COORDINATOR` to `wss://<your-jett-host>/node` and `JETT_NODE_TOKEN` to your token. Then start it:

```bash
./scripts/run.sh
```

That downloads the models the first time (about 3 GB), then starts the model server and the node together.

The node only makes outgoing connections, so you don't need to open any ports. Whatever it earns goes to the account that created the token. The [jett-node README](https://github.com/HimanshuM685/jett-node#readme) covers Docker, choosing models and taking more than one job at a time.

## Models, prices and what a node earns

The coordinator only sells what's listed in [`models.json`](models.json). Each entry has a price, limits and a tokenizer, which is pinned to an exact version and checked against its SHA-256. To add a model, add an entry and run `./scripts/fetch-tokenizers.sh`. Nodes get the model itself from the [`models.json` in jett-node](https://github.com/HimanshuM685/jett-node/blob/main/models.json), so add it there too, with the same `id` and `context`.

| Model | Download size (Q4_K_M) | Licence | Price, USDC per 1M tokens | A busy node earns per hour |
|---|---|---|---|---|
| `qwen2.5-1.5b-instruct` | 1.1 GB | Apache 2.0 | 0.10 | 0.016 USDC |
| `smollm2-1.7b-instruct` | 1.1 GB | Apache 2.0 | 0.10 | 0.015 USDC |
| `llama-3.2-1b-instruct` | 0.8 GB | Llama 3.2 Community | 0.10 | 0.020 USDC |

In `models.json`, prices are written in USDC's smallest unit per 1,000 tokens. USDC has 7 decimal places, so `1000` there means 0.0001 USDC per 1,000 tokens, or 0.10 per million.

We picked 0.10 because that's what [Fireworks](https://docs.fireworks.ai/serverless/pricing) charges for models under 4 billion parameters. On 21 December 2026, [OpenRouter's price list](https://openrouter.ai/api/v1/models) had LFM-3 1.7B at $0.08 in and $0.20 out per million tokens, and Ministral 3B at $0.10 both ways. Gemma 3 4B was cheaper still, at $0.05 in and $0.10 out, and LFM-3 1.7B also has a free tier there. So Jett isn't cheaper than the hosted APIs, and we don't claim it is. What it offers is paying per call from a wallet, with no signup, and letting anyone serve.

The earnings column is honest arithmetic. It's the speed we measured on an Apple M5 laptop ([details](docs/JUDGES.md)), times the price, times the node's 80% share, for one request at a time and counting answer tokens only. It's very little money. Running a node makes sense on a machine that's on anyway, and bigger models would pay more.

## Configuration

[.env.example](.env.example) lists what you have to fill in. Everything else has a default, and you can set any of these in `.env` to change it:

| Variable | Default | What it does |
|---|---|---|
| `JETT_NODE_SHARE` | `80` | Percent of each call's charge that goes to the node. Jett keeps the rest. |
| `JETT_PAYOUT_MIN` | `1000000` | Pay a contributor once they're owed this much, in USDC's smallest unit (0.1 USDC). |
| `JETT_PUBLIC_URL` | `http://127.0.0.1:8787` | The coordinator's address as callers and nodes see it. On a server behind NGINX, set it to `https://` plus your domain. |
| `JETT_COORDINATOR_URL` | `http://127.0.0.1:8787` | The coordinator's address as the web app reaches it. Docker Compose sets it. |
| `JETT_CATALOG` | `models.json` | The model catalog. |
| `JETT_MODELS_DIR` | `models` | Where the tokenizer files are. |
| `JETT_JOB_TIMEOUT_SECS` | `120` | How long one node gets to answer before the coordinator tries another. A call paid without an account gets 180 seconds in all, whatever this says. |
| `JETT_ADDR` | `127.0.0.1:8787` | Where the coordinator listens. It speaks plain HTTP, so put a TLS proxy in front of it on any public address. |

A node's own settings are in the [jett-node README](https://github.com/HimanshuM685/jett-node#settings).

Jett runs on Stellar testnet and takes testnet USDC unless you say otherwise. To use another network, set `JETT_NETWORK` (for example `stellar:pubnet`). The testnet defaults then switch off, so you also have to set `JETT_PAYOUT_ASSET` (the token as `CODE:ISSUER`), `JETT_ASSET` (the same token's `C...` address), `STELLAR_HORIZON_URL`, `JETT_PUBLIC_URL`, `JETT_COORDINATOR_URL` and `JETT_PAYOUT_MIN`. The facilitator has mainnet payments switched off for now, so check its [status](https://stellar.007575.xyz/health) first.

To run Jett on a server, with Docker and automatic HTTPS, follow [docs/DEPLOY.md](docs/DEPLOY.md).

## On-chain evidence

Everything runs on Stellar testnet, using testnet USDC (contract `CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA`). We'll list the treasury account and the hashes of real top-ups, calls and payouts in [docs/onchain.md](docs/onchain.md). That page is empty for now, because we haven't done the first real run yet.

## What isn't finished

We'd rather you hear the gaps from us. Jett isn't ready for real money yet.

Nothing has run on Stellar testnet yet. Every payment path is tested, but against stand-ins, so there are no real transactions to show.

Jett holds people's money. Credit balances live in our database, and the money sits in the treasury until payouts run. People who sign in with Google get a wallet whose key Jett holds, encrypted. People who sign in with Freighter keep their own key. On mainnet that would be a legal question as well as a technical one.

Payouts and withdrawals run on their own only when the server holds the treasury's key (`JETT_TREASURY_SECRET`), which makes it a hot wallet. Without it, someone has to run the payout script, and withdrawals are off.

We can't prove a node ran the model it says it did. Receipts record a hash of the request and of the answer's text (tool calls aren't covered), but nothing checks the inference itself. We plan to add spot checks with known prompts.

The coordinator is central. It sees every prompt and answer, signs the receipts, and decides who gets credited.

If a top-up's payment outcome is unknown (the API returns `424`), it isn't credited on its own. An operator has to check the transaction on Stellar and add the credit by hand.

The list of connected nodes, and the record of payments already used, are kept in memory. After a restart, nodes reconnect on their own, and the database still refuses a Stellar transaction that already paid for something.

The node runs straight on the contributor's machine, not in a locked-down container. We plan to add a hardened setup to jett-node.

Answers aren't streamed. You get the whole answer at once.

## Development

```bash
cargo fmt --check && cargo clippy --workspace --all-targets -- -D warnings && cargo test --workspace
```

```bash
cd web && npm run lint && npx next typegen && npx tsc --noEmit && npm test && npm run build
```

The tests need a Postgres server they're allowed to create databases on. Set `JETT_TEST_DATABASE_URL`, or leave it unset to use `postgres://postgres@127.0.0.1:54329/postgres`.

The tests use a fake facilitator, a fake Stellar network and fake nodes, all defined in the test files. They cover payments, credit, top-ups, replayed payments, retries, timeouts, routing, billing and payouts.

To check every model through a real node and `llama-server`, clone jett-node next to this repository. There, run `cargo build` and start `./scripts/llama.sh`. Then run this here:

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
| `scripts/` | Tokenizer downloads, the container's start script, and the demo. |
| `examples/` | Small clients: pay per call, top up, check a receipt. |

The node, the program contributors run next to `llama-server`, is in [jett-node](https://github.com/HimanshuM685/jett-node). The messages the two send each other are defined in both repositories (`crates/jett-coordinator/src/proto.rs` here), so change them together.

More reading: [architecture](docs/ARCHITECTURE.md), [API](docs/API.md), [deploying](docs/DEPLOY.md), [on-chain evidence](docs/onchain.md), [questions judges ask](docs/JUDGES.md) and [for agents](AGENTS.md).
