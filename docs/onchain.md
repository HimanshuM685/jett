# On-chain evidence

This page lists real transactions from Jett on Stellar testnet, so you can check them yourself on [stellar.expert](https://stellar.expert/explorer/testnet) or in Stellar Lab. Jett has no contract of its own. Money comes in as x402 payments, and goes out to contributors as plain Stellar payments.

The tables are empty because we haven't done the first real run yet. We'll only add rows from runs we actually made.

| Item | Value |
|---|---|
| Asset | testnet USDC, `USDC:GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5` |
| Asset contract (SAC) | `CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA` |
| Treasury account (`JETT_PAY_TO`) | _not recorded yet_ |
| Facilitator | OpenZeppelin "Built on Stellar" testnet, `https://channels.openzeppelin.com/x402/testnet` |

## Top-ups: a wallet pays the treasury and the account gets credit

Open the hash and look for a USDC `transfer` event from the payer to the treasury. The same hash is the primary key of the `topups` table, so it is credited once.

| Date (UTC) | Tx hash | Amount (USDC base units) | Link |
|---|---|---|---|
| _pending first top-up_ | | | |

## Calls paid one at a time, without an account

| Date (UTC) | Model | Tx hash | Amount (USDC base units) | Link |
|---|---|---|---|---|
| _pending first paid call_ | | | | |

Calls paid from credit have no transaction of their own; they show as rows on the contributors page and are covered by the top-up above.

## Payouts: the treasury pays node owners

One transaction holds one `payment` operation per contributor.

| Date (UTC) | Tx hash | Payments | Total (USDC base units) | Link |
|---|---|---|---|---|
| _pending first payout_ | | | | |

## How we add a row

1. Run `./scripts/demo.sh "your question"` with funded wallets. It prints `tx:` and a link for the top-up and the keyless call, then the payout script prints the payout hash.
2. Check each: `stellar tx fetch events --hash <tx> --network testnet` shows the transfer (from, to, amount). For a payout, the operations list shows each `payment`.
3. Add the rows with the date. Do not add rows you did not produce from a real run.
