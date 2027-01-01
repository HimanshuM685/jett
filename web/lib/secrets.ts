import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { config } from "./config.ts";

/** A new API key or node token: shown once, stored as its sha256 (what the coordinator looks up). */
export function newSecret(prefix: "jett_sk_" | "jett_nt_") {
  const secret = prefix + randomBytes(32).toString("hex");
  return { secret, hash: createHash("sha256").update(secret).digest("hex"), shown: secret.slice(0, 14) };
}

function key(): Buffer {
  const k = Buffer.from(config.walletKey(), "hex");
  if (k.length !== 32) throw new Error("JETT_WALLET_KEY must be 64 hex chars");
  return k;
}

/** AES-256-GCM, stored as iv:tag:ciphertext in hex. */
export function encrypt(plain: string): string {
  const iv = randomBytes(12);
  const c = createCipheriv("aes-256-gcm", key(), iv);
  const ct = Buffer.concat([c.update(plain, "utf8"), c.final()]);
  return [iv, c.getAuthTag(), ct].map((b) => b.toString("hex")).join(":");
}

export function decrypt(stored: string): string {
  const [iv, tag, ct] = stored.split(":").map((h) => Buffer.from(h, "hex"));
  const d = createDecipheriv("aes-256-gcm", key(), iv);
  d.setAuthTag(tag);
  return Buffer.concat([d.update(ct), d.final()]).toString("utf8");
}
