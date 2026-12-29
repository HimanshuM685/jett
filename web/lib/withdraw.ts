// Credit back out to the account wallet, paid from the treasury.
// The credit leaves the balance before the payment is sent, in the same transaction that saves
// the payment's hash as pending. A payment that can never land puts the credit back.
import { Keypair } from "@stellar/stellar-sdk";
import { db } from "./db";
import { setting } from "./defaults.mjs";
import { landed, payment, payoutProblem, submit, TX_SECONDS } from "./stellar";

/** The treasury's key, or null when this server has none (withdrawals and payouts are off). */
export function treasury(): Keypair | null {
  const secret = process.env.JETT_TREASURY_SECRET;
  if (!secret) return null;
  const kp = Keypair.fromSecret(secret);
  if (kp.publicKey() !== setting("JETT_PAY_TO")) throw new Error("JETT_TREASURY_SECRET is not the key of JETT_PAY_TO");
  return kp;
}

/** Marks a pending withdrawal failed and returns its credit, once. */
async function refund(hash: string) {
  const c = await db.connect();
  try {
    await c.query("BEGIN");
    const { rows } = await c.query(
      "UPDATE withdrawals SET status = 'failed' WHERE tx_hash = $1 AND status = 'pending' RETURNING user_id, amount",
      [hash],
    );
    if (rows[0]) await c.query("UPDATE accounts SET balance = balance + $2 WHERE user_id = $1", [rows[0].user_id, rows[0].amount]);
    await c.query("COMMIT");
  } catch (e) {
    await c.query("ROLLBACK");
    throw e;
  } finally {
    c.release();
  }
}

const mark = (hash: string) =>
  db.query("UPDATE withdrawals SET status = 'sent' WHERE tx_hash = $1 AND status = 'pending'", [hash]);

/** Pays `units` of the user's credit to their wallet. Returns the transaction hash. */
export async function withdraw(userId: string, units: bigint): Promise<{ hash: string; status: "sent" | "pending" }> {
  const from = treasury();
  if (!from) throw new Error("withdrawals are off on this server");
  if (units <= BigInt(0)) throw new Error("enter an amount above zero");
  const { rows } = await db.query("SELECT payout_address, balance FROM accounts WHERE user_id = $1", [userId]);
  const address = rows[0]?.payout_address;
  if (!address) throw new Error("your wallet is not ready yet");
  if (BigInt(rows[0].balance) < units) throw new Error("that is more than your credit");
  const problem = await payoutProblem(address);
  if (problem) throw new Error(`your wallet cannot receive it: ${problem}`);

  const { tx, hash } = await payment(from, address, units);
  const c = await db.connect();
  try {
    await c.query("BEGIN");
    const taken = await c.query(
      "UPDATE accounts SET balance = balance - $2 WHERE user_id = $1 AND balance >= $2",
      [userId, units.toString()],
    );
    if (taken.rowCount !== 1) throw new Error("that is more than your credit");
    await c.query("INSERT INTO withdrawals (user_id, address, amount, tx_hash) VALUES ($1, $2, $3, $4)", [
      userId, address, units.toString(), hash,
    ]);
    await c.query("COMMIT");
  } catch (e) {
    await c.query("ROLLBACK");
    throw e;
  } finally {
    c.release();
  }

  const outcome = await submit(tx);
  if (outcome === "sent") {
    await mark(hash);
    return { hash, status: "sent" };
  }
  if (outcome === "rejected") {
    await refund(hash);
    throw new Error("the network refused the payment; your credit is back");
  }
  return { hash, status: "pending" }; // settled by settleWithdrawals()
}

/** Settles withdrawals whose outcome was unknown: sent if they landed, refunded once they no longer can. */
export async function settleWithdrawals(now = Date.now()) {
  const { rows } = await db.query("SELECT tx_hash, created_at FROM withdrawals WHERE status = 'pending'");
  for (const { tx_hash, created_at } of rows) {
    const ok = await landed(tx_hash);
    if (ok === true) await mark(tx_hash);
    else if (ok === false || now > new Date(created_at).getTime() + (TX_SECONDS + 60) * 1000) await refund(tx_hash);
  }
}
