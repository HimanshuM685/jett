// Payout script against a real Postgres and a stand-in for Horizon. Run: node --test scripts/
// Needs JETT_TEST_DATABASE_URL (default postgres://postgres@127.0.0.1:54329/postgres).
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createServer } from "node:http";
import { readFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import pg from "pg";
import { Asset, Keypair, TransactionBuilder, Networks } from "@stellar/stellar-sdk";

const ISSUER = Keypair.random().publicKey();
const treasury = Keypair.random();
const [alice, bob, broke, exchange] = [0, 1, 2, 3].map(() => Keypair.random().publicKey());

/** Horizon stand-in. `submit` decides what POST /transactions does; landed hashes are found later. */
function horizon() {
  const h = { submit: "ok", noTrust: null, meet: null, landed: new Map(), sent: [] };
  const account = (id, usdc) => ({
    id, account_id: id, sequence: "100", subentry_count: 0, last_modified_ledger: 1, paging_token: id,
    thresholds: { low_threshold: 0, med_threshold: 0, high_threshold: 0 }, flags: {}, signers: [], data: id === exchange ? { "config.memo_required": "MQ==" } : {},
    // the SDK renames `data` to `data_attr` because of this link, as with the real Horizon
    _links: { data: { href: `http://127.0.0.1/accounts/${id}/data/{key}`, templated: true } },
    balances: [{ asset_type: "native", balance: "100.0000000" },
      ...(usdc ? [{ asset_type: "credit_alphanum4", asset_code: "USDC", asset_issuer: ISSUER, balance: usdc }] : [])],
  });
  const accounts = { [treasury.publicKey()]: "1000.0000000", [alice]: "0.0000000", [bob]: "0.0000000", [broke]: null, [exchange]: "0.0000000" };
  h.server = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      const send = (status, v) => res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(v));
      const [, kind, id] = req.url.split("?")[0].split("/");
      if (h.meet && id === treasury.publicKey()) {
        // hold both runs here, after they read what is owed and before they save a payment
        h.meet.push(() => send(200, account(id, accounts[id])));
        if (h.meet.length === 2) h.meet.splice(0).forEach((go) => go());
        return;
      }
      if (req.method === "GET" && kind === "accounts") return id in accounts ? send(200, account(id, accounts[id])) : send(404, {});
      if (req.method === "GET" && kind === "transactions") {
        return h.landed.has(id) ? send(200, { hash: id, successful: h.landed.get(id) }) : send(404, {});
      }
      if (req.method === "POST" && kind === "transactions") {
        const xdr = new URLSearchParams(body).get("tx");
        const tx = TransactionBuilder.fromXDR(xdr, Networks.TESTNET);
        const hash = Buffer.from(tx.hash()).toString("hex");
        h.sent.push(tx);
        const operations = tx.operations.map((o) => (o.destination === h.noTrust ? "op_no_trust" : "op_success"));
        if (operations.includes("op_no_trust")) {
          return send(400, { title: "Transaction Failed", extras: { result_codes: { transaction: "tx_failed", operations } } });
        }
        if (h.submit === "underfunded") {
          return send(400, { extras: { result_codes: { transaction: "tx_failed", operations: ["op_underfunded", "op_underfunded"] } } });
        }
        if (h.submit === "timeout") return send(504, { type: "timeout", title: "Timeout" });
        if (h.submit === "timeout-but-lands") {
          h.landed.set(hash, true);
          return send(504, { type: "timeout", title: "Timeout" });
        }
        h.landed.set(hash, true);
        return send(200, { hash, successful: true });
      }
      send(404, {});
    });
  });
  return h;
}

async function setup() {
  const admin = process.env.JETT_TEST_DATABASE_URL ?? "postgres://postgres@127.0.0.1:54329/postgres";
  const name = `jett_payout_${randomUUID().replaceAll("-", "")}`;
  const a = new pg.Client({ connectionString: admin });
  await a.connect();
  await a.query(`CREATE DATABASE ${name}`);
  await a.end();
  const url = `${admin.slice(0, admin.lastIndexOf("/"))}/${name}`;
  const db = new pg.Client({ connectionString: url });
  await db.connect();
  await db.query(readFileSync(new URL("../../db/migrations/0001_init.sql", import.meta.url), "utf8"));
  // alice is owed 0.8, bob 0.4, broke (no trustline) 0.5, carol only 0.0001 (under the minimum)
  await db.query(`INSERT INTO accounts (user_id, payout_address) VALUES ('alice', '${alice}'), ('bob', '${bob}'),
    ('broke', '${broke}'), ('carol', '${alice}')`);
  const job = (owner, share) => db.query(
    "INSERT INTO jobs (id, payer, node_owner, model, tokens, charged, node_share, fee, receipt) VALUES ($1, 'p', $2, 'm', 1, $3, $3, 0, 'r')",
    [randomUUID(), owner, share],
  );
  await job("alice", 5_000_000); await job("alice", 3_000_000); await job("bob", 4_000_000);
  await job("broke", 5_000_000); await job("carol", 1_000);
  const h = horizon();
  await new Promise((r) => h.server.listen(0, "127.0.0.1", r));
  const run = (...args) => new Promise((resolve) => {
    execFile(process.execPath, [new URL("./payout.mjs", import.meta.url).pathname, ...args], {
      env: { ...process.env, DATABASE_URL: url, STELLAR_SECRET: treasury.secret(), JETT_PAY_TO: treasury.publicKey(), JETT_NETWORK: "",
        JETT_PAYOUT_ASSET: `USDC:${ISSUER}`, JETT_ASSET: new Asset("USDC", ISSUER).contractId(Networks.TESTNET), STELLAR_HORIZON_URL: `http://127.0.0.1:${h.server.address().port}`,
        JETT_PAYOUT_MIN: "", // unset, like the network: the testnet defaults apply
        ...(args.includes("--wrong-key") ? { STELLAR_SECRET: Keypair.random().secret() } : {}),
        ...(args.includes("--wrong-asset") ? { JETT_ASSET: new Asset("EURC", ISSUER).contractId(Networks.TESTNET) } : {}),
        ...(args.includes("--no-asset") ? { JETT_ASSET: "", JETT_PAYOUT_ASSET: "" } : {}),
        ...(args.includes("--pubnet") ? { JETT_NETWORK: "stellar:pubnet" } : {}) },
    }, (err, stdout, stderr) => resolve({ code: err?.code ?? 0, out: stdout + stderr }));
  });
  const owed = async () => Object.fromEntries((await db.query(
    "SELECT user_id, owed FROM contributor_totals ORDER BY user_id")).rows.map((r) => [r.user_id, Number(r.owed)]));
  const done = async () => { h.server.close(); await db.end(); };
  return { db, h, run, owed, done };
}

const paidTo = (tx) => tx.operations.map((o) => [o.destination, o.amount]).sort();

test("pays everyone owed above the minimum, once, in one transaction", async () => {
  const t = await setup();
  try {
    const r = await t.run();
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /skipped .*no USDC trustline/);
    assert.equal(t.h.sent.length, 1);
    assert.deepEqual(paidTo(t.h.sent[0]), [[alice, "0.8000000"], [bob, "0.4000000"]].sort());
    const { rows } = await t.db.query("SELECT DISTINCT tx_hash FROM payouts");
    assert.deepEqual(rows, [{ tx_hash: Buffer.from(t.h.sent[0].hash()).toString("hex") }]);
    assert.match(rows[0].tx_hash, /^[0-9a-f]{64}$/);
    assert.deepEqual(await t.owed(), { alice: 0, bob: 0, broke: 5_000_000, carol: 1_000 });
    const again = await t.run();
    assert.match(again.out, /nothing to pay/);
    assert.equal(t.h.sent.length, 1, "a second run sends nothing");
  } finally { await t.done(); }
});

test("two runs at once pay everyone only once", async () => {
  const t = await setup();
  try {
    t.h.meet = [];
    const runs = await Promise.all([t.run(), t.run()]);
    assert.deepEqual(runs.map((r) => r.code).sort(), [0, 1], runs.map((r) => r.out).join("\n"));
    assert.ok(runs.some((r) => r.out.includes("another payout run is in progress")));
    assert.equal(t.h.sent.length, 1);
    assert.equal((await t.db.query("SELECT count(*)::int AS n FROM payouts")).rows[0].n, 2);
    assert.deepEqual(await t.owed(), { alice: 0, bob: 0, broke: 5_000_000, carol: 1_000 });
  } finally { await t.done(); }
});

test("an unknown outcome that later lands is not paid again", async () => {
  const t = await setup();
  try {
    t.h.submit = "timeout-but-lands";
    const r = await t.run();
    assert.notEqual(r.code, 0);
    assert.match(r.out, /outcome unknown/);
    assert.equal((await t.owed()).alice, 0, "pending counts as committed");
    t.h.submit = "ok";
    const again = await t.run();
    assert.equal(again.code, 0, again.out);
    assert.match(again.out, /earlier payout .*: sent/);
    assert.equal(t.h.sent.length, 1, "nothing sent twice");
    const { rows } = await t.db.query("SELECT DISTINCT status FROM payouts");
    assert.deepEqual(rows, [{ status: "sent" }]);
  } finally { await t.done(); }
});

test("an unknown outcome that never lands is paid again only after its time limit", async () => {
  const t = await setup();
  try {
    t.h.submit = "timeout";
    assert.notEqual((await t.run()).code, 0);
    const early = await t.run();
    assert.match(early.out, /may still land/);
    assert.equal(t.h.sent.length, 1, "nothing new while it could still land");
    await t.db.query("UPDATE payouts SET created_at = now() - interval '10 minutes'");
    t.h.submit = "ok";
    const late = await t.run();
    assert.equal(late.code, 0, late.out);
    assert.match(late.out, /earlier payout .*: failed/);
    assert.equal(t.h.sent.length, 2);
    assert.deepEqual(await t.owed(), { alice: 0, bob: 0, broke: 5_000_000, carol: 1_000 });
    const { rows } = await t.db.query("SELECT status, count(*)::int AS n FROM payouts GROUP BY status ORDER BY status");
    assert.deepEqual(rows, [{ status: "failed", n: 2 }, { status: "sent", n: 2 }]);
  } finally { await t.done(); }
});

test("refuses to pay in a token other than the one callers pay in", async () => {
  const t = await setup();
  try {
    const r = await t.run("--wrong-asset");
    assert.notEqual(r.code, 0);
    assert.match(r.out, /not the token in JETT_ASSET/);
    assert.equal(t.h.sent.length, 0);
  } finally { await t.done(); }
});

test("the token defaults to USDC on testnet and must be given on any other network", async () => {
  const t = await setup();
  try {
    const testnet = await t.run("--no-asset", "--dry-run");
    assert.equal(testnet.code, 0, testnet.out);
    const pubnet = await t.run("--no-asset", "--pubnet");
    assert.notEqual(pubnet.code, 0);
    assert.match(pubnet.out, /set JETT_PAYOUT_ASSET/);
    assert.equal(t.h.sent.length, 0);
  } finally { await t.done(); }
});

test("an address the network refuses is left out and the others are paid", async () => {
  const t = await setup();
  try {
    t.h.noTrust = alice; // passes the check before sending, then loses its trustline
    const r = await t.run();
    assert.equal(r.code, 0, r.out);
    assert.ok(r.out.includes(`skipped ${alice}: op_no_trust`), r.out);
    assert.equal(t.h.sent.length, 2);
    assert.deepEqual(paidTo(t.h.sent[1]), [[bob, "0.4000000"]]);
    assert.deepEqual(await t.owed(), { alice: 8_000_000, bob: 0, broke: 5_000_000, carol: 1_000 });
  } finally { await t.done(); }
});

test("a rejection that is not a destination's fault stops the run", async () => {
  const t = await setup();
  try {
    t.h.submit = "underfunded";
    const r = await t.run();
    assert.notEqual(r.code, 0);
    assert.match(r.out, /was rejected/);
    assert.equal(t.h.sent.length, 1);
    assert.equal((await t.owed()).alice, 8_000_000);
  } finally { await t.done(); }
});

test("an address that needs a memo does not block the others", async () => {
  const t = await setup();
  try {
    await t.db.query("UPDATE accounts SET payout_address = $1 WHERE user_id = 'alice'", [exchange]);
    const r = await t.run();
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /payments with a memo/);
    assert.deepEqual(paidTo(t.h.sent[0]), [[bob, "0.4000000"]]);
    assert.equal((await t.owed()).alice, 8_000_000);
  } finally { await t.done(); }
});

test("refuses a key that is not the treasury's", async () => {
  const t = await setup();
  try {
    const r = await t.run("--wrong-key");
    assert.notEqual(r.code, 0);
    assert.match(r.out, /not the key of JETT_PAY_TO/);
    assert.equal(t.h.sent.length, 0);
  } finally { await t.done(); }
});

test("dry run sends and records nothing", async () => {
  const t = await setup();
  try {
    const r = await t.run("--dry-run");
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /dry run/);
    assert.equal(t.h.sent.length, 0);
    assert.equal((await t.db.query("SELECT count(*)::int AS n FROM payouts")).rows[0].n, 0);
  } finally { await t.done(); }
});
