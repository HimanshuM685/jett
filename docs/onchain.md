# On-chain evidence

Network: **Stellar testnet**. Everything below can be opened on [stellar.expert](https://stellar.expert/explorer/testnet) or Stellar Lab.

| Item | Value |
|---|---|
| Asset | testnet USDC, `USDC:GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5` |
| Asset contract (SAC) | `CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA` |
| Coordinator account (`JETT_PAY_TO`) | _not recorded yet_ |
| Facilitator | OpenZeppelin "Built on Stellar" testnet, `https://channels.openzeppelin.com/x402/testnet` |
| `jett-settle` contract | _not built yet_ |

## x402 settlements (caller pays coordinator)

Each row is one paid chat completion. Open the hash and look for a USDC `transfer` event from the payer to the coordinator account.

| Date (UTC) | Tx hash | Amount (USDC base units) | Link |
|---|---|---|---|
| _pending first paid run_ | | | |

## How to record a row

1. Run `./scripts/demo.sh` with a funded client wallet. It prints `tx:` and a link.
2. Check it: `stellar tx fetch events --hash <tx> --network testnet` shows the `transfer` (payer, recipient, amount).
3. Add the row above with the date. Do not add rows you did not produce from a real run.

## Node payouts (later)

`post_epoch` and `claim` transactions of the `jett-settle` contract will be listed here once the contract exists.
