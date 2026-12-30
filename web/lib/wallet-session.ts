// Sign-in with a Stellar wallet: the user signs a short message (SEP-53) and gets a session cookie.
// Nothing is stored. The nonce and the cookie are both HMACs under a key derived from
// NEON_AUTH_COOKIE_SECRET, so they cannot be forged and a restart does not sign anyone out.
import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { Keypair, StrKey } from "@stellar/stellar-sdk";

export const COOKIE = "jett_wallet";
export const SESSION_SECONDS = 30 * 24 * 3600;
const CHALLENGE_SECONDS = 300;

function key(): Buffer {
  const secret = process.env.NEON_AUTH_COOKIE_SECRET;
  if (!secret) throw new Error("set NEON_AUTH_COOKIE_SECRET (see .env.example)");
  return createHash("sha256").update(`jett wallet session\n${secret}`).digest();
}

const mac = (s: string) => createHmac("sha256", key()).update(s).digest("base64url");

function same(a: string, b: string): boolean {
  const x = Buffer.from(a), y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

/** The exact text the wallet signs. */
export function challengeText(host: string, address: string, nonce: string, expires: number): string {
  return [
    `${host} wants you to sign in to Jett with your Stellar account:`,
    address,
    "",
    "This only proves the account is yours. It moves no money and costs nothing.",
    "",
    `Nonce: ${nonce}`,
    `Expires: ${new Date(expires * 1000).toISOString()}`,
  ].join("\n");
}

export function newChallenge(host: string, address: string, now = Date.now()) {
  if (!StrKey.isValidEd25519PublicKey(address)) throw new Error("not a Stellar G... address");
  const expires = Math.floor(now / 1000) + CHALLENGE_SECONDS;
  const nonce = mac(`challenge|${host}|${address}|${expires}`);
  return { nonce, expires, message: challengeText(host, address, nonce, expires) };
}

/** Why the signed challenge is not good, or null if it is. `signature` is base64. */
export function checkChallenge(
  host: string,
  c: { address: string; nonce: string; expires: number; signature: string },
  now = Date.now(),
): string | null {
  if (!StrKey.isValidEd25519PublicKey(c.address)) return "not a Stellar G... address";
  if (!Number.isInteger(c.expires) || c.expires * 1000 < now) return "the sign-in request expired; try again";
  if (!same(c.nonce, mac(`challenge|${host}|${c.address}|${c.expires}`))) return "this sign-in request was not made here";
  const sig = Buffer.from(c.signature, "base64");
  if (sig.length !== 64) return "the wallet returned no signature";
  const text = challengeText(host, c.address, c.nonce, c.expires);
  const kp = Keypair.fromPublicKey(c.address);
  // SEP-53, what Freighter signs today; older wallets signed the bytes as they are
  const ok = kp.verifyMessage(text, sig) || kp.verify(Buffer.from(text), sig);
  return ok ? null : "the signature does not match this account";
}

export function sessionCookie(address: string, now = Date.now()): string {
  const expires = Math.floor(now / 1000) + SESSION_SECONDS;
  return `${address}.${expires}.${mac(`session|${address}|${expires}`)}`;
}

/** The address a session cookie belongs to, or null if it is missing, forged or expired. */
export function sessionAddress(value: string | undefined, now = Date.now()): string | null {
  if (!process.env.NEON_AUTH_COOKIE_SECRET) return null;
  const [address, exp, sig] = (value ?? "").split(".");
  if (!address || !exp || !sig) return null;
  if (Number(exp) * 1000 < now) return null;
  return same(sig, mac(`session|${address}|${exp}`)) ? address : null;
}
