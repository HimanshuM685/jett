// Buys Jett credit with x402 on Stellar, for the account that owns an API key.
//   JETT_URL=... JETT_NETWORK=stellar:testnet JETT_API_KEY=jett_sk_... STELLAR_SECRET="$(stellar keys secret agent-1)" \
//     node examples/topup.mjs <amount in asset base units>
// The secret and the key are read from the environment only; never put them in a file.
import { wrapFetchWithPaymentFromConfig } from "@x402/fetch";
import { createEd25519Signer } from "@x402/stellar";
import { ExactStellarScheme } from "@x402/stellar/exact/client";

const { STELLAR_SECRET, JETT_URL, JETT_NETWORK, JETT_API_KEY } = process.env;
const [amount] = process.argv.slice(2);
if (!STELLAR_SECRET || !JETT_URL || !JETT_NETWORK || !JETT_API_KEY || !/^[1-9]\d*$/.test(amount ?? "")) {
  console.error("usage: JETT_URL=... JETT_NETWORK=... JETT_API_KEY=... STELLAR_SECRET=... node examples/topup.mjs <base units>");
  process.exit(2);
}

const pay = wrapFetchWithPaymentFromConfig(fetch, {
  schemes: [{ network: JETT_NETWORK, client: new ExactStellarScheme(createEd25519Signer(STELLAR_SECRET, JETT_NETWORK)) }],
  spendControls: { maxAmountPerPayment: String(Number(amount) / 1e7) }, // the library's own limit is $1
});
const res = await pay(`${JETT_URL.replace(/\/$/, "")}/v1/credits/topup`, {
  method: "POST",
  headers: { "content-type": "application/json", authorization: `Bearer ${JETT_API_KEY}` },
  body: JSON.stringify({ amount }),
});
const body = await res.json();
if (!res.ok) {
  console.error(`HTTP ${res.status}`, JSON.stringify(body));
  process.exit(1);
}
const explorer = JETT_NETWORK === "stellar:pubnet" ? "public" : "testnet";
console.log(`credited ${body.amount} (new: ${body.credited}), balance ${body.balance}`);
console.log(`tx:   ${body.x402_tx}\nlink: https://stellar.expert/explorer/${explorer}/tx/${body.x402_tx}`);
