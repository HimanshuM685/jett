// Verifies a Jett receipt: its signature against GET /pubkey, and that the answer is the one
// that was signed.
//   node examples/verify_receipt.mjs response.json <coordinator url>
// response.json is a saved chat completion.
import { createHash, createPublicKey, verify } from "node:crypto";
import { readFileSync } from "node:fs";

const [file, url] = process.argv.slice(2);
if (!file || !url) { console.error("usage: verify_receipt.mjs response.json <coordinator url>"); process.exit(2); }
const base = url.replace(/\/$/, "");

const { jett_receipt: r, choices } = JSON.parse(readFileSync(file, "utf8"));
if (!r) { console.error("no jett_receipt in file"); process.exit(1); }

// Trust the key the coordinator publishes, not the one inside the response.
const pubHex = (await (await fetch(`${base}/pubkey`)).text()).trim();
// 302a300506032b6570032100 = DER prefix for a raw ed25519 public key
const key = createPublicKey({ key: Buffer.from("302a300506032b6570032100" + pubHex, "hex"), format: "der", type: "spki" });
const ok = verify(null, Buffer.from(r.msg), key, Buffer.from(r.sig, "hex"));

const [version, job, payer, nodePayout, model, tokens, reqHash, respHash, tx, ts] = r.msg.split("|");
console.log(ok ? "signature OK" : "signature INVALID");
console.log({ version, job, payer, nodePayout, model, tokens, reqHash, respHash, tx, ts: new Date(ts * 1000).toISOString() });
if (r.pubkey !== pubHex) console.log("warning: receipt pubkey differs from /pubkey");
if (!ok) process.exit(1);

const answer = choices.map((c) => c.message?.content).filter((c) => typeof c === "string").join("\n");
const same = createHash("sha256").update(answer).digest("hex") === respHash;
console.log(same ? "answer matches the receipt" : "answer DOES NOT match the receipt");
if (!same) process.exit(1);

if (tx) console.log(`paid in Stellar transaction ${tx}`);
else console.log("paid from prepaid credit (no per-call transaction)");
