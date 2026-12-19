# Deploying Jett with Docker on an Oracle Cloud VPS

You will end up with: a coordinator behind Caddy (automatic HTTPS) on one VM, reachable at `https://your-domain`, plus contributor nodes connecting to it from anywhere.

## 0. What you need

- An Oracle Cloud account and a domain you control.
- Local: `ssh`, `openssl`.
- Optional co-located node: a GGUF model file (a 4B or 8B instruct model, quantised).

## 1. Create the VM

1. Console, **Compute > Instances > Create instance**.
2. Image: **Ubuntu 24.04** (22.04 also works).
3. Shape:
   - Free tier: **VM.Standard.A1.Flex** (Ampere ARM64), for example 2 OCPU and 12 GB RAM. Fine for the coordinator. For a co-located 8B node give it more, but CPU inference on ARM is slow.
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
```

## 6. Configure secrets

```bash
cp .env.example .env && chmod 600 .env
echo "node token:   $(openssl rand -hex 32)"
echo "signing key:  $(openssl rand -hex 32)"
echo "api key:      $(openssl rand -hex 24)"
nano .env
```

Fill in:

```
JETT_DOMAIN=jett.example.com
JETT_NODE_TOKEN=<node token>
JETT_SIGNING_KEY=<signing key>
JETT_KEYS=<api key>:1000000
```

Save the signing key somewhere safe. If you lose it, past receipts can no longer be verified against a new key. `JETT_KEYS` is the whole credit ledger for now: balances reset to these values whenever the coordinator restarts.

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
curl -s -o /dev/null -w '%{http_code}\n' https://jett.example.com/v1/chat/completions \
  -H 'content-type: application/json' -d '{}'    # 401: API is up and wants a key
curl -s https://jett.example.com/v1/chat/completions \
  -H "Authorization: Bearer <api key>" -H 'content-type: application/json' \
  -d '{"messages":[{"role":"user","content":"hi"}]}'    # 503 "no node available" until a node joins
```

## 9. Add a node

### A. On the same VM (optional)

```bash
mkdir -p models && cp /path/to/model.gguf models/model.gguf
docker compose --profile node up -d --build
docker compose logs -f node
```

Set `JETT_MODEL` and `JETT_CAPACITY` in `.env` first if you want a specific model name or more than 1 concurrent job.

### B. On any other machine (the intended case)

On a machine that already runs an OpenAI-compatible server (for example `llama-server --port 8080`):

```bash
docker build --target node -t jett-node https://<your jett repo url>   # or build from a clone
docker run -d --restart unless-stopped --name jett-node --network host \
  -e JETT_COORDINATOR=wss://jett.example.com/node \
  -e JETT_NODE_TOKEN=<node token> \
  -e JETT_MODEL=my-model \
  -e JETT_LOCAL=http://127.0.0.1:8080/v1/chat/completions \
  jett-node
```

Without Docker: `cargo build --release` and run `target/release/jett-node` with the same environment variables. The node only makes outbound connections, so NAT and home routers need no changes.

Hand the node token only to operators you trust: anyone holding it can register nodes and read the prompts routed to them.

Check it joined: `docker compose logs coordinator | grep joined`, then repeat the chat request from step 8. A 200 response with a `jett_receipt` means the full path works.

## 10. Verify a receipt

See [API.md](API.md#verifying-a-receipt). The key to check against is whatever `GET /pubkey` returns on your domain.

## Operations

| Task | Command |
|---|---|
| Logs | `docker compose logs -f coordinator` |
| Restart | `docker compose restart coordinator` (resets credits to `JETT_KEYS`) |
| Upgrade | `git pull && docker compose up -d --build` |
| Stop | `docker compose down` (keeps Caddy's certificates in the `caddy_data` volume) |
| Add credit or a key | edit `JETT_KEYS` in `.env`, then `docker compose up -d` (recreates the coordinator and resets balances) |
| Rotate node token | change `JETT_NODE_TOKEN` in `.env`, `docker compose up -d`, then update every node |
| Rotate signing key | change `JETT_SIGNING_KEY`; receipts issued under the old key verify only against the old public key, so record it first |

Containers use `restart: unless-stopped`, so they come back after a reboot once Docker starts.

Recommended hardening: SSH keys only (`PasswordAuthentication no` in `/etc/ssh/sshd_config`), `sudo apt-get install -y unattended-upgrades`, and keep `.env` at mode 600.

## Troubleshooting

| Symptom | Cause and fix |
|---|---|
| Caddy cannot get a certificate | DNS not pointing at the VM yet, or port 80/443 blocked. Re-check step 2 (both layers) and step 3. `docker compose logs caddy`. |
| `curl` to the domain times out | Oracle security list or on-host iptables is missing the rule. |
| Coordinator exits at start with `set JETT_NODE_TOKEN` | `.env` is missing the value. |
| Node logs `disconnected: HTTP error: 401` | Token mismatch between node and coordinator. |
| Node logs `disconnected` repeatedly over `wss://` | Domain or certificate not ready, or `JETT_COORDINATOR` is missing the `/node` path. |
| 503 `no node available for this model` | No node connected, or none started with a matching `JETT_MODEL`. |
| 503 `all nodes busy` | Every matching node is at `JETT_CAPACITY`. Add nodes or raise capacity. |
| 402 `insufficient credits` | Balance is below `prompt estimate + max_tokens`. Lower `max_tokens` or add credit. |
| 502 from the API | Node's local server failed or returned no `usage`. Check that `JETT_LOCAL` works with `curl`. |
| Build is killed or very slow on A1 | Out of memory during `cargo build`. Add swap (`sudo fallocate -l 4G /swapfile && sudo mkswap /swapfile && sudo swapon /swapfile`) or build with `docker build --platform linux/arm64` on a bigger machine and push the image to a registry. |
| `exec format error` | Image architecture does not match the VM. Build on the VM itself, or pass the right `--platform`. |

## Not production-ready yet

Credits and node state live in memory, there is one shared node token, and nothing is paid out on-chain. Treat this deployment as a testnet-grade service until the roadmap items in the [README](../README.md#roadmap) land.
