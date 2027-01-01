import {
  Asset, Horizon, Keypair, Networks, NotFoundError, Operation, StrKey, Transaction, TransactionBuilder,
} from "@stellar/stellar-sdk";
import { config, toUnits } from "./config.ts";
import { db } from "./db.ts";
import { decrypt, encrypt } from "./secrets.ts";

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

/** The network failed or didn't answer in time. That says nothing about the account asked for. */
export class Unreachable extends Error {
  constructor() {
    super("Stellar's network didn't answer. Try again in a minute.");
  }
}

const notFound = (e: unknown) =>
  (e as { response?: { status?: number } })?.response?.status === 404 || e instanceof NotFoundError;

/** An account as the network has it, or null if it isn't there. Asks twice before giving up. */
async function load(address: string) {
  for (let again = true; ; again = false) {
    let timer: NodeJS.Timeout | undefined;
    try {
      const late = new Promise<never>((_, no) => {
        timer = setTimeout(() => no(new Error("no answer in 8 seconds")), 8000);
      });
      return await Promise.race([horizon().loadAccount(address), late]);
    } catch (e) {
      if (notFound(e)) return null;
      if (again) continue;
      console.error(`horizon: ${(e as Error).message}`);
      throw new Unreachable();
    } finally {
      clearTimeout(timer);
    }
  }
}

/** Why `address` cannot receive payouts, or null if it can. Throws Unreachable. */
export async function payoutProblem(address: string): Promise<string | null> {
  if (!StrKey.isValidEd25519PublicKey(address)) return "not a Stellar G... address";
  const asset = payoutAsset();
  const acct = await load(address);
  if (!acct) return "the account does not exist on the network yet";
  const ok = acct.balances.some(
    (b) => "asset_code" in b && b.asset_code === asset.getCode() && b.asset_issuer === asset.getIssuer(),
  );
  if (!ok) return `the account has no ${asset.getCode()} trustline yet`;
  // exchanges set this; payouts carry no memo, so the money could not be credited to you
  if (acct.data_attr["config.memo_required"] === "MQ==") return "the account only accepts payments with a memo";
  return null;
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

/**
 * What an account holds, in base units (7 decimals); null if it is not on the network yet.
 * `trusts`: it is set up to hold the asset. Throws Unreachable.
 */
export async function balances(address: string): Promise<{ xlm: bigint; asset: bigint; trusts: boolean } | null> {
  const acct = await load(address);
  if (!acct) return null;
  const asset = payoutAsset();
  const xlm = acct.balances.find((b) => b.asset_type === "native");
  const line = acct.balances.find(
    (b) => "asset_code" in b && b.asset_code === asset.getCode() && b.asset_issuer === asset.getIssuer(),
  );
  return { xlm: toUnits(xlm?.balance ?? "0"), asset: toUnits(line?.balance ?? "0"), trusts: !!line };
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
    if (notFound(e)) return null;
    throw e;
  }
}
