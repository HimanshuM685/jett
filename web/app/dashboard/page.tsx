import { config, explorerTx, units } from "@/lib/config";
import { db } from "@/lib/db";
import { requireUser } from "@/lib/session";
import { passphrase, payoutAsset } from "@/lib/stellar";
import { createApiKey, revokeApiKey } from "../actions";
import { ActionButton, NewSecret, TopUp } from "../ui";

export const dynamic = "force-dynamic";

export default async function Dashboard() {
  const user = await requireUser();
  const [acct, keys, jobs, topups] = await Promise.all([
    db.query("SELECT balance FROM accounts WHERE user_id = $1", [user.id]),
    db.query(
      "SELECT id, prefix, name, created_at FROM api_keys WHERE user_id = $1 AND revoked_at IS NULL ORDER BY created_at DESC",
      [user.id],
    ),
    db.query(
      "SELECT model, tokens, charged, created_at FROM jobs WHERE user_id = $1 ORDER BY created_at DESC LIMIT 50",
      [user.id],
    ),
    db.query("SELECT tx_hash, amount, created_at FROM topups WHERE user_id = $1 ORDER BY created_at DESC LIMIT 20", [
      user.id,
    ]),
  ]);
  const code = payoutAsset().getCode();
  return (
    <>
      <section className="flex flex-col gap-3">
        <h1>Dashboard</h1>
        <p>
          Balance: <strong>{units(acct.rows[0]?.balance ?? 0)} {code}</strong>
        </p>
        <TopUp network={config.network()} passphrase={passphrase()} asset={code} />
        {topups.rows.length > 0 && (
          <table>
            <thead><tr><th>Top-up</th><th className="num">Amount</th><th>Transaction</th></tr></thead>
            <tbody>
              {topups.rows.map((t) => (
                <tr key={t.tx_hash}>
                  <td>{new Date(t.created_at).toLocaleString()}</td>
                  <td className="num">{units(t.amount)}</td>
                  <td><a className="tx" href={explorerTx(t.tx_hash)}>{t.tx_hash.slice(0, 12)}…</a></td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </section>

      <section className="flex flex-col gap-3">
        <h2>API keys</h2>
        <NewSecret create={createApiKey} what="API key" />
        <table>
          <thead><tr><th>Key</th><th>Name</th><th>Created</th><th /></tr></thead>
          <tbody>
            {keys.rows.map((k) => (
              <tr key={k.id}>
                <td className="font-mono">{k.prefix}…</td>
                <td>{k.name}</td>
                <td>{new Date(k.created_at).toLocaleDateString()}</td>
                <td><ActionButton run={revokeApiKey.bind(null, k.id)} label="Revoke" confirm="Revoke this key? Calls using it will stop working." /></td>
              </tr>
            ))}
          </tbody>
        </table>
      </section>

      <section>
        <h2>Usage</h2>
        {jobs.rows.length === 0 ? (
          <p className="text-sm opacity-70">No calls yet.</p>
        ) : (
          <table>
            <thead><tr><th>When</th><th>Model</th><th className="num">Tokens</th><th className="num">Charged</th></tr></thead>
            <tbody>
              {jobs.rows.map((j, i) => (
                <tr key={i}>
                  <td>{new Date(j.created_at).toLocaleString()}</td>
                  <td className="font-mono">{j.model}</td>
                  <td className="num">{j.tokens}</td>
                  <td className="num">{units(j.charged)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </section>
    </>
  );
}
