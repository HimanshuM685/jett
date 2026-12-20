# Deploying Jett with Docker on an Oracle Cloud VPS

You will end up with: a coordinator behind Caddy (automatic HTTPS) on one VM, reachable at `https://your-domain`, plus contributor nodes connecting to it from anywhere.

## 0. What you need

- An Oracle Cloud account and a domain you control.
- Local: `ssh`, `openssl`.
- Optional node on the same VM: about 3 GB of disk and 6 GB of free RAM for the three models in `models.json`.

## 1. Create the VM

1. Console, **Compute > Instances > Create instance**.
2. Image: **Ubuntu 24.04** (22.04 also works).
3. Shape:
   - Free tier: **VM.Standard.A1.Flex** (Ampere ARM64), for example 2 OCPU and 12 GB RAM. Fine for the coordinator. For a node on the same VM give it more, but CPU inference on ARM is slow.
   - Or an AMD/Intel x86 shape. Everything below works on both architectures.
4. Add your SSH public key. Assign a public IPv4 address. Create it.
5. Note the public IP.

## 2. Open the network (two places)

Oracle blocks traffic twice. You must open both.

**a) VCN security list.** Networking > your VCN > Security Lists > Default > Add Ingress Rules:

| Source CIDR | Protocol | Dest port |
|---|---|---|
| `0.0.0.0/0` | TCP | 80 |
| `0.0.0.0/0` | TCP | 443 |

Port 22 is already open. Do not open 8787: only Caddy talks to the coordinator.

**b) On-host firewall.** Oracle's Ubuntu images ship iptables rules that reject everything but SSH:

```bash
ssh ubuntu@<public-ip>
sudo iptables -I INPUT 6 -m state --state NEW -p tcp --dport 80  -j ACCEPT
sudo iptables -I INPUT 6 -m state --state NEW -p tcp --dport 443 -j ACCEPT
sudo apt-get update && sudo apt-get install -y iptables-persistent   # accept saving current rules
sudo netfilter-persistent save
```

## 3. DNS

Create an **A record**: `jett.example.com` pointing to the VM's public IP. Wait until `dig +short jett.example.com` returns it. Caddy cannot get a certificate before this resolves.

## 4. Install Docker

```bash
curl -fsSL https://get.docker.com | sudo sh
sudo usermod -aG docker $USER && newgrp docker
docker compose version      # confirm the compose plugin is present
```

## 5. Get the code

```bash
git clone <your jett repo url> jett && cd jett
./scripts/fetch-models.sh tokenizers      # the coordinator counts tokens with them
```

Set your prices in `models.json` (`price_per_1k_tokens`, in USDC base units: `1000` is 0.0001 USDC per 1000 reserved tokens).

## 6. Configure secrets

You need a Stellar account that receives the payments and a facilitator API key.

1. Create the receiving account (testnet) on any machine with the Stellar CLI: `stellar keys generate jett-treasury --network testnet --fund`, then `stellar keys address jett-treasury`. Keep its secret key out of this server: the coordinator only needs the public `G...` address.
2. Open the account to USDC once: `stellar tx new change-trust --source-account jett-treasury --line USDC:GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5 --network testnet`.
3. Generate a facilitator API key at https://channels.openzeppelin.com/testnet/gen (it cannot be shown again).

```bash
cp .env.example .env && chmod 600 .env
echo "node token:   $(openssl rand -hex 32)"
echo "signing key:  $(openssl rand -hex 32)"
nano .env
```

Fill in `JETT_DOMAIN`, `JETT_NODE_TOKEN`, `JETT_SIGNING_KEY`, `JETT_PAY_TO` (the `G...` address) and `JETT_FACILITATOR_KEY`. The network, asset and facilitator URL are already set for testnet.

Save the signing key somewhere safe. If you lose it, past receipts can no longer be verified against a new key. The coordinator refuses to start without it.

## 7. Start

```bash
docker compose up -d --build
docker compose ps
docker compose logs -f coordinator caddy     # Ctrl-C to leave
```

The first build compiles Rust and takes a few minutes (longer on small ARM shapes). Caddy requests a certificate on first start; the logs show `certificate obtained successfully`.

## 8. Verify

```bash
curl -s https://jett.example.com/pubkey          # 64 hex chars
curl -s -D - -o /dev/null https://jett.example.com/v1/chat/completions \
  -H 'content-type: application/json' \
  -d '{"model":"qwen2.5-1.5b-instruct","messages":[{"role":"user","content":"hi"}]}' | grep -i -E '^HTTP|^payment-required'
# HTTP/2 402 and a payment-required header: the paywall works.
```

Decode the header with `... | sed 's/^[^:]*: //' | tr -d '\r' | base64 -d`; it names your `payTo`, the USDC contract and the amount. A paid request needs a client with a funded wallet: see [examples/README.md](../examples/README.md). Until a node joins, a paid request fails with 503 before any money moves.

## 9. Add a node

### A. On the same VM (optional)

```bash
./scripts/fetch-models.sh                 # all models in models.json, about 3 GB
docker compose --profile node up -d --build
docker compose logs -f node
```

Set `JETT_PAYOUT_ADDRESS` in `.env` first (the Stellar address this node's earnings go to; the node is rejected without it), and `JETT_CAPACITY` for more than 1 job at a time. `JETT_MODELS` limits which models this node offers.

### B. On any other machine (the intended case)

On a machine that runs an OpenAI-compatible server whose model ids match the coordinator's `GET /v1/models`. From a clone, `./scripts/fetch-models.sh && ./scripts/llama.sh` serves them all on port 8080:

```bash
docker build --target node -t jett-node https://<your jett repo url>   # or build from a clone
docker run -d --restart unless-stopped --name jett-node --network host \
  -e JETT_COORDINATOR=wss://jett.example.com/node \
  -e JETT_NODE_TOKEN=<node token> \
  -e JETT_PAYOUT_ADDRESS=<your G... address> \
  -e JETT_LOCAL=http://127.0.0.1:8080 \
  jett-node
```

Without Docker: `cargo build --release` and run `target/release/jett-node` with the same environment variables. The node only makes outbound connections, so NAT and home routers need no changes.

Hand the node token only to operators you trust: anyone holding it can register nodes and read the prompts routed to them.

Check it joined: `docker compose logs coordinator | grep joined`, then repeat the chat request from step 8. A 200 response with a `jett_receipt` means the full path works.

## 10. Verify a receipt

See [API.md](API.md#receipt). The key to check against is whatever `GET /pubkey` returns on your domain.

## Operations

| Task | Command |
|---|---|
| Logs | `docker compose logs -f coordinator` |
| Restart | `docker compose restart coordinator` (node list and replay guard reset; payments already settled are on-chain) |
| Upgrade | `git pull && docker compose up -d --build` |
| Stop | `docker compose down` (keeps certificates and unpaid node earnings in volumes; `down -v` deletes both) |
| Pay nodes | `JETT_URL=https://jett.example.com ./scripts/settle.sh` from a machine with the admin's Stellar identity, the Stellar CLI, `JETT_ADMIN_TOKEN` and `JETT_SETTLE_CONTRACT`. See [onchain.md](onchain.md). |
| Change prices or add a model | edit `models.json`, run `./scripts/fetch-models.sh` (add `tokenizers` on a coordinator-only host), then `docker compose restart` |
| Change payment account | edit `JETT_PAY_TO` in `.env`, then `docker compose up -d` |
| Rotate node token | change `JETT_NODE_TOKEN` in `.env`, `docker compose up -d`, then update every node |
| Rotate signing key | change `JETT_SIGNING_KEY`; receipts issued under the old key verify only against the old public key, so record it first |

Containers use `restart: unless-stopped`, so they come back after a reboot once Docker starts.

Recommended hardening: SSH keys only (`PasswordAuthentication no` in `/etc/ssh/sshd_config`), `sudo apt-get install -y unattended-upgrades`, and keep `.env` at mode 600.

## Troubleshooting

| Symptom | Cause and fix |
|---|---|
| Caddy cannot get a certificate | DNS not pointing at the VM yet, or port 80/443 blocked. Re-check step 2 (both layers) and step 3. `docker compose logs caddy`. |
| `curl` to the domain times out | Oracle security list or on-host iptables is missing the rule. |
| Coordinator exits at start with `error: set JETT_...` | `.env` is missing that value. See the required block in `.env.example`. |
| Coordinator exits with `run scripts/fetch-models.sh` | A tokenizer from `models.json` is not in `models/`. |
| Node logs `coordinator closed the connection` | `JETT_PAYOUT_ADDRESS` is missing or mistyped; or the node serves no model the coordinator sells. The coordinator log says which. |
| Node logs `disconnected: HTTP error: 401` | Token mismatch between node and coordinator. |
| Node logs `disconnected` repeatedly over `wss://` | Domain or certificate not ready, or `JETT_COORDINATOR` is missing the `/node` path. |
| 503 `no node available for this model` | No connected node serves it: check `nodes` in `GET /v1/models`. |
| 503 `all nodes busy` | Every matching node is at `JETT_CAPACITY`. Add nodes or raise capacity. |
| 402 on every request | Normal for an unpaid call. If a paying client still gets 402, read the `error` field (`payment does not match the requirements`, `payment already used`, or the facilitator's reason). |
| 502 `facilitator ...: HTTP 401` | `JETT_FACILITATOR_KEY` is wrong or missing. |
| 502 from the API | Node's local server failed. Check `curl $JETT_LOCAL/v1/models`. |
| Build is killed or very slow on A1 | Out of memory during `cargo build`. Add swap (`sudo fallocate -l 4G /swapfile && sudo mkswap /swapfile && sudo swapon /swapfile`) or build with `docker build --platform linux/arm64` on a bigger machine and push the image to a registry. |
| `exec format error` | Image architecture does not match the VM. Build on the VM itself, or pass the right `--platform`. |

## Not production-ready yet

Node state lives in memory, there is one shared node token, and contributor payouts depend on the operator posting them. Treat this deployment as a testnet-grade service until the items in the [README](../README.md#whats-unfinished) are fixed.
