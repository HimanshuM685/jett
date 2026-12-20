// Pays for one Jett chat completion with x402 on Stellar and prints the answer and tx hash.
//   JETT_URL=... JETT_NETWORK=stellar:testnet STELLAR_SECRET="$(stellar keys secret agent-1)" \
//     node examples/pay.mjs <model> "<prompt>" [max_tokens]
// GET $JETT_URL/v1/models lists the models and prices.
// The secret is read from the environment only; never put it in a file.
import { writeFileSync } from "node:fs";
import { wrapFetchWithPaymentFromConfig, decodePaymentResponseHeader } from "@x402/fetch";
import { createEd25519Signer } from "@x402/stellar";
import { ExactStellarScheme } from "@x402/stellar/exact/client";

const { STELLAR_SECRET, JETT_URL, JETT_NETWORK, JETT_RESPONSE_FILE } = process.env;
const [model, prompt, maxTokens] = process.argv.slice(2);
if (!STELLAR_SECRET || !JETT_URL || !JETT_NETWORK || !model || !prompt) {
  console.error('usage: JETT_URL=... JETT_NETWORK=... STELLAR_SECRET=... node examples/pay.mjs <model> "<prompt>" [max_tokens]');
  process.exit(2);
}

const signer = createEd25519Signer(STELLAR_SECRET, JETT_NETWORK);
const pay = wrapFetchWithPaymentFromConfig(fetch, {
  schemes: [{ network: JETT_NETWORK, client: new ExactStellarScheme(signer) }],
});

const res = await pay(`${JETT_URL.replace(/\/$/, "")}/v1/chat/completions`, {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({
    model,
    max_tokens: maxTokens ? Number(maxTokens) : undefined,
    messages: [{ role: "user", content: prompt }],
  }),
});
const body = await res.json();
if (!res.ok) {
  console.error(`HTTP ${res.status}`, JSON.stringify(body));
  process.exit(1);
}
if (JETT_RESPONSE_FILE) writeFileSync(JETT_RESPONSE_FILE, JSON.stringify(body));
const header = res.headers.get("payment-response");
const settlement = header ? decodePaymentResponseHeader(header) : null;

console.log("answer:", body.choices?.[0]?.message?.content);
if (settlement) {
  const explorer = JETT_NETWORK === "stellar:pubnet" ? "public" : "testnet";
  console.log("payer: ", settlement.payer);
  console.log("tx:    ", settlement.transaction);
  console.log(`link:   https://stellar.expert/explorer/${explorer}/tx/${settlement.transaction}`);
}
console.log("receipt:", JSON.stringify(body.jett_receipt?.fields));
