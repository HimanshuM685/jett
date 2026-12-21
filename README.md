# Jett

[![CI](https://github.com/HimanshuM685/jett/actions/workflows/ci.yml/badge.svg)](https://github.com/HimanshuM685/jett/actions/workflows/ci.yml)

**AI inference paid in USDC on Stellar, served by whoever has a spare model.** Top up credit with [x402](https://www.x402.org/), create an API key, and call an OpenAI-compatible API. You pay for the tokens you use. The nodes that answer are paid in plain Stellar USDC payments. Agents without an account can still pay per call with x402.

> **Status: hackathon MVP on Stellar testnet.** Several open models, each with its own price. Credit, API keys, top-ups and payouts are tested against Postgres and stand-ins for the facilitator and Horizon. Nothing has run on testnet yet. Read [What's unfinished](#whats-unfinished) before trusting anything.

## Who it's for

- **Developers** who want an OpenAI-compatible API paid from a Stellar wallet: sign in with Google, top up from a Stellar wallet, use an API key.
- **AI agents** with a Stellar wallet: pay per call over x402, no signup.
- **People with a spare GPU or laptop** who run an open model (1B to 2B class by default) and are paid in USDC. Nodes connect outbound, so NAT is not a problem.

## How money moves

```
 top-up:   wallet ──x402 (USDC transfer)──▶ treasury       credit += amount   (one tx per top-up)
 call:     API key ──▶ coordinator ──▶ node                credit -= tokens used (no tx)
 per call: wallet ──x402──▶ treasury, then the answer      (agents without an account)
 payout:   treasury ──plain USDC payments──▶ node owners   (one tx for up to 100 nodes)
```

1. **Top-up.** The web app (Freighter) or `examples/topup.mjs` pays an x402 `exact` payment into the treasury account (`JETT_PAY_TO`). The coordinator settles it through the facilitator and credits the account once per transaction hash.
2. **Call with an API key.** The coordinator holds the most the call can cost, runs it on a node serving that model, counts the answer's tokens with the model's own tokenizer, charges what was used and gives back the rest. A failed call costs nothing.
3. **Call without a key.** The `402` / `PAYMENT-SIGNATURE` flow: verify before any work, settle only after a good answer. Here the price is fixed up front (prompt plus `max_tokens`).
4. **Every answered call** is a row in Postgres: who paid, which node's owner earned what (80% by default), and a receipt signed with the coordinator's ed25519 key (`GET /pubkey`).
5. **Payout.** [`web/scripts/payout.mjs`](web/scripts/payout.mjs) pays everyone owed more than `JETT_PAYOUT_MIN` from the treasury, as Stellar payment operations in one transaction. An address that cannot be paid is left out, so it does not block the others. It never pays twice: the transaction has a time limit and its hash is saved before it is sent. No smart contract is involved.

The [contributors page](web/app/contributors/page.tsx) lists each node's earnings and payouts, and every top-up and payout links to its transaction.

## Pieces

| Path | What |
|---|---|
| `crates/jett-coordinator` | API, x402, credit, routing, receipts (Rust). |
| `crates/jett-node` | Contributor node: dials out, runs jobs on a local `llama-server`. |
| `web/` | Next.js app: Google sign-in (Neon Auth), top-up, API keys, node tokens, payout address, contributor pages. Also the payout script. |
| `db/migrations` | The Postgres schema, applied by the coordinator at start. |
| `models.json` | The model catalog with prices. |

## Run it

Prerequisites: Rust, Node 22+, `python3`, `jq`, [llama.cpp](https://github.com/ggml-org/llama.cpp) (`brew install llama.cpp`), the [Stellar CLI](https://developers.stellar.org/docs/tools/cli), Postgres (a [Neon](https://neon.com) project works), and about 3 GB of disk for the models. You need a facilitator API key and testnet wallets with USDC: see [examples/README.md](examples/README.md).

```bash
cp .env.example .env          # fill in the values (see the file)
```

```bash
./scripts/demo.sh "Why does a blockchain need consensus?"
```

The script downloads any missing model and checks its hash, starts `llama-server`, the coordinator and a node, creates a demo account, tops it up with x402, calls every model with its API key, makes one keyless x402 call, checks every receipt, and pays the node if the treasury's Stellar identity (`jett-admin`) is on the machine.

The web app:

```bash
cd web && npm install && node --env-file=../.env node_modules/.bin/next dev
```

Sign-in needs a Neon project with Neon Auth and Google enabled ([docs/DEPLOY.md](docs/DEPLOY.md#neon)).

### Models

[`models.json`](models.json) is the catalog. The coordinator sells only what is listed there; `GET /v1/models` shows it with prices and whether a node is serving each model.

| Model | Size (Q4_K_M) | Licence |
|---|---|---|
| `qwen2.5-1.5b-instruct` | 1.1 GB | Apache 2.0 |
| `smollm2-1.7b-instruct` | 1.1 GB | Apache 2.0 |
| `llama-3.2-1b-instruct` | 0.8 GB | Llama 3.2 Community |

To add one, add an entry and run `./scripts/fetch-models.sh`. Downloads are pinned to a revision and SHA-256. `price_per_1k_tokens` is in asset base units (USDC has 7 decimals, so 1000 = 0.0001 USDC).

### Prices and what a node earns

| Model | USDC per 1M tokens | Node earns per busy hour (USDC) |
|---|---|---|
| `qwen2.5-1.5b-instruct` | 0.10 | 0.016 |
| `smollm2-1.7b-instruct` | 0.10 | 0.015 |
| `llama-3.2-1b-instruct` | 0.10 | 0.020 |

Earnings are speed measured on an Apple M5 laptop ([numbers](docs/JUDGES.md)) x price x 80%, one request at a time, answer tokens only.

Why 0.10: it is what [Fireworks](https://docs.fireworks.ai/serverless/pricing) charges for models under 4B parameters. On 21 Dec 2026 [OpenRouter's price list](https://openrouter.ai/api/v1/models) had LFM-3 1.7B at $0.08 in and $0.20 out per 1M tokens, Ministral 3B at $0.10 for both, and Gemma 3 4B at $0.05 in and $0.10 out. Jett is in that range, not below it: LFM-3 1.7B also has a free tier there. What Jett adds is paying per call from a wallet with no signup, and letting anyone serve.

### Run a node

Sign in, set a payout address and create a node token on the "Run a node" page. Then:

```bash
./scripts/fetch-models.sh && ./scripts/llama.sh      # or any OpenAI-compatible server with the same model ids
```

```bash
JETT_COORDINATOR=wss://<host>/node JETT_LOCAL=http://127.0.0.1:8080 JETT_NODE_TOKEN=<token> ./target/release/jett-node
```

`JETT_MODELS` (comma separated) narrows what it offers. `JETT_CAPACITY` is 1 to 64, default 1, over all models. Earnings go to the account that created the token.

### Configuration

Everything is in [.env.example](.env.example), grouped by who reads it. The coordinator also takes:

| Variable | Default | Meaning |
|---|---|---|
| `JETT_CATALOG` / `JETT_MODELS_DIR` | `models.json` / `models` | Model catalog, and where the tokenizers are. |
| `JETT_JOB_TIMEOUT_SECS` | `120` | Per-attempt job timeout, sent to nodes with each job. |
| `JETT_ADDR` | `127.0.0.1:8787` | Bind address. Plain HTTP: put TLS in front of any public bind. |

Deploying on a VPS with Docker and automatic HTTPS: [docs/DEPLOY.md](docs/DEPLOY.md).

## On-chain evidence

Network: Stellar testnet. Asset: testnet USDC, contract `CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA`. Top-up, per-call and payout transactions: [docs/onchain.md](docs/onchain.md). *(Empty until the first real run is recorded.)*

## What's unfinished

Not ready for real money:

- **Nothing has run on testnet yet**: no top-up, paid call or payout. See [docs/onchain.md](docs/onchain.md).
- **Custodial pieces.** Credit balances live in Jett's database and the treasury holds the money until payouts run. Wallets the web app generates for contributors are custodial until exported. On mainnet that is a legal question as well as a technical one.
- **Payouts are a script the operator runs**, not automatic.
- **No proof a node ran the model it claims.** Receipts bind the request and response hashes, but nothing verifies inference. Canary checks are planned.
- **Centralized coordinator.** It sees every prompt and answer, signs receipts and decides who is credited.
- **Top-ups whose settlement outcome is unknown (424)** are not credited automatically; an operator checks the transaction and credits it by hand.
- **Routing state and the x402 replay guard are in memory.** A restart forgets connected nodes (they reconnect).
- **The node runs on the host**, not in a hardened container. Moving it to its own repository comes later.
- **No streaming.**

## Development

```bash
cargo fmt --check && cargo clippy --workspace --all-targets -- -D warnings && cargo test --workspace
cd web && npm run lint && npx next typegen && npx tsc --noEmit && npm test && npm run build
```

The tests need a Postgres server they can create databases on: `JETT_TEST_DATABASE_URL` (default `postgres://postgres@127.0.0.1:54329/postgres`). A stand-in facilitator, a stand-in Horizon and test nodes, all only in test files, cover the paywall, credit, top-up, replay, retry, timeout, routing, billing and payout paths. To check every catalog model through a real node and `llama-server`, start `./scripts/llama.sh`, then:

```bash
cargo build && JETT_LOCAL=http://127.0.0.1:8080 cargo test real_models -- --ignored --nocapture
```

Docs: [architecture](docs/ARCHITECTURE.md) · [API](docs/API.md) · [deploy](docs/DEPLOY.md) · [on-chain evidence](docs/onchain.md) · [judge Q&A](docs/JUDGES.md) · [for agents](AGENTS.md)
