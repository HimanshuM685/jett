# Deploying Jett with Docker on an Oracle Cloud VPS

This guide takes you from an empty cloud account to Jett running on your own domain. We used Oracle Cloud because its free tier is enough for the coordinator, but any Ubuntu server works. Steps 1 and 2 are specific to Oracle: on another server, just make sure ports 80 and 443 are open, then follow the guide from step 3 on.

When you're done, the coordinator and the web app run in one container on your server, behind NGINX, with a free HTTPS certificate from Let's Encrypt. The database lives in Neon. Contributors anywhere can point their nodes at `wss://your-domain/node`.

## 0. What you need

- An Oracle Cloud account, a domain you control, and a [Neon](https://neon.com) account.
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

Port 22 is already open. Do not open 3000 or 8787: only NGINX talks to Jett.

**b) On-host firewall.** Oracle's Ubuntu images ship iptables rules that reject everything but SSH:

```bash
ssh ubuntu@<public-ip>
sudo iptables -I INPUT 6 -m state --state NEW -p tcp --dport 80  -j ACCEPT
sudo iptables -I INPUT 6 -m state --state NEW -p tcp --dport 443 -j ACCEPT
sudo apt-get update && sudo apt-get install -y iptables-persistent   # accept saving current rules
sudo netfilter-persistent save
```

## 3. DNS

Create an **A record**: `jett.example.com` pointing to the VM's public IP. Wait until `dig +short jett.example.com` returns it. certbot cannot get a certificate before this resolves.

## 4. Install Docker

```bash
curl -fsSL https://get.docker.com | sudo sh
sudo usermod -aG docker $USER && newgrp docker
docker compose version      # confirm the compose plugin is present
```

## 5. Get the code

```bash
git clone <your jett repo url> jett && cd jett
./scripts/fetch-tokenizers.sh             # the coordinator counts tokens with them
```

Set your prices in `models.json` (`price_per_1k_tokens`, in USDC base units: `1000` is 0.0001 USDC per 1000 reserved tokens).

## 6. Neon

1. Create a Neon project in an AWS region. Copy its connection string (pooled is fine) as `DATABASE_URL`.
2. In the project, enable **Auth** and turn on Google sign-in. Shared Google credentials work for testing; production needs your own Google OAuth client. Turn email and password sign-up off: Jett only uses Google.
3. Add `https://your-domain` to Auth's trusted domains (localhost is allowed by default).
4. Copy the Auth URL as `NEON_AUTH_BASE_URL`.

The coordinator creates Jett's tables on start. Neon Auth keeps its users in its own `neon_auth` schema.

## 7. Configure secrets

You need a Stellar treasury account.

1. Create the treasury (testnet) on any machine with the Stellar CLI: `stellar keys generate jett-admin --network testnet --fund`, then `stellar keys address jett-admin`. The coordinator and web app only need the public `G...` address. If you also put its secret key in `.env` as `JETT_TREASURY_SECRET`, the web app pays nodes every 5 minutes and lets people withdraw credit. That makes the server a hot wallet, so keep little in the treasury. Leave it out and you run the payout script yourself, and withdrawals are off.
2. Open the account to USDC once: `stellar tx new change-trust --source-account jett-admin --line USDC:GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5 --network testnet`.

```bash
cp .env.example .env && chmod 600 .env
nano .env
```

Fill in the blanks (the file says where each value comes from), then uncomment `JETT_PUBLIC_URL` and set it to `https://` plus your hostname. `JETT_PAY_TO` is the treasury's `G...` address.

Save `JETT_SIGNING_KEY` and `JETT_WALLET_KEY` somewhere safe. Losing the signing key means past receipts no longer verify; losing the wallet key loses the wallets the web app holds for Google accounts.

## 8. Start

```bash
docker compose up -d --build
docker compose ps
docker compose logs -f app     # Ctrl-C to leave
```

This starts one container, `app`, which holds the coordinator and the web app together. It opens two ports, both on `127.0.0.1` only, so nothing outside the server can reach them directly:

| Port | What | Paths NGINX sends there |
|---|---|---|
| `127.0.0.1:3000` | the web app | everything else |
| `127.0.0.1:8787` | the coordinator (API and node WebSocket) | `/v1/`, `/node`, `/pubkey` |

If either port is taken on your server, set `JETT_WEB_PORT` or `JETT_API_PORT` in `.env`, and change the same number in the NGINX config. The first build compiles Rust and takes a few minutes (longer on small ARM shapes).

Then put NGINX in front. [deploy/nginx.conf](../deploy/nginx.conf) serves both halves on one domain. Change `jett.example.com` in it to your hostname first.

```bash
sudo apt-get install -y nginx certbot python3-certbot-nginx   # skip what you already have
sudo cp deploy/nginx.conf /etc/nginx/sites-available/jett
sudo ln -s /etc/nginx/sites-available/jett /etc/nginx/sites-enabled/jett
sudo nginx -t && sudo systemctl reload nginx
sudo certbot --nginx -d jett.example.com
```

certbot gets the certificate, adds the HTTPS part to the config and renews it on its own.

## 9. Verify

```bash
curl -s https://jett.example.com/pubkey          # 64 hex chars
curl -s -D - -o /dev/null https://jett.example.com/v1/chat/completions \
  -H 'content-type: application/json' \
  -d '{"model":"qwen2.5-1.5b-instruct","messages":[{"role":"user","content":"hi"}]}' | grep -i -E '^HTTP|^payment-required'
# HTTP/2 402 and a payment-required header: the paywall works.
```

Open `https://jett.example.com`, sign in with Google or Freighter, and check the dashboard loads. Decode the header with `... | sed 's/^[^:]*: //' | tr -d '\r' | base64 -d`; it names your `payTo`, the USDC contract and the amount. A paid request needs a client with a funded wallet: see [examples/README.md](../examples/README.md). Until a node joins, a paid request fails with 503 before any money moves.

## 10. Add a node

Sign in and create a node token on the "Run a node" page. Earnings go to the account's wallet: your Freighter address, or the wallet Jett created for your Google account. The step-by-step node guide is at `/docs/nodes` on your site.

The node is a separate repository, [jett-node](https://github.com/HimanshuM685/jett-node). It can run on any machine, which is the intended case, or on this same VM if there's room. It only makes outbound connections, so NAT and home routers need no changes. With Docker, the model server included:

```bash
cd ~ && git clone https://github.com/HimanshuM685/jett-node && cd jett-node   # next to jett, not inside it
./scripts/fetch-models.sh                 # all models in its models.json, about 3 GB
cp .env.example .env && chmod 600 .env
nano .env                                 # JETT_COORDINATOR=wss://jett.example.com/node and JETT_NODE_TOKEN
docker compose up -d --build
docker compose logs -f node
```

Its [README](https://github.com/HimanshuM685/jett-node#readme) covers running it without Docker, using your own model server, choosing models and taking more than one job at a time.

A node token belongs to one account: its earnings go there. Anyone holding it can serve as that account's node and read the prompts routed to it, so revoke it on the contributor page if it leaks.

Check it joined: on the server, in the `jett` folder, `docker compose logs app | grep joined`, then repeat the chat request from step 8. A 200 response with a `jett_receipt` means the full path works.

## 11. Verify a receipt

See [API.md](API.md#receipt). The key to check against is whatever `GET /pubkey` returns on your domain.

## Operations

| Task | Command |
|---|---|
| Logs | `docker compose logs -f app` |
| Restart | `docker compose restart app` (node list and replay guard reset; the database still refuses a transaction that was already used) |
| Upgrade | `git pull && docker compose up -d --build` |
| Stop | `docker compose down` (keeps certificates; data is in Neon) |
| Pay nodes | Automatic every 5 minutes when `JETT_TREASURY_SECRET` is set. Otherwise, from a machine with the treasury's Stellar identity and a clone with `.env`: `cd web && npm ci && STELLAR_SECRET="$(stellar keys secret jett-admin)" npm run payout -- --dry-run`, then without `--dry-run`. Safe to rerun at any time. |
| Credit a top-up stuck at 424 | Find `TOP-UP OUTCOME UNKNOWN` in the `app` log, check the hash on stellar.expert, and if it landed insert it into `topups` and add it to `accounts.balance` in one transaction. |
| Change prices or add a model | edit `models.json`, run `./scripts/fetch-tokenizers.sh`, then `docker compose restart app`. Nodes need a new model in jett-node's `models.json` too, with the same `id` and `context` |
| Change payment account | edit `JETT_PAY_TO` in `.env`, then `docker compose up -d` |
| Revoke a node or API key | the owner does it on their page; it takes effect on the next connection or call |
| Rotate signing key | change `JETT_SIGNING_KEY`; receipts issued under the old key verify only against the old public key, so record it first |

Containers use `restart: unless-stopped`, so they come back after a reboot once Docker starts.

Recommended hardening: SSH keys only (`PasswordAuthentication no` in `/etc/ssh/sshd_config`), `sudo apt-get install -y unattended-upgrades`, and keep `.env` at mode 600.

## Troubleshooting

| Symptom | Cause and fix |
|---|---|
| certbot cannot get a certificate | DNS not pointing at the VM yet, or port 80/443 blocked. Re-check step 2 (both layers) and step 3. |
| NGINX returns 502 | The container isn't up, or a port in `.env` doesn't match the NGINX config. Check `docker compose ps` and `curl 127.0.0.1:8787/pubkey`. |
| `curl` to the domain times out | Oracle security list or on-host iptables is missing the rule. |
| Coordinator exits at start with `error: set JETT_...` | `.env` is missing that value. See `.env.example`, or "Configuration" in the README if you changed `JETT_NETWORK`. |
| Coordinator exits with `run scripts/fetch-tokenizers.sh` | A tokenizer from `models.json` is not in `models/`. |
| Node logs `coordinator refused the node: HTTP 403` | The token's owner has no wallet yet. They open the dashboard and click **Try again** under Wallet. |
| Node logs `coordinator refused the node: HTTP 401` | Token unknown or revoked. Create a new one. |
| Node logs `coordinator closed the connection` | The node serves no model the coordinator sells. The coordinator log says which. |
| Coordinator exits with a database error | `DATABASE_URL` is wrong or Neon is unreachable. |
| Sign-in fails with `invalid domain` | Add your domain to Neon Auth's trusted domains. |
| Node logs `disconnected` repeatedly over `wss://` | Domain or certificate not ready, or `JETT_COORDINATOR` is missing the `/node` path. |
| 503 `no node available for this model` | No connected node serves it: check `nodes` in `GET /v1/models`. |
| 503 `all nodes busy` | Every matching node is at `JETT_CAPACITY`. Add nodes or raise capacity. |
| 402 on every request | Normal for an unpaid call. If a paying client still gets 402, read the `error` field (`payment does not match the requirements`, `payment already used`, or the facilitator's reason). |
| 502 `facilitator ...: HTTP 503 ...` | The payment service is busy or paused; nobody was charged. Try again, and check https://stellar.007575.xyz/health. |
| 502 `facilitator ...: HTTP 429 ...` | Too many payments. It settles at most 1,000 a day for one treasury (`daily_limit_reached`); its [limits page](https://stellar.007575.xyz/docs/limits) says how to get more. |
| 502 from the API | Node's local server failed. Check `curl $JETT_LOCAL/v1/models`. |
| Build is killed or very slow on A1 | Out of memory during `cargo build`. Add swap (`sudo fallocate -l 4G /swapfile && sudo mkswap /swapfile && sudo swapon /swapfile`) or build with `docker build --platform linux/arm64` on a bigger machine and push the image to a registry. |
| `exec format error` | Image architecture does not match the VM. Build on the VM itself, or pass the right `--platform`. |

## Not production-ready yet

Credit is custodial, routing state lives in memory, and contributor payouts depend on the operator running the script. Treat this deployment as a testnet-grade service until the items in the [README](../README.md#what-isnt-finished) are fixed.
