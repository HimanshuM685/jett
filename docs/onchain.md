# On-chain evidence

Network: **Stellar testnet**. Everything below can be opened on [stellar.expert](https://stellar.expert/explorer/testnet) or Stellar Lab.

| Item | Value |
|---|---|
| Asset | testnet USDC, `USDC:GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5` |
| Asset contract (SAC) | `CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA` |
| Coordinator account (`JETT_PAY_TO`) | _not recorded yet_ |
| Facilitator | OpenZeppelin "Built on Stellar" testnet, `https://channels.openzeppelin.com/x402/testnet` |
| `jett-settle` contract | _not deployed yet_ |

## x402 settlements (caller pays coordinator)

Each row is one paid chat completion. Open the hash and look for a USDC `transfer` event from the payer to the coordinator account.

| Date (UTC) | Tx hash | Amount (USDC base units) | Link |
|---|---|---|---|
| _pending first paid run_ | | | |

## How to record a row

1. Run `./scripts/demo.sh "your question"` with a funded client wallet. It makes one paid call per model and prints `tx:` and a link for each.
2. Check it: `stellar tx fetch events --hash <tx> --network testnet` shows the `transfer` (payer, recipient, amount).
3. Add the row above with the date. Do not add rows you did not produce from a real run.

## Node payouts (`jett-settle` pays nodes)

| Date (UTC) | Call | Tx hash | Amount (USDC base units) | Link |
|---|---|---|---|---|
| _pending first epoch_ | | | | |

### Deploy the contract

Needs Stellar CLI 30 or newer. `jett-admin` is the identity whose address is `JETT_PAY_TO`: payouts are pulled from that account. `PUBKEY` is the receipt key the coordinator prints at start (also `GET /pubkey`).

```bash
stellar contract build --manifest-path contracts/jett-settle/Cargo.toml
```

```bash
stellar contract deploy --network testnet --source-account jett-admin \
  --wasm contracts/jett-settle/target/wasm32v1-none/release/jett_settle.wasm \
  -- --admin jett-admin --token CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA \
  --receipt_pubkey "$PUBKEY"
```

Put the printed `C...` id in `.env` as `JETT_SETTLE_CONTRACT`.

### Pay and claim

`./scripts/demo.sh` with `JETT_SETTLE_CONTRACT` set makes a paid call per model, posts an epoch and checks the receipt against the on-chain root. To post an epoch from a running coordinator: `./scripts/settle.sh`.

The node then claims with its own wallet. A `G...` account needs the USDC trustline first (see [examples/README.md](../examples/README.md)):

```bash
stellar contract invoke --network testnet --source-account node-1 --id "$JETT_SETTLE_CONTRACT" -- claim --node node-1
```
