# Jett

**Pay-per-call AI inference on Stellar, served by whoever has a spare model.** An agent pays testnet USDC over [x402](https://www.x402.org/) and gets an answer, a settlement transaction hash, and a signed receipt. No account, no API key.

> **Status: hackathon MVP on Stellar testnet.** Per-call payments, routing, retries and signed receipts work. Contributor payouts are not on-chain yet. Read [What's mocked or unfinished](#whats-mocked-or-unfinished) before trusting anything.

## Who it's for

- **AI agents** that need inference they can pay for per call with a Stellar wallet: no signup, no key to manage.
- **People with a spare GPU or a laptop** who want to run an open model (4B/8B class) and be paid for it. Nodes connect outbound, so NAT is not a problem.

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
4. A node runs the request on its local model. The coordinator counts the answer's tokens itself instead of trusting the node's number.
5. Only after a good answer does the coordinator **settle** the payment. The response carries the settlement tx hash (`PAYMENT-RESPONSE` header and `jett_receipt.fields.x402_tx`).
6. The receipt is signed with the coordinator's ed25519 key and binds payer, node, model, billed tokens, request hash, response hash and tx. Verify it against `GET /pubkey`.

**Pricing:** callers pay for the tokens *reserved* (`max_tokens` plus an estimate of the prompt), not the tokens used. `exact` charges a fixed amount, so there is no refund of unused tokens. Metered MPP sessions are the upgrade and are not built.

## Run it

Prerequisites: Rust 1.87+, Node 22+, `openssl`, `python3`. For a real paid run also the [Stellar CLI](https://developers.stellar.org/docs/tools/cli) (any recent version) and a facilitator API key. Optional: [llama.cpp](https://github.com/ggml-org/llama.cpp) for a real model.

### 1. Free local run (no wallet)

```bash
JETT_DEV_FREE=1 ./scripts/demo.sh
```

Starts a mock model, a node and the coordinator with payment **disabled**, sends one request, and checks the receipt signature. Local development only.

### 2. Paid run on Stellar testnet

```bash
cp .env.example .env          # fill in JETT_PAY_TO and JETT_FACILITATOR_KEY (see the file)
# fund a client wallet with testnet USDC: see examples/README.md
./scripts/demo.sh
```

The script runs the mock model, node and coordinator, then `examples/pay.mjs`, which pays for one chat completion and prints the answer and the transaction link. Step-by-step wallet funding is in [examples/README.md](examples/README.md).

### Real model instead of the mock

```bash
llama-server -m model.gguf --port 8080          # any OpenAI-compatible server on :8080
JETT_MODEL=my-model ./target/release/jett-node  # with JETT_NODE_TOKEN and JETT_COORDINATOR set
```

### Configuration

Coordinator (secrets go in `.env`, which is git-ignored; see [.env.example](.env.example)):

| Variable | Required | Default | Meaning |
|---|---|---|---|
| `JETT_NODE_TOKEN` | yes | none | Secret nodes send to register. |
| `JETT_SIGNING_KEY` | yes (unless dev) | none | 64 hex chars, the receipt key. The coordinator refuses to start without it. |
| `JETT_PAY_TO` | yes (unless dev) | none | Stellar `G...` account that receives payments. |
| `JETT_FACILITATOR_KEY` | yes (unless dev) | none | API key for the facilitator. |
| `JETT_PRICE_PER_1K_TOKENS` | no | `1000` | Asset base units per 1000 reserved tokens (testnet USDC: 7 decimals, so 1000 = 0.0001 USDC). |
| `JETT_NETWORK` / `JETT_ASSET` | no | `stellar:testnet` / testnet USDC contract | |
| `JETT_FACILITATOR_URL` | no | OpenZeppelin testnet | |
| `JETT_JOB_TIMEOUT_SECS` | no | `120` | Per-attempt job timeout, sent to nodes with each job. Payment signatures stay valid for 3 times this plus 120s. |
| `JETT_ADDR` | no | `127.0.0.1:8787` | Bind address. Plain HTTP: put TLS in front of any public bind. |
| `JETT_PUBLIC_URL` | no | `http://127.0.0.1:8787` | Used in the 402's `resource.url`. |
| `JETT_DEV_FREE` | no | off | `1` disables payment. Never on a public host. |

Node: `JETT_NODE_TOKEN` (required), `JETT_COORDINATOR` (default `ws://127.0.0.1:8787/node`), `JETT_LOCAL` (default `http://127.0.0.1:8080/v1/chat/completions`), `JETT_MODEL` (default `default`), `JETT_CAPACITY` (1 to 64, default `1`).

Deploying on a VPS with Docker and automatic HTTPS: [docs/DEPLOY.md](docs/DEPLOY.md).

## On-chain evidence

Network: Stellar testnet. Asset: testnet USDC, contract `CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA`.
Coordinator account and settlement transactions: see [docs/onchain.md](docs/onchain.md). *(Filled in from real runs; empty until the first paid run is recorded.)*

## What's mocked or unfinished

- **Contributor payouts are not on-chain.** Callers pay the coordinator's account. A Soroban settlement contract for node payouts is planned, not built.
- **Completion tokens are an estimate** (bytes / 3), not a real tokenizer. The coordinator bills the larger of what the node reports and what it measures, capped by the reservation, and logs nodes that differ by more than 20%.
- **No proof a node ran the model it claims.** Receipts bind the request and response hashes, but nothing verifies inference. Canary checks are planned.
- **Centralized coordinator.** It sees every prompt and answer, signs receipts and holds the payment account. Nodes share one registration token.
- **State is in memory.** A restart forgets nodes and the replay guard; settled payments are on-chain.
- **No streaming**, no retry of a failed settlement, no persistence of earnings.
- The default `exact` scheme means no refund when a model uses fewer tokens than reserved.

## Development

```bash
cargo fmt --check && cargo clippy --workspace --all-targets -- -D warnings && cargo test --workspace
```

Tests run offline: a stub facilitator and fake nodes cover the paywall, replay, retry, timeout and billing paths.

Docs: [architecture](docs/ARCHITECTURE.md) · [API](docs/API.md) · [deploy](docs/DEPLOY.md) · [on-chain evidence](docs/onchain.md) · [judge Q&A](docs/JUDGES.md) · [for agents](AGENTS.md)
