# Jett

[![CI](https://github.com/HimanshuM685/jett/actions/workflows/ci.yml/badge.svg)](https://github.com/HimanshuM685/jett/actions/workflows/ci.yml)

**Pay-per-call AI inference on Stellar, served by whoever has a spare model.** An agent pays testnet USDC over [x402](https://www.x402.org/) and gets an answer, a settlement transaction hash, and a signed receipt. No account, no API key.

> **Status: hackathon MVP on Stellar testnet.** Several open models, each with its own price; every call is paid. The payment path is tested against a stand-in facilitator and has not yet run on testnet. The Soroban contract that pays contributors is written and tested but not deployed yet. Read [What's unfinished](#whats-unfinished) before trusting anything.

## Who it's for

- **AI agents** that need inference they can pay for per call with a Stellar wallet: no signup, no key to manage.
- **People with a spare GPU or a laptop** who want to run an open model (1B to 2B class by default) and be paid for it. Nodes connect outbound, so NAT is not a problem.

## How it works

```
 agent ──POST──▶ coordinator ──job──▶ node ──▶ llama.cpp
   ▲   ◀─402────   │   ▲ │           (any device,
   │  pay + retry  │   │ └─ result ◀  behind NAT)
   │               ▼   │
   │          facilitator (OpenZeppelin "Built on Stellar")
   │          /verify, then /settle ──▶ USDC transfer on Stellar testnet
   └────── answer + PAYMENT-RESPONSE (tx hash) + signed receipt
```

1. The agent calls `POST /v1/chat/completions`. With no payment it gets `402` and a `PAYMENT-REQUIRED` header: scheme `exact`, network `stellar:testnet`, testnet USDC, the coordinator's account and an amount.
2. The agent signs a Soroban authorization for that amount and retries with `PAYMENT-SIGNATURE`.
3. The coordinator has the facilitator **verify** the payment *before* any node works. Unpaid or underpaid requests never reach a node.
4. A node serving the requested model runs it. The coordinator counts the answer's tokens itself, with that model's own tokenizer, instead of trusting the node's number.
5. Only after a good answer does the coordinator **settle** the payment. The response carries the settlement tx hash (`PAYMENT-RESPONSE` header and `jett_receipt.fields.x402_tx`).
6. The receipt is signed with the coordinator's ed25519 key and binds payer, the node's payout address, model, billed tokens, request hash, response hash and tx. Verify it against `GET /pubkey`.
7. The node's payout address is credited a share of the payment (80% by default). `scripts/settle.sh` posts each batch to the [`jett-settle`](contracts/jett-settle/src/lib.rs) Soroban contract with the Merkle root of its receipts, and the node calls `claim` to get its USDC.

**Pricing:** callers pay for the tokens *reserved* (`max_tokens` plus the prompt, counted with the model's tokenizer), not the tokens used. `exact` charges a fixed amount, so there is no refund of unused tokens. Metered MPP sessions are the upgrade and are not built.

## Run it

Prerequisites: Rust 1.87+, Node 22+, `python3`, [llama.cpp](https://github.com/ggml-org/llama.cpp) (`brew install llama.cpp`), the [Stellar CLI](https://developers.stellar.org/docs/tools/cli), and about 3 GB of disk for the models. There is no unpaid mode: you need a facilitator API key and a testnet wallet with USDC.

```bash
cp .env.example .env          # fill in the required values (see the file)
```

```bash
./scripts/demo.sh "Why does a blockchain need consensus?"
```

The script downloads any missing model and checks its hash, starts `llama-server`, the coordinator and a node, then buys one answer from each model with `examples/pay.mjs` and checks every receipt. Wallet funding is explained in [examples/README.md](examples/README.md).

### Models

[`models.json`](models.json) is the catalog. The coordinator sells only what is listed there; `GET /v1/models` shows it with prices and whether a node is serving each model.

| Model | Size (Q4_K_M) | Licence |
|---|---|---|
| `qwen2.5-1.5b-instruct` | 1.1 GB | Apache 2.0 |
| `smollm2-1.7b-instruct` | 1.1 GB | Apache 2.0 |
| `llama-3.2-1b-instruct` | 0.8 GB | Llama 3.2 Community |

To add one, add an entry and run `./scripts/fetch-models.sh`. Downloads are pinned to a revision and SHA-256. `price_per_1k_tokens` is in asset base units (USDC has 7 decimals, so 1000 = 0.0001 USDC). The prices in the file are placeholders to set yourself.

### Run only a node

```bash
./scripts/fetch-models.sh && ./scripts/llama.sh      # or any OpenAI-compatible server with the same model ids
```

Then, with the node variables below set, `./target/release/jett-node`.

### Configuration

Coordinator (secrets go in `.env`, which is git-ignored; see [.env.example](.env.example)):

| Variable | Required | Default | Meaning |
|---|---|---|---|
| `JETT_NODE_TOKEN` | yes | | Secret nodes send to register. |
| `JETT_SIGNING_KEY` | yes | | 64 hex chars, the receipt key. |
| `JETT_PAY_TO` | yes | | Stellar `G...` account that receives payments. |
| `JETT_NETWORK` / `JETT_ASSET` | yes | | Network (`stellar:testnet`) and token contract callers pay in. |
| `JETT_FACILITATOR_URL` / `JETT_FACILITATOR_KEY` | yes | | x402 facilitator and its API key. |
| `JETT_PUBLIC_URL` | yes | | Base URL callers use, sent in the 402. `demo.sh` and compose set it. |
| `JETT_CATALOG` / `JETT_MODELS_DIR` | no | `models.json` / `models` | Model catalog, and where the tokenizers are. |
| `JETT_JOB_TIMEOUT_SECS` | no | `120` | Per-attempt job timeout, sent to nodes with each job. Payment signatures stay valid for 3 times this plus 120s. |
| `JETT_NODE_SHARE` | no | `80` | Percent of each paid call credited to the node that served it. |
| `JETT_STATE_FILE` | no | `jett-state.json` | Unpaid node earnings and receipt hashes. Back it up. |
| `JETT_ADMIN_TOKEN` | no | | Enables the `/admin` routes that `scripts/settle.sh` uses. |
| `JETT_ADDR` | no | `127.0.0.1:8787` | Bind address. Plain HTTP: put TLS in front of any public bind. |

Node: `JETT_NODE_TOKEN`, `JETT_COORDINATOR` (`wss://host/node`), `JETT_LOCAL` (base URL of the model server) and `JETT_PAYOUT_ADDRESS` (Stellar `G...` or `C...` address its earnings go to) are required. `JETT_MODELS` (comma separated) narrows what it offers; by default that is everything the model server lists. `JETT_CAPACITY` is 1 to 64, default 1, over all models.

Deploying on a VPS with Docker and automatic HTTPS: [docs/DEPLOY.md](docs/DEPLOY.md).

## On-chain evidence

Network: Stellar testnet. Asset: testnet USDC, contract `CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA`.
Coordinator account and settlement transactions: see [docs/onchain.md](docs/onchain.md). *(Filled in from real runs; empty until the first paid run is recorded.)*

## What's unfinished

Not ready for real money:

- **No payment has run on testnet yet.** See [docs/onchain.md](docs/onchain.md).
- **Contributor payouts have not run on-chain yet.** Callers pay the coordinator's account. The payout contract, the earnings ledger and the settle script are tested offline only; no contract is deployed, and nobody has audited it.
- **The operator has to post payouts.** Until an epoch is posted, nodes trust the coordinator to credit and pay them. If a settlement's outcome is unknown (424), the node is not credited even if the payment later lands.
- **No proof a node ran the model it claims.** Receipts bind the request and response hashes, but nothing verifies inference. Canary checks are planned.
- **All nodes share one registration token.** Anyone holding it can register and read the prompts routed to them. Per-node keys are next.
- **Centralized coordinator.** It sees every prompt and answer, signs receipts and holds the payment account.
- **Routing state is in memory.** A restart forgets nodes and the replay guard (the network still rejects a payment that already settled). Unpaid earnings are kept in a JSON file.
- **No streaming**, no retry of a failed settlement.
- The default `exact` scheme means no refund when a model uses fewer tokens than reserved.

## Development

```bash
cargo fmt --check && cargo clippy --workspace --all-targets -- -D warnings && cargo test --workspace
cargo test --manifest-path contracts/jett-settle/Cargo.toml
```

These run offline: a stand-in facilitator and test nodes, which exist only in `crates/jett-coordinator/tests/`, cover the paywall, replay, retry, timeout, routing, billing and node-earnings paths. To check every catalog model through a real node and `llama-server`, start `./scripts/llama.sh`, then:

```bash
cargo build && JETT_LOCAL=http://127.0.0.1:8080 cargo test real_models -- --ignored --nocapture
```

Docs: [architecture](docs/ARCHITECTURE.md) · [API](docs/API.md) · [deploy](docs/DEPLOY.md) · [on-chain evidence](docs/onchain.md) · [judge Q&A](docs/JUDGES.md) · [for agents](AGENTS.md)
