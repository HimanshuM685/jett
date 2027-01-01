import type { Metadata } from "next";
import Link from "next/link";
import { explorerTx, units } from "@/lib/config";
import { db } from "@/lib/db";
import { requireUser } from "@/lib/session";
import { accountOf } from "@/lib/wallet";
import { AccountTabs } from "../account-tabs";
import { createApiKey, revokeApiKey } from "../actions";
import { ActionButton, NewSecret } from "../ui";
import { Money } from "./money";

export const dynamic = "force-dynamic";
export const metadata: Metadata = { title: "Dashboard" };

const when = (d: Date) => new Date(d).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
const short = (h: string) => `${h.slice(0, 6)}…${h.slice(-4)}`;

export default async function Dashboard() {
  const user = await requireUser();
  const [account, keys, jobs, moves] = await Promise.all([
    accountOf(user.id),
    db.query("SELECT id, prefix, name, created_at FROM api_keys WHERE user_id = $1 AND revoked_at IS NULL ORDER BY created_at DESC", [user.id]),
    db.query("SELECT model, tokens, charged, created_at FROM jobs WHERE user_id = $1 ORDER BY created_at DESC LIMIT 50", [user.id]),
    db.query(
      `SELECT 'Top-up' AS kind, amount, tx_hash, 'sent' AS status, created_at FROM topups WHERE user_id = $1
       UNION ALL SELECT 'Withdrawal', amount, tx_hash, status, created_at FROM withdrawals WHERE user_id = $1
       ORDER BY created_at DESC LIMIT 20`,
      [user.id],
    ),
  ]);

  return (
    <div className="flex flex-col gap-12">
      <section className="flex flex-col gap-4">
        <AccountTabs here="/dashboard" />
        <h1>{user.name ? `Hi, ${user.name.split(" ")[0]}` : "Your account"}</h1>
        <p className="muted">Credit pays for your chats and API calls. Add some from your wallet, and take back what you don&apos;t spend.</p>
      </section>

      <Money start={account} withdrawals={Boolean(process.env.JETT_TREASURY_SECRET)} />

      <section className="flex flex-col gap-4">
        <div className="flex flex-col gap-1">
          <h2>API keys</h2>
          <p className="small muted">
            Send one as <code>Authorization: Bearer …</code>. Calls with a key are paid from your credit, for the tokens used.{" "}
            <Link className="link" href="/docs/api/keys">How keys work</Link>
          </p>
        </div>
        <NewSecret create={createApiKey} what="API key" />
        {keys.rows.length > 0 && (
          <div className="table-wrap">
            <table>
              <thead><tr><th>Key</th><th>Name</th><th>Created</th><th /></tr></thead>
              <tbody>
                {keys.rows.map((k) => (
                  <tr key={k.id}>
                    <td className="mono">{k.prefix}…</td>
                    <td>{k.name || <span className="muted">Unnamed</span>}</td>
                    <td>{new Date(k.created_at).toLocaleDateString()}</td>
                    <td className="num"><ActionButton run={revokeApiKey.bind(null, k.id)} label="Revoke" confirm="Revoke this key? Calls that use it will stop working." /></td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      <section className="flex flex-col gap-4">
        <h2>Usage</h2>
        {jobs.rows.length === 0 ? (
          <p className="muted">No calls yet. Create a key above, then try the example in <Link className="link" href="/docs/getting-started">Getting started</Link>.</p>
        ) : (
          <div className="table-wrap">
            <table>
              <thead><tr><th>When</th><th>Model</th><th className="num">Tokens</th><th className="num">Cost</th></tr></thead>
              <tbody>
                {jobs.rows.map((j, i) => (
                  <tr key={i}>
                    <td>{when(j.created_at)}</td>
                    <td className="mono">{j.model}</td>
                    <td className="num">{Number(j.tokens).toLocaleString()}</td>
                    <td className="num">{units(j.charged)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {moves.rows.length > 0 && (
        <section className="flex flex-col gap-4">
          <h2>Top-ups and withdrawals</h2>
          <div className="table-wrap">
            <table>
              <thead><tr><th>When</th><th>What</th><th className="num">Amount</th><th>Status</th><th>Transaction</th></tr></thead>
              <tbody>
                {moves.rows.map((m) => (
                  <tr key={m.tx_hash}>
                    <td>{when(m.created_at)}</td>
                    <td>{m.kind}</td>
                    <td className="num">{units(m.amount)}</td>
                    <td>{m.status === "sent" ? "Done" : m.status === "pending" ? "Confirming" : "Failed, credit returned"}</td>
                    <td><a className="tx" href={explorerTx(m.tx_hash)} target="_blank" rel="noreferrer">{short(m.tx_hash)}</a></td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      )}
    </div>
  );
}
