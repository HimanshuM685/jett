"use server";
import { revalidatePath } from "next/cache";
import { db } from "@/lib/db";
import { decrypt, encrypt, newSecret } from "@/lib/secrets";
import { requireUser } from "@/lib/session";
import { createTestnetWallet, payoutProblem } from "@/lib/stellar";

// Every action checks the session itself: Server Functions can be called by direct POST.

export type Result = { ok: true; value?: string } | { ok: false; error: string };

const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

function name(v: unknown): string {
  return String(v ?? "").trim().slice(0, 60);
}

export async function createApiKey(label: string): Promise<Result> {
  const user = await requireUser();
  const s = newSecret("jett_sk_");
  await db.query("INSERT INTO api_keys (user_id, hash, prefix, name) VALUES ($1, $2, $3, $4)", [
    user.id, s.hash, s.shown, name(label),
  ]);
  revalidatePath("/dashboard");
  return { ok: true, value: s.secret };
}

export async function revokeApiKey(id: string): Promise<Result> {
  const user = await requireUser();
  if (!UUID.test(id)) return { ok: false, error: "unknown key" };
  await db.query("UPDATE api_keys SET revoked_at = now() WHERE id = $1 AND user_id = $2 AND revoked_at IS NULL", [
    id, user.id,
  ]);
  revalidatePath("/dashboard");
  return { ok: true };
}

export async function createNodeToken(label: string): Promise<Result> {
  const user = await requireUser();
  const s = newSecret("jett_nt_");
  await db.query("INSERT INTO node_tokens (user_id, hash, prefix, name) VALUES ($1, $2, $3, $4)", [
    user.id, s.hash, s.shown, name(label),
  ]);
  revalidatePath("/contribute");
  return { ok: true, value: s.secret };
}

export async function revokeNodeToken(id: string): Promise<Result> {
  const user = await requireUser();
  if (!UUID.test(id)) return { ok: false, error: "unknown key" };
  await db.query("UPDATE node_tokens SET revoked_at = now() WHERE id = $1 AND user_id = $2 AND revoked_at IS NULL", [
    id, user.id,
  ]);
  revalidatePath("/contribute");
  return { ok: true };
}

/** An address the user controls. Forgets any wallet Jett generated earlier. */
export async function setPayoutAddress(address: string): Promise<Result> {
  const user = await requireUser();
  const a = address.trim();
  const problem = await payoutProblem(a);
  if (problem) return { ok: false, error: problem };
  const { rows } = await db.query("SELECT wallet_secret_enc FROM accounts WHERE user_id = $1", [user.id]);
  if (rows[0]?.wallet_secret_enc) {
    return { ok: false, error: "export the generated wallet's secret key before replacing it" };
  }
  await db.query("UPDATE accounts SET payout_address = $2 WHERE user_id = $1", [user.id, a]);
  revalidatePath("/contribute");
  return { ok: true };
}

export async function createWallet(): Promise<Result> {
  const user = await requireUser();
  const { rows } = await db.query("SELECT payout_address FROM accounts WHERE user_id = $1", [user.id]);
  if (rows[0]?.payout_address) return { ok: false, error: "you already have a payout address" };
  try {
    const kp = await createTestnetWallet();
    await db.query("UPDATE accounts SET payout_address = $2, wallet_secret_enc = $3 WHERE user_id = $1", [
      user.id, kp.publicKey(), encrypt(kp.secret()),
    ]);
  } catch (e) {
    return { ok: false, error: `could not create the wallet: ${(e as Error).message}` };
  }
  revalidatePath("/contribute");
  return { ok: true };
}

/** Hands the generated wallet's secret key to its owner, then stops keeping it. */
export async function exportWallet(): Promise<Result> {
  const user = await requireUser();
  const { rows } = await db.query("SELECT wallet_secret_enc FROM accounts WHERE user_id = $1", [user.id]);
  const enc = rows[0]?.wallet_secret_enc;
  if (!enc) return { ok: false, error: "Jett holds no wallet for you" };
  const secret = decrypt(enc); // before forgetting it, so a bad key loses nothing
  await db.query("UPDATE accounts SET wallet_secret_enc = NULL WHERE user_id = $1 AND wallet_secret_enc = $2", [
    user.id, enc,
  ]);
  revalidatePath("/contribute");
  return { ok: true, value: secret };
}
