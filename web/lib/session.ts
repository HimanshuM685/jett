import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { auth, isAuthConfigured } from "./auth";
import { db } from "./db";
import { ensureHeldWallet } from "./stellar";
import { COOKIE, sessionAddress } from "./wallet-session";

/** `wallet` is set for people who signed in with their own Stellar wallet. */
export type User = { id: string; name: string; email: string; wallet?: string };

const short = (a: string) => `${a.slice(0, 4)}…${a.slice(-4)}`;

/** The signed-in user, or null. */
export async function currentUser(): Promise<User | null> {
  const address = sessionAddress((await cookies()).get(COOKIE)?.value);
  if (address) return { id: `stellar:${address}`, name: short(address), email: "", wallet: address };
  if (!isAuthConfigured()) return null;
  try {
    const { data: session } = await auth().getSession();
    const u = session?.user;
    return u ? { id: u.id, name: u.name ?? "", email: u.email ?? "" } : null;
  } catch {
    return null;
  }
}

/**
 * The signed-in user with an account and a wallet, for pages and actions that need one.
 * A wallet sign-in brings its own address; anyone else gets a wallet Jett holds for them.
 * Strangers are sent to `signin`.
 */
export async function requireUser(signin = "/signin"): Promise<User> {
  const user = await currentUser();
  if (!user) redirect(signin);
  await db.query("INSERT INTO accounts (user_id, payout_address) VALUES ($1, $2) ON CONFLICT DO NOTHING", [
    user.id, user.wallet ?? null,
  ]);
  if (!user.wallet) await ensureHeldWallet(user.id).catch((e) => console.error(`wallet for ${user.id}: ${e.message}`));
  return user;
}
