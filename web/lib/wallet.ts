// What the wallet and top-up parts of the pages show.
import { config, explorerTx, units } from "./config";
import { db } from "./db";
import { balances, passphrase, payoutAsset } from "./stellar";

/** Jett's own record of an account. Needs no network, so a page can show it at once. */
export type Account = {
  /** Base units. */
  credit: string;
  /** null while the wallet Jett makes for a Google account isn't ready. */
  address: string | null;
  /** Jett holds the key, so it can pay without Freighter. */
  held: boolean;
  code: string;
  network: string;
  passphrase: string;
  /** Where a transaction can be looked up; its hash goes at the end. */
  explorer: string;
};

/** What a wallet holds, in base units, as Stellar says now. */
export type Holds =
  | { state: "ok"; usdc: string; xlm: string; trusts: boolean }
  | { state: "missing" } // not on the network yet
  | { state: "unreachable" }; // no answer: it may hold anything

export async function accountOf(userId: string): Promise<Account> {
  const { rows } = await db.query(
    "SELECT balance, payout_address, wallet_secret_enc IS NOT NULL AS held FROM accounts WHERE user_id = $1",
    [userId],
  );
  return {
    credit: rows[0]?.balance ?? "0",
    address: rows[0]?.payout_address ?? null,
    held: rows[0]?.held ?? false,
    code: payoutAsset().getCode(),
    network: config.network(),
    passphrase: passphrase(),
    explorer: explorerTx(""),
  };
}

export async function holds(address: string): Promise<Holds> {
  try {
    const b = await balances(address);
    return b ? { state: "ok", usdc: b.asset.toString(), xlm: b.xlm.toString(), trusts: b.trusts } : { state: "missing" };
  } catch {
    return { state: "unreachable" };
  }
}

/** Credit as text when there is too little left to count on, or null. */
export async function lowCredit(userId: string): Promise<string | null> {
  const { rows } = await db.query("SELECT balance FROM accounts WHERE user_id = $1", [userId]);
  const credit = BigInt(rows[0]?.balance ?? 0);
  return credit < BigInt(100_000) ? `${units(credit)} ${payoutAsset().getCode()}` : null; // 0.01: two paid web searches
}
