// Top-ups: what people are told when one fails, above all whether they paid. And an outage is not an empty wallet.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import test from "node:test";
import { Keypair } from "@stellar/stellar-sdk";
import { broke, payTopUp, refused } from "../lib/topup.ts";

const free = (r) => !r.ok && !r.unsure && r.error.includes("You weren't charged.");

test("a refusal before any money moves says so", () => {
  for (const [status, error] of [
    [401, "sign in first"],
    [402, "invalid_exact_stellar_payload_simulation_failed"],
    [402, "settlement failed: insufficient_funds"],
    [402, "signature_expired"],
    [502, "facilitator verify: HTTP 503 settle_busy"],
    [503, "database unavailable"],
    [400, "amount must be a positive whole number of asset base units"],
  ]) assert.ok(free(refused(status, { error }, true)), `${status} ${error}`);
  assert.match(refused(402, { error: "settlement failed: insufficient_funds" }, true).error, /enough USDC/);
});

test("whenever the money may have moved, it says not to pay again", () => {
  const tx = "ab".repeat(32);
  assert.deepEqual([refused(424, { x402_tx: tx }, true)].map((r) => [r.unsure, r.byHand, r.tx]), [[true, true, tx]]);
  assert.ok(!broke(new TypeError("fetch failed"), true).byHand); // the coordinator carries on and adds the credit itself
  const late = refused(500, { error: `paid in transaction ${tx} but not credited yet; it will be credited by hand` }, true);
  assert.deepEqual([late.unsure, late.byHand, late.tx], [true, true, tx]);
  for (const r of [
    refused(504, null, true), // a proxy's error page
    refused(502, null, true),
    refused(500, { error: "internal error" }, true),
    refused(402, { error: "payment already used" }, true),
    refused(402, { error: "settlement failed: duplicate_settlement" }, true),
    broke(new TypeError("fetch failed"), true),
  ]) assert.ok(r.unsure && /Don't pay again/.test(r.error) && !r.error.includes("weren't charged"), JSON.stringify(r));
  assert.ok(free(refused(502, null, false)));
});

test("an exception before paying names its cause", () => {
  assert.match(broke(new Error("Failed to create payment payload: The user rejected this request."), false).error, /approve/);
  assert.match(broke(new Error("Stellar account G has insufficient balance for asset C"), false).error, /enough USDC/);
  assert.match(broke(new Error("Stellar trustline is missing for account G"), false).error, /set up to hold/);
  assert.match(broke(new TypeError("fetch failed"), false).error, /network didn't answer/);
});

test("payTopUp pays once, and knows if the payment had left when the line went dead", async () => {
  const network = "stellar:testnet";
  const accepts = [{ scheme: "exact", network, amount: "10000000", asset: "C", payTo: "G", maxTimeoutSeconds: 120, extra: {} }];
  const terms = () => new Response("{}", { status: 402, headers: { "payment-required": btoa(JSON.stringify({ x402Version: 2, resource: { url: "http://j" }, accepts })) } });
  const run = async (second, client = {}) => {
    let calls = 0, left = 0;
    const r = await payTopUp({
      url: "http://j/topup", amount: BigInt(10_000_000), network, sending: () => left++,
      client: {
        scheme: "exact", createPaymentPayload: async () => ({ x402Version: 2, payload: { transaction: "AAAA" } }),
        findDefaultAsset: () => ({ asset: "C", decimals: 7, symbol: "USDC" }), ...client,
      },
      fetch: async () => (calls++ ? second() : terms()),
    });
    return { r, calls, left };
  };
  const paid = await run(() => Response.json({ balance: "12000000", x402_tx: "t" }));
  assert.deepEqual(paid, { r: { ok: true, credit: "12000000", tx: "t" }, calls: 2, left: 1 });
  const dead = await run(() => { throw new TypeError("fetch failed"); });
  assert.deepEqual([dead.r.unsure, dead.calls, dead.left], [true, 2, 1]);
  const declined = await run(null, { createPaymentPayload: async () => { throw new Error("User declined access"); } });
  assert.ok(free(declined.r));
  assert.deepEqual([declined.calls, declined.left], [1, 0]);
});

test("an outage is not an empty wallet", async () => {
  let status = 404, asked = 0;
  const server = createServer((_, res) => {
    asked++;
    res.writeHead(status, { "content-type": "application/json" }).end("{}");
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  process.env.STELLAR_HORIZON_URL = `http://127.0.0.1:${server.address().port}`;
  const { balances, payoutProblem, Unreachable } = await import("../lib/stellar.ts");
  const g = Keypair.random().publicKey();
  try {
    assert.equal(await balances(g), null);
    assert.match(await payoutProblem(g), /does not exist/);
    assert.equal(asked, 2);
    status = 503;
    await assert.rejects(balances(g), Unreachable);
    assert.equal(asked, 4); // asked twice
    await assert.rejects(payoutProblem(g), Unreachable);
  } finally {
    server.close();
  }
});
