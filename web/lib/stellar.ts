import { Asset, Horizon, Keypair, Networks, Operation, StrKey, TransactionBuilder } from "@stellar/stellar-sdk";
import { config } from "./config";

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
  return new Horizon.Server(config.horizon());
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
