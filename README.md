# Jett

Distributed AI inference. Anyone can contribute a device, run an open model (4B/8B class), and serve requests that arrive through Jett's API. Credits and contributor payouts are planned to settle on Stellar.

> **Status: early MVP.** The relay, routing, credit metering and signed receipts work. Spot-checking, on-chain credits and payouts (Stellar/Soroban), hardware attestation, model sharding and mobile clients are not built yet. See [Roadmap](#roadmap).

## How it works

```
 client ──HTTPS──▶ Caddy ──▶ jett-coordinator ◀──WSS (outbound)── jett-node ──▶ llama-server
 (API key)        (TLS)      routes, meters,                       (any device,    (llama.cpp,
                             signs receipts                        behind NAT)     holds the model)
```

- **jett-coordinator**: a lightweight relay and router. It holds no model weights. It authenticates API keys, reserves credit, picks a node, retries on failure, and returns the answer with a signed receipt.
- **jett-node**: runs on a contributor's device. It dials *out* to the coordinator (works behind NAT) and forwards jobs to a local OpenAI-compatible server such as llama.cpp's `llama-server`.
- **jett-proto**: the shared wire messages.

Small models run whole on one node. Splitting a model by layers across nodes is a later step, because it adds network latency to every token.

Lineage: Jett builds on Merlin's split-layer edge-pipeline design and relay-with-zero-weights coordinator, and adds metering, receipts and (planned) trust and payments.

## Quickstart (local)

Requirements: Rust 1.82+ and a local OpenAI-compatible server (llama.cpp `llama-server` listening on `:8080`).

```bash
cargo build --release

export JETT_NODE_TOKEN=$(openssl rand -hex 32)
export JETT_KEYS="dev-key:100000"          # API key and credit in tokens

# terminal 1: coordinator (binds 127.0.0.1:8787)
./target/release/jett-coordinator

# terminal 2: llama.cpp server, then a node
llama-server -m model.gguf --port 8080
JETT_MODEL=my-model ./target/release/jett-node

# terminal 3: ask something
curl -s localhost:8787/v1/chat/completions \
  -H 'Authorization: Bearer dev-key' -H 'content-type: application/json' \
  -d '{"messages":[{"role":"user","content":"hello"}]}'
```

The response is the model's normal completion plus a `jett_receipt` field. See [docs/API.md](docs/API.md).

## Configuration

Coordinator:

| Variable | Required | Default | Meaning |
|---|---|---|---|
| `JETT_NODE_TOKEN` | yes | none | Secret nodes send to register. The coordinator refuses to start without it. |
| `JETT_KEYS` | no | none | `key:credit,key:credit`. Credit is in tokens. Malformed or empty-key entries are skipped with a warning. |
| `JETT_SIGNING_KEY` | no | random | 64 hex chars, the ed25519 receipt key. If unset, receipts stop verifying after a restart. |
| `JETT_ADDR` | no | `127.0.0.1:8787` | Bind address. Plain HTTP: put TLS in front for anything public. |

Node:

| Variable | Required | Default | Meaning |
|---|---|---|---|
| `JETT_NODE_TOKEN` | yes | none | Must match the coordinator's. |
| `JETT_COORDINATOR` | no | `ws://127.0.0.1:8787/node` | Coordinator WebSocket URL. Use `wss://` over the internet. |
| `JETT_LOCAL` | no | `http://127.0.0.1:8080/v1/chat/completions` | Local OpenAI-compatible endpoint. |
| `JETT_MODEL` | no | `default` | Model name this node serves. Requests with a `model` field only go to matching nodes. |
| `JETT_CAPACITY` | no | `1` | Concurrent jobs the node accepts (1 to 64). |

## Documentation

- [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md): design, request flow, trust model, known gaps
- [docs/API.md](docs/API.md): HTTP and WebSocket reference, receipt verification
- [docs/DEPLOY.md](docs/DEPLOY.md): deploying with Docker on an Oracle Cloud VPS

## Roadmap

1. Spot-check: re-run about 5% of requests on a second node and compare.
2. Soroban credits contract on Stellar testnet: USDC top-ups, epoch settlement of contributor payouts, stake and slashing.
3. Node-signed receipts and per-node keys instead of one shared token.
4. Streaming responses.
5. Hardware attestation tiers (TEE) for private traffic.
6. Layer sharding for models too big for one device, then mobile clients.

## Limits you should know

- Coordinator state (credits, node list) is in memory. Restarting resets credits to `JETT_KEYS`.
- The coordinator can read every prompt and answer. Nodes can read the prompts sent to them. There is no confidentiality guarantee yet.
- No streaming: `stream` is forced to `false`.

## Development

```bash
cargo build
cargo test
```
