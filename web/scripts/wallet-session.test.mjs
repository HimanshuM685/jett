// Wallet sign-in: only a fresh challenge, made here, signed by the address's own key, signs you in.
import assert from "node:assert/strict";
import test from "node:test";
import { Keypair } from "@stellar/stellar-sdk";

process.env.NEON_AUTH_COOKIE_SECRET = "a".repeat(64);
const { newChallenge, checkChallenge, sessionCookie, sessionAddress } = await import("../lib/wallet-session.ts");

const host = "jett.example.com";
const kp = Keypair.random();
const sign = (c, k = kp) => ({ address: kp.publicKey(), nonce: c.nonce, expires: c.expires, signature: Buffer.from(k.signMessage(c.message)).toString("base64") });

test("a challenge signed with SEP-53 by its own key signs in", () => {
  assert.equal(checkChallenge(host, sign(newChallenge(host, kp.publicKey()))), null);
});

test("raw-bytes signatures from older wallets also work", () => {
  const c = newChallenge(host, kp.publicKey());
  assert.equal(checkChallenge(host, { ...sign(c), signature: Buffer.from(kp.sign(Buffer.from(c.message))).toString("base64") }), null);
});

test("another key, another address, another host, an old challenge or a forged nonce are refused", () => {
  const c = newChallenge(host, kp.publicKey());
  assert.match(checkChallenge(host, sign(c, Keypair.random())), /does not match/);
  assert.match(checkChallenge(host, { ...sign(c), address: Keypair.random().publicKey() }), /not made here/);
  assert.match(checkChallenge("evil.example.com", sign(c)), /not made here/);
  assert.match(checkChallenge(host, sign(c), Date.now() + 301_000), /expired/);
  assert.match(checkChallenge(host, { ...sign(c), expires: c.expires + 3600 }), /not made here/);
  assert.match(checkChallenge(host, { ...sign(c), signature: "" }), /no signature/);
  assert.throws(() => newChallenge(host, "not-an-address"));
});

test("session cookies can't be forged or used after they expire", () => {
  const v = sessionCookie(kp.publicKey());
  assert.equal(sessionAddress(v), kp.publicKey());
  const other = Keypair.random().publicKey();
  assert.equal(sessionAddress(v.replace(kp.publicKey(), other)), null);
  assert.equal(sessionAddress(v, Date.now() + 31 * 24 * 3600 * 1000), null);
  assert.equal(sessionAddress(undefined), null);
  assert.equal(sessionAddress("x.y"), null);
});
