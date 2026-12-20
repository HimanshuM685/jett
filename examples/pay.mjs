// Pays for one Jett chat completion with x402 on Stellar testnet and prints the answer and tx hash.
//   STELLAR_SECRET="$(stellar keys secret agent-1)" node examples/pay.mjs "your prompt"
// The secret is read from the environment only; never put it in a file.
import { writeFileSync } from "node:fs";
import { wrapFetchWithPaymentFromConfig, decodePaymentResponseHeader } from "@x402/fetch";
import { createEd25519Signer } from "@x402/stellar";
import { ExactStellarScheme } from "@x402/stellar/exact/client";

const secret = process.env.STELLAR_SECRET;
if (!secret) {
  console.error('Set STELLAR_SECRET, e.g. STELLAR_SECRET="$(stellar keys secret agent-1)"');
  process.exit(2);
}
const base = (process.env.JETT_URL ?? "http://127.0.0.1:8787").replace(/\/$/, "");
const prompt = process.argv[2] ?? "Say hello in five words.";

const signer = createEd25519Signer(secret, "stellar:testnet");
const pay = wrapFetchWithPaymentFromConfig(fetch, {
  schemes: [{ network: "stellar:*", client: new ExactStellarScheme(signer) }],
});

const res = await pay(`${base}/v1/chat/completions`, {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({
    model: process.env.JETT_MODEL,
    max_tokens: Number(process.env.JETT_MAX_TOKENS ?? 128),
    messages: [{ role: "user", content: prompt }],
  }),
});
const body = await res.json();
if (!res.ok) {
  console.error(`HTTP ${res.status}`, JSON.stringify(body));
  process.exit(1);
}
if (process.env.JETT_RESPONSE_FILE) writeFileSync(process.env.JETT_RESPONSE_FILE, JSON.stringify(body));
const header = res.headers.get("payment-response");
const settlement = header ? decodePaymentResponseHeader(header) : null;

console.log("answer:", body.choices?.[0]?.message?.content);
if (settlement) {
  console.log("payer: ", settlement.payer);
  console.log("tx:    ", settlement.transaction);
  console.log("link:   https://stellar.expert/explorer/testnet/tx/" + settlement.transaction);
}
console.log("receipt:", JSON.stringify(body.jett_receipt?.fields));
