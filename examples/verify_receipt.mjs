// Verifies a Jett receipt: its signature against GET /pubkey, that the answer is the
// one that was signed, then its inclusion in the epoch
// whose Merkle root the jett-settle contract stores on Stellar.
//   node examples/verify_receipt.mjs response.json <coordinator url>
// response.json is a saved chat completion. To check the on-chain root, set
// JETT_SETTLE_CONTRACT, JETT_NETWORK and STELLAR_RPC_URL.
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

if (tx) {
  const res = await fetch(`${base}/receipts/${encodeURIComponent(job)}/proof`);
  const p = await res.json();
  if (!res.ok) {
    console.log(`inclusion: ${p.error}`);
  } else {
    // Same hashing as crates/jett-coordinator/src/ledger.rs: tagged, children sorted.
    const sha = (...parts) => createHash("sha256").update(Buffer.concat(parts)).digest();
    const root = p.proof
      .map((h) => Buffer.from(h, "hex"))
      .reduce((a, b) => sha(Buffer.from([1]), ...[a, b].sort(Buffer.compare)), sha(Buffer.from([0]), Buffer.from(r.msg)))
      .toString("hex");
    const contractId = process.env.JETT_SETTLE_CONTRACT;
    const want = contractId ? await onChainRoot(contractId, p.epoch) : p.root;
    const where = contractId ? `on-chain, contract ${contractId}` : "coordinator's claim only, set JETT_SETTLE_CONTRACT to check on-chain";
    console.log(`inclusion ${root === want ? "OK" : "INVALID"}: epoch ${p.epoch} (${where})`);
    if (root !== want) process.exit(1);
  }
}

async function onChainRoot(contractId, epoch) {
  const { contract, Networks } = await import("@stellar/stellar-sdk");
  const passphrase = { "stellar:testnet": Networks.TESTNET, "stellar:pubnet": Networks.PUBLIC }[process.env.JETT_NETWORK];
  if (!passphrase || !process.env.STELLAR_RPC_URL) throw new Error("set JETT_NETWORK and STELLAR_RPC_URL");
  const client = await contract.Client.from({
    contractId,
    networkPassphrase: passphrase,
    rpcUrl: process.env.STELLAR_RPC_URL,
  });
  const { result } = await client.root({ epoch: BigInt(epoch) });
  return result ? Buffer.from(result).toString("hex") : null;
}
