// Pays contributors what they are owed, as plain Stellar payments from the treasury account.
//
//   cd web && node --env-file=../.env scripts/payout.mjs [--dry-run]
//
// Needs DATABASE_URL, JETT_PAY_TO (the treasury) and JETT_TREASURY_SECRET (its key, read from the environment only;
// STELLAR_SECRET works too). The web server runs the same payout every 5 minutes when it has the key.
// JETT_NETWORK, JETT_ASSET, JETT_PAYOUT_ASSET, STELLAR_HORIZON_URL and JETT_PAYOUT_MIN default to testnet values.
//
// Never pays twice: each transaction has a time limit and its hash is saved as `pending` before it
// is sent. A later run marks a pending hash `sent` if it is on the network, or `failed` once its
// time limit has passed without it landing (it can no longer land).
// Two runs at once cannot pay the same earnings: see reserve().
import pg from "pg";
import {
  Asset, BASE_FEE, Horizon, Keypair, Networks, NotFoundError, Operation, StrKey, TransactionBuilder,
} from "@stellar/stellar-sdk";
import { pathToFileURL } from "node:url";
import { setting } from "../lib/defaults.mjs";

const TX_SECONDS = 300;
const MAX_PAYMENTS = 100; // Stellar's limit of operations per transaction
// Rejections that are the destination's fault: leave that one out and pay the others.
const BAD_DESTINATION = new Set(["op_no_destination", "op_no_trust", "op_not_authorized", "op_line_full"]);

class PayoutError extends Error {}
function fail(msg) {
  throw new PayoutError(msg);
}

/**
 * One payout run. The web server calls it every few minutes; run as a script it is the same run.
 * `secret` is the treasury's key (default: JETT_TREASURY_SECRET or STELLAR_SECRET from the environment).
 */
export async function payouts({ dry = false, secret = setting("JETT_TREASURY_SECRET") || setting("STELLAR_SECRET"), log = console.log } = {}) {
const env = (k) => setting(k) || fail(`set ${k}`);
const passphrase = { "stellar:testnet": Networks.TESTNET, "stellar:pubnet": Networks.PUBLIC }[env("JETT_NETWORK")]
  ?? fail("JETT_NETWORK must be stellar:testnet or stellar:pubnet");
const [code, issuer] = env("JETT_PAYOUT_ASSET").split(":");
const asset = new Asset(code, issuer);
if (asset.contractId(passphrase) !== env("JETT_ASSET")) fail("JETT_PAYOUT_ASSET is not the token in JETT_ASSET");
const min = BigInt(env("JETT_PAYOUT_MIN"));
if (!secret) fail("set JETT_TREASURY_SECRET");
const treasury = Keypair.fromSecret(secret);
if (treasury.publicKey() !== env("JETT_PAY_TO")) fail("the treasury secret is not the key of JETT_PAY_TO");
const horizonUrl = env("STELLAR_HORIZON_URL");
const horizon = new Horizon.Server(horizonUrl, { allowHttp: horizonUrl.startsWith("http://") });
const explorer = passphrase === Networks.PUBLIC ? "public" : "testnet";

/** Base units as the 7-decimal string Stellar operations take. */
const amount = (n) => `${n / 10_000_000n}.${(n % 10_000_000n).toString().padStart(7, "0")}`;
const holds = (acct) =>
  acct.balances.find((b) => b.asset_code === code && b.asset_issuer === issuer);

const db = new pg.Client({ connectionString: env("DATABASE_URL") });
await db.connect();
try {
  await resolvePending();
  await payOwed();
} finally {
  await db.end();
}

async function lookup(hash) {
  try {
    return await horizon.transactions().transaction(hash).call();
  } catch (e) {
    if (e instanceof NotFoundError) return null;
    throw e;
  }
}

async function resolvePending() {
  const { rows } = await db.query(
    "SELECT tx_hash, min(created_at) AS created_at FROM payouts WHERE status = 'pending' GROUP BY tx_hash",
  );
  for (const { tx_hash, created_at } of rows) {
    const tx = await lookup(tx_hash);
    const expired = Date.now() > new Date(created_at).getTime() + (TX_SECONDS + 60) * 1000;
    const status = tx ? (tx.successful ? "sent" : "failed") : expired ? "failed" : null;
    if (!status) fail(`payout ${tx_hash} may still land; run again in a few minutes`);
    await db.query("UPDATE payouts SET status = $2 WHERE tx_hash = $1 AND status = 'pending'", [tx_hash, status]);
    log(`earlier payout ${tx_hash}: ${status}`);
  }
}

async function payOwed() {
  const { rows } = await db.query(
    "SELECT user_id, payout_address, owed FROM contributor_totals WHERE owed >= $1 AND payout_address IS NOT NULL ORDER BY owed DESC LIMIT $2",
    [min.toString(), MAX_PAYMENTS],
  );
  const pay = [];
  for (const r of rows) {
    // one payment that cannot arrive would fail the whole transaction
    const why = await problem(r.payout_address);
    if (why) log(`skipped ${r.payout_address}: ${why}`);
    else pay.push({ ...r, owed: BigInt(r.owed) });
  }
  if (!pay.length) return log("nothing to pay");
  // send() names the destinations that made the network reject the payment; try again without them
  for (let rest = pay; rest.length;) {
    const bad = await send(rest);
    if (!bad.size) return;
    rest = rest.filter((_, i) => !bad.has(i));
  }
  log("nobody could be paid");
}

/** Why `address` cannot be paid, or null. */
async function problem(address) {
  if (!StrKey.isValidEd25519PublicKey(address)) return "not a G... address";
  const acct = await horizon.loadAccount(address).catch(() => null);
  if (!acct) return "no such account";
  if (!holds(acct)) return `no ${code} trustline`;
  if (acct.data_attr["config.memo_required"] === "MQ==") return "it only accepts payments with a memo";
  return null;
}

/**
 * Saves the payments as pending, if every one is still owed. The table lock ends with the
 * transaction, so unlike a session lock it also works through a connection pooler (Neon's pooled URL).
 */
async function reserve(pay, hash) {
  await db.query("BEGIN");
  await db.query("LOCK TABLE payouts IN SHARE ROW EXCLUSIVE MODE");
  for (const p of pay) {
    const { rowCount } = await db.query(
      `INSERT INTO payouts (user_id, address, amount, tx_hash)
       SELECT user_id, $2, $3, $4 FROM contributor_totals WHERE user_id = $1 AND owed >= $3`,
      [p.user_id, p.payout_address, p.owed.toString(), hash],
    );
    if (rowCount !== 1) {
      await db.query("ROLLBACK");
      fail("another payout run is in progress; nothing was sent by this one");
    }
  }
  await db.query("COMMIT");
}

/** Pays everyone in one transaction. Returns the positions in `pay` that made it fail; empty if paid. */
async function send(pay) {
  const total = pay.reduce((s, p) => s + p.owed, 0n);
  const source = await horizon.loadAccount(treasury.publicKey());
  const [whole, frac = ""] = (holds(source)?.balance ?? "0").split(".");
  const have = BigInt(whole) * 10_000_000n + BigInt(frac.padEnd(7, "0"));
  if (have < total) fail(`treasury holds ${amount(have)} ${code}, needs ${amount(total)}`);

  const b = new TransactionBuilder(source, { fee: BASE_FEE, networkPassphrase: passphrase }).setTimeout(TX_SECONDS);
  for (const p of pay) b.addOperation(Operation.payment({ destination: p.payout_address, asset, amount: amount(p.owed) }));
  const tx = b.build();
  tx.sign(treasury);
  const hash = Buffer.from(tx.hash()).toString("hex");
  for (const p of pay) log(`${p.payout_address}  ${amount(p.owed)} ${code}`);
  if (dry) {
    log(`dry run: would send ${amount(total)} ${code} in ${pay.length} payments`);
    return new Set();
  }

  await reserve(pay, hash);

  try {
    // problem() already checked for memos; the SDK's own check would throw before sending
    await horizon.submitTransaction(tx, { skipMemoRequiredCheck: true });
  } catch (e) {
    const codes = e?.response?.data?.extras?.result_codes;
    if (!codes) fail(`sent ${hash}, outcome unknown (${e.message}); run again to check it`);
    await db.query("UPDATE payouts SET status = 'failed' WHERE tx_hash = $1 AND status = 'pending'", [hash]);
    const ops = codes.operations ?? [];
    const bad = new Set(ops.flatMap((c, i) => (BAD_DESTINATION.has(c) ? [i] : [])));
    if (bad.size && ops.every((c) => c === "op_success" || BAD_DESTINATION.has(c))) {
      for (const i of bad) log(`skipped ${pay[i].payout_address}: ${ops[i]}`);
      return bad;
    }
    fail(`payout ${hash} was rejected: ${JSON.stringify(codes)}`);
  }
  await db.query("UPDATE payouts SET status = 'sent' WHERE tx_hash = $1 AND status = 'pending'", [hash]);
  log(`paid ${amount(total)} ${code} to ${pay.length} accounts`);
  log(`tx:   ${hash}\nlink: https://stellar.expert/explorer/${explorer}/tx/${hash}`);
  return new Set();
}
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  try {
    await payouts({ dry: process.argv.includes("--dry-run") });
  } catch (e) {
    console.error(`error: ${e.message}`);
    process.exit(1);
  }
}
