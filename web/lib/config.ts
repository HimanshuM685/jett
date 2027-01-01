// Settings the web app needs, from the environment (see ../.env.example) or the testnet defaults.
import { setting } from "./defaults.mjs";

function need(name: string): string {
  const v = setting(name);
  if (!v) throw new Error(`set ${name} (see .env.example and README.md)`);
  return v;
}

export const config = {
  /** Coordinator base URL as the web server reaches it. */
  coordinator: () => need("JETT_COORDINATOR_URL").replace(/\/$/, ""),
  /** Coordinator base URL as callers and nodes reach it. */
  publicUrl: () => need("JETT_PUBLIC_URL").replace(/\/$/, ""),
  internalToken: () => need("JETT_INTERNAL_TOKEN"),
  network: () => need("JETT_NETWORK"),
  /** Classic asset nodes are paid in, CODE:ISSUER; the same token as JETT_ASSET. */
  payoutAsset: () => need("JETT_PAYOUT_ASSET"),
  /** Whether questions can be looked up on the web (the coordinator does it). */
  search: () => !!process.env.TINYFISH_API_KEY,
  horizon: () => need("STELLAR_HORIZON_URL").replace(/\/$/, ""),
  /** 64 hex chars; encrypts the secret keys of wallets Jett generates. */
  walletKey: () => need("JETT_WALLET_KEY"),
};

/** Asset base units shown as a decimal (7 places, the Stellar classic precision). */
export function units(n: string | number | bigint): string {
  const v = BigInt(n);
  const unit = BigInt(10_000_000);
  const whole = v / unit;
  const frac = (v % unit).toString().padStart(7, "0").replace(/0+$/, "");
  return frac ? `${whole}.${frac}` : whole.toString();
}

/** "12.5" or "12.5000000" as base units. */
export function toUnits(s: string): bigint {
  const [whole, frac = ""] = s.trim().split(".");
  if (!/^\d+$/.test(whole) || !/^\d{0,7}$/.test(frac)) throw new Error("not an amount");
  return BigInt(whole) * BigInt(10_000_000) + BigInt(frac.padEnd(7, "0"));
}

export function explorerTx(hash: string): string {
  const net = process.env.JETT_NETWORK === "stellar:pubnet" ? "public" : "testnet";
  return `https://stellar.expert/explorer/${net}/tx/${hash}`;
}
