// Verifies a Jett receipt signature against the coordinator's public key (GET /pubkey).
//   node examples/verify_receipt.mjs response.json [http://127.0.0.1:8787]
// response.json is a saved chat completion. On-chain inclusion (Merkle root) is not built yet.
import { createPublicKey, verify } from "node:crypto";
import { readFileSync } from "node:fs";

const [file, base = "http://127.0.0.1:8787"] = process.argv.slice(2);
if (!file) { console.error("usage: verify_receipt.mjs response.json [coordinator-url]"); process.exit(2); }

const { jett_receipt: r } = JSON.parse(readFileSync(file, "utf8"));
if (!r) { console.error("no jett_receipt in file"); process.exit(1); }

// Trust the key the coordinator publishes, not the one inside the response.
const pubHex = (await (await fetch(`${base.replace(/\/$/, "")}/pubkey`)).text()).trim();
// 302a300506032b6570032100 = DER prefix for a raw ed25519 public key
const key = createPublicKey({ key: Buffer.from("302a300506032b6570032100" + pubHex, "hex"), format: "der", type: "spki" });
const ok = verify(null, Buffer.from(r.msg), key, Buffer.from(r.sig, "hex"));

const [version, job, payer, node, model, tokens, reqHash, respHash, tx, ts] = r.msg.split("|");
console.log(ok ? "signature OK" : "signature INVALID");
console.log({ version, job, payer, node, model, tokens, reqHash, respHash, tx, ts: new Date(ts * 1000).toISOString() });
if (r.pubkey !== pubHex) console.log("warning: receipt pubkey differs from /pubkey");
process.exit(ok ? 0 : 1);
