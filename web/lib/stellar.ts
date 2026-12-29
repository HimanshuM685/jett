import {
  Asset, Horizon, Keypair, Networks, NotFoundError, Operation, StrKey, Transaction, TransactionBuilder,
} from "@stellar/stellar-sdk";
import { config } from "./config";
import { db } from "./db";
import { decrypt, encrypt } from "./secrets";

export function passphrase(): string {
  const n = config.network();
  if (n === "stellar:testnet") return Networks.TESTNET;
  if (n === "stellar:pubnet") return Networks.PUBLIC;
  throw new Error(`unsupported JETT_NETWORK ${n}`);
}

export function payoutAsset(): Asset {
  const [code, issuer] = config.payoutAsset().split(":");
  return new Asset(code, issuer);
}

export function horizon() {
  const url = config.horizon();
  return new Horizon.Server(url, { allowHttp: url.startsWith("http://") });
}

/** Why `address` cannot receive payouts, or null if it can. */
export async function payoutProblem(address: string): Promise<string | null> {
  if (!StrKey.isValidEd25519PublicKey(address)) return "not a Stellar G... address";
  const asset = payoutAsset();
  try {
    const acct = await horizon().loadAccount(address);
    const ok = acct.balances.some(
      (b) => "asset_code" in b && b.asset_code === asset.getCode() && b.asset_issuer === asset.getIssuer(),
    );
    if (!ok) return `the account has no ${asset.getCode()} trustline yet`;
    // exchanges set this; payouts carry no memo, so the money could not be credited to you
    if (acct.data_attr["config.memo_required"] === "MQ==") return "the account only accepts payments with a memo";
    return null;
  } catch {
    return "the account does not exist on the network yet";
  }
}

/** Testnet only: a new funded account with the payout trustline. Returns its secret. */
export async function createTestnetWallet(): Promise<Keypair> {
  if (config.network() !== "stellar:testnet") throw new Error("wallets are only generated on testnet");
  const kp = Keypair.random();
  const fund = await fetch(`https://friendbot.stellar.org/?addr=${kp.publicKey()}`);
  if (!fund.ok) throw new Error(`friendbot: HTTP ${fund.status}`);
  const server = horizon();
  const acct = await server.loadAccount(kp.publicKey());
  const tx = new TransactionBuilder(acct, { fee: "1000", networkPassphrase: passphrase() })
    .addOperation(Operation.changeTrust({ asset: payoutAsset() }))
    .setTimeout(60)
    .build();
  tx.sign(kp);
  await server.submitTransaction(tx);
  return kp;
}

/** What an account holds, in base units (7 decimals); null if it is not on the network yet. */
export async function balances(address: string): Promise<{ xlm: bigint; asset: bigint } | null> {
  const acct = await horizon().loadAccount(address).catch(() => null);
  if (!acct) return null;
  const asset = payoutAsset();
  const list = acct.balances;
  const find = (match: (b: (typeof list)[number]) => boolean) => {
    const b = list.find(match);
    return b ? toUnits(b.balance) : BigInt(0);
  };
  return {
    xlm: find((b) => b.asset_type === "native"),
    asset: find((b) => "asset_code" in b && b.asset_code === asset.getCode() && b.asset_issuer === asset.getIssuer()),
  };
}

/** "12.5" or "12.5000000" as base units. */
export function toUnits(s: string): bigint {
  const [whole, frac = ""] = s.trim().split(".");
  if (!/^\d+$/.test(whole) || !/^\d{0,7}$/.test(frac)) throw new Error("not an amount");
  return BigInt(whole) * BigInt(10_000_000) + BigInt(frac.padEnd(7, "0"));
}

/** Base units as the 7-decimal string Stellar operations take. */
export function toAmount(n: bigint): string {
  const unit = BigInt(10_000_000);
  return `${n / unit}.${(n % unit).toString().padStart(7, "0")}`;
}

/**
 * Gives an account without a wallet one that Jett holds: on testnet funded by friendbot and
 * ready for USDC. Off testnet the key is made but the account has to be funded with XLM first.
 */
export async function ensureHeldWallet(userId: string): Promise<void> {
  const { rows } = await db.query("SELECT payout_address FROM accounts WHERE user_id = $1", [userId]);
  if (rows[0]?.payout_address) return;
  const kp = config.network() === "stellar:testnet" ? await createTestnetWallet() : Keypair.random();
  // two first visits at once each make a wallet; only one is kept
  await db.query(
    "UPDATE accounts SET payout_address = $2, wallet_secret_enc = $3 WHERE user_id = $1 AND payout_address IS NULL",
    [userId, kp.publicKey(), encrypt(kp.secret())],
  );
}

/** The key of the wallet Jett holds for this user, or null if they use their own. */
export async function heldKey(userId: string): Promise<Keypair | null> {
  const { rows } = await db.query("SELECT wallet_secret_enc FROM accounts WHERE user_id = $1", [userId]);
  return rows[0]?.wallet_secret_enc ? Keypair.fromSecret(decrypt(rows[0].wallet_secret_enc)) : null;
}

/** A signed payment of the payout asset, not yet sent. Valid for TX_SECONDS. */
export async function payment(from: Keypair, to: string, units: bigint) {
  const source = await horizon().loadAccount(from.publicKey());
  const tx = new TransactionBuilder(source, { fee: "1000", networkPassphrase: passphrase() })
    .addOperation(Operation.payment({ destination: to, asset: payoutAsset(), amount: toAmount(units) }))
    .setTimeout(TX_SECONDS)
    .build();
  tx.sign(from);
  return { tx, hash: Buffer.from(tx.hash()).toString("hex") };
}

export const TX_SECONDS = 300;

/** The network's verdict on a submit: sent, rejected (it can never land), or unknown. */
export async function submit(tx: Transaction): Promise<"sent" | "rejected" | "unknown"> {
  try {
    await horizon().submitTransaction(tx, { skipMemoRequiredCheck: true });
    return "sent";
  } catch (e) {
    return (e as { response?: { data?: { extras?: { result_codes?: unknown } } } })?.response?.data?.extras?.result_codes
      ? "rejected"
      : "unknown";
  }
}

/** Whether a sent transaction landed: true, false (failed on chain), or null (not found). */
export async function landed(hash: string): Promise<boolean | null> {
  try {
    const tx = await horizon().transactions().transaction(hash).call();
    return tx.successful;
  } catch (e) {
    if ((e as { response?: { status?: number } })?.response?.status === 404 || e instanceof NotFoundError) return null;
    throw e;
  }
}
