"use server";
import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { db } from "@/lib/db";
import { wrapFetchWithPaymentFromConfig } from "@x402/fetch";
import { createEd25519Signer } from "@x402/stellar";
import { ExactStellarScheme } from "@x402/stellar/exact/client";
import { catalogModels } from "@/lib/catalog";
import { removeChat } from "@/lib/chats";
import { config, units } from "@/lib/config";
import { newSecret } from "@/lib/secrets";
import { requireUser } from "@/lib/session";
import { balances, ensureHeldWallet, heldKey, payment, payoutProblem, submit, toUnits } from "@/lib/stellar";
import { withdraw } from "@/lib/withdraw";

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

/** Those of the ids that Jett offers, in the catalog's order. */
async function known(ids: unknown): Promise<string[]> {
  const { list } = await catalogModels();
  if (list.length === 0) throw new Error("the model catalog can't be read"); // don't switch everything off
  return list.map((m) => m.id).filter((id) => Array.isArray(ids) && ids.includes(id));
}

export async function createNodeToken(label: string, models: string[]): Promise<Result> {
  const user = await requireUser();
  const s = newSecret("jett_nt_");
  await db.query("INSERT INTO node_tokens (user_id, hash, prefix, name, models) VALUES ($1, $2, $3, $4, $5)", [
    user.id, s.hash, s.shown, name(label), await known(models),
  ]);
  revalidatePath("/contribute");
  return { ok: true, value: s.secret };
}

/** Picks what a computer runs. The coordinator tells it at its next heartbeat. */
export async function setNodeModels(id: string, models: string[]): Promise<Result> {
  const user = await requireUser();
  if (!UUID.test(id)) return { ok: false, error: "unknown computer" };
  const r = await db.query("UPDATE node_tokens SET models = $3 WHERE id = $1 AND user_id = $2 AND revoked_at IS NULL", [
    id, user.id, await known(models),
  ]);
  revalidatePath("/contribute");
  return r.rowCount ? { ok: true } : { ok: false, error: "This computer was removed." };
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

function amount(v: string): bigint | string {
  try {
    const n = toUnits(v);
    return n > BigInt(0) ? n : "enter an amount above zero";
  } catch {
    return "enter an amount like 1.5";
  }
}

const fail = (e: unknown): Result => ({ ok: false, error: (e as Error).message });

/** Tries again to make the wallet Jett holds for a Google account. */
export async function retryWallet(): Promise<Result> {
  const user = await requireUser();
  if (user.wallet) return { ok: true };
  try {
    await ensureHeldWallet(user.id);
  } catch (e) {
    return { ok: false, error: `could not create your wallet: ${(e as Error).message}` };
  }
  revalidatePath("/dashboard");
  return { ok: true };
}

/** Moves unspent credit to the account wallet. */
export async function withdrawCredit(value: string): Promise<Result> {
  const user = await requireUser();
  const n = amount(value);
  if (typeof n === "string") return { ok: false, error: n };
  try {
    const r = await withdraw(user.id, n);
    revalidatePath("/dashboard");
    return { ok: true, value: r.hash };
  } catch (e) {
    revalidatePath("/dashboard");
    return fail(e);
  }
}

/** Buys credit with the USDC in the wallet Jett holds, paying over x402 like any other client. */
export async function topUpFromWallet(value: string): Promise<Result> {
  const user = await requireUser();
  const n = amount(value);
  if (typeof n === "string") return { ok: false, error: n };
  if (n < BigInt(100_000)) return { ok: false, error: "the smallest top-up is 0.01" }; // MIN_PAYMENT in x402.rs
  const kp = await heldKey(user.id);
  if (!kp) return { ok: false, error: "top up from your own wallet with Freighter" };
  const have = await balances(kp.publicKey());
  if (have && have.asset < n) return { ok: false, error: "That is more than your wallet holds." };
  const network = config.network() as `${string}:${string}`;
  const pay = wrapFetchWithPaymentFromConfig(fetch, {
    schemes: [{ network, client: new ExactStellarScheme(createEd25519Signer(kp.secret(), network)) }],
    spendControls: { maxAmountPerPayment: units(n) }, // never more than was typed; the library's own limit is $1
  });
  try {
    const r = await pay(`${config.coordinator()}/v1/credits/topup`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-jett-internal": config.internalToken(), "x-jett-user": user.id },
      body: JSON.stringify({ amount: n.toString() }),
    });
    const body = await r.json();
    if (!r.ok) return { ok: false, error: body.error ?? `HTTP ${r.status}` };
    revalidatePath("/dashboard");
    return { ok: true, value: body.x402_tx };
  } catch (e) {
    return fail(e);
  }
}

/** Sends USDC from the wallet Jett holds to any Stellar address. */
export async function sendFromWallet(value: string, to: string): Promise<Result> {
  const user = await requireUser();
  const n = amount(value);
  if (typeof n === "string") return { ok: false, error: n };
  const kp = await heldKey(user.id);
  if (!kp) return { ok: false, error: "send from your own wallet with Freighter" };
  const dest = to.trim();
  if (dest === kp.publicKey()) return { ok: false, error: "that is this wallet" };
  const problem = await payoutProblem(dest);
  if (problem) return { ok: false, error: problem };
  const have = await balances(kp.publicKey());
  if (!have || have.asset < n) return { ok: false, error: "that is more than the wallet holds" };
  try {
    const { tx, hash } = await payment(kp, dest, n);
    const outcome = await submit(tx);
    revalidatePath("/dashboard");
    if (outcome === "rejected") return { ok: false, error: "the network refused the payment" };
    return { ok: true, value: hash };
  } catch (e) {
    return fail(e);
  }
}

export async function deleteChat(id: string): Promise<Result> {
  const user = await requireUser();
  await removeChat(db, user.id, id);
  revalidatePath("/chats", "layout");
  redirect("/chats");
}
