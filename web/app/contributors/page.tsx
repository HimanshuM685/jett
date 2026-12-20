import { explorerTx, units } from "@/lib/config";
import { db } from "@/lib/db";
import { payoutAsset } from "@/lib/stellar";

export const dynamic = "force-dynamic";

// Public: no names or emails, only shortened payout addresses and on-chain transactions.
const short = (a: string | null) => (a ? `${a.slice(0, 5)}…${a.slice(-4)}` : "no address yet");

export default async function Contributors() {
  const [nodes, payouts, topups] = await Promise.all([
    db.query(
      "SELECT payout_address, jobs, tokens, earned, paid FROM contributor_totals WHERE jobs > 0 OR paid > 0 ORDER BY earned DESC LIMIT 100",
    ),
    db.query("SELECT address, amount, tx_hash, created_at FROM payouts WHERE status = 'sent' ORDER BY created_at DESC LIMIT 30"),
    db.query("SELECT amount, tx_hash, created_at FROM topups ORDER BY created_at DESC LIMIT 30"),
  ]);
  const code = payoutAsset().getCode();
  return (
    <>
      <section className="flex flex-col gap-2">
        <h1>Contributors</h1>
        <p className="max-w-2xl opacity-80">
          Nodes earn a share of every call they answer. Everything paid in and out is a Stellar
          transaction you can open.
        </p>
      </section>

      <section>
        <h2>Nodes</h2>
        {nodes.rows.length === 0 ? (
          <p className="text-sm opacity-70">No node has answered a call yet.</p>
        ) : (
          <table>
            <thead><tr><th>Payout address</th><th className="num">Calls</th><th className="num">Tokens</th><th className="num">Earned ({code})</th><th className="num">Paid ({code})</th></tr></thead>
            <tbody>
              {nodes.rows.map((n, i) => (
                <tr key={i}>
                  <td className="font-mono">{short(n.payout_address)}</td>
                  <td className="num">{n.jobs}</td>
                  <td className="num">{Number(n.tokens).toLocaleString()}</td>
                  <td className="num">{units(n.earned)}</td>
                  <td className="num">{units(n.paid)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </section>

      <section>
        <h2>Payouts</h2>
        {payouts.rows.length === 0 ? (
          <p className="text-sm opacity-70">None yet.</p>
        ) : (
          <table>
            <thead><tr><th>When</th><th>To</th><th className="num">{code}</th><th>Transaction</th></tr></thead>
            <tbody>
              {payouts.rows.map((p, i) => (
                <tr key={i}>
                  <td>{new Date(p.created_at).toLocaleString()}</td>
                  <td className="font-mono">{short(p.address)}</td>
                  <td className="num">{units(p.amount)}</td>
                  <td><a className="tx" href={explorerTx(p.tx_hash)}>{p.tx_hash.slice(0, 12)}…</a></td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </section>

      <section>
        <h2>Top-ups</h2>
        {topups.rows.length === 0 ? (
          <p className="text-sm opacity-70">None yet.</p>
        ) : (
          <table>
            <thead><tr><th>When</th><th className="num">{code}</th><th>Transaction</th></tr></thead>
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
    </>
  );
}
