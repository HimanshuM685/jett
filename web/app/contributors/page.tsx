import type { Metadata } from "next";
import { explorerTx, units } from "@/lib/config";
import { db } from "@/lib/db";
import { payoutAsset } from "@/lib/stellar";

export const dynamic = "force-dynamic";
export const metadata: Metadata = { title: "Contributors" };

// Public: no names or emails, only shortened wallet addresses and on-chain transactions.
const short = (a: string | null) => (a ? `${a.slice(0, 5)}…${a.slice(-4)}` : "wallet not set up");
const when = (d: Date) => new Date(d).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });

export default async function Contributors() {
  const [nodes, payouts, topups] = await Promise.all([
    db.query("SELECT payout_address, jobs, tokens, earned, paid FROM contributor_totals WHERE jobs > 0 OR paid > 0 ORDER BY earned DESC LIMIT 100"),
    db.query("SELECT address, amount, tx_hash, created_at FROM payouts WHERE status = 'sent' ORDER BY created_at DESC LIMIT 30"),
    db.query("SELECT amount, tx_hash, created_at FROM topups ORDER BY created_at DESC LIMIT 30"),
  ]);
  const code = payoutAsset().getCode();
  const tx = (h: string) => <a className="tx" href={explorerTx(h)} target="_blank" rel="noreferrer">{h.slice(0, 6)}…{h.slice(-4)}</a>;
  return (
    <div className="flex flex-col gap-12">
      <section className="flex max-w-2xl flex-col gap-3">
        <h1>Contributors</h1>
        <p className="lead">
          The people running nodes, what they earned, and every payment in and out. Each row links to the
          Stellar transaction, so you can check it yourself.
        </p>
      </section>

      <section className="flex flex-col gap-4">
        <h2>Nodes</h2>
        {nodes.rows.length === 0 ? (
          <p className="muted">No node has answered a call yet.</p>
        ) : (
          <div className="panel table-wrap">
            <table>
              <thead><tr><th>Wallet</th><th className="num">Calls</th><th className="num">Tokens</th><th className="num">Earned ({code})</th><th className="num">Paid ({code})</th></tr></thead>
              <tbody>
                {nodes.rows.map((n, i) => (
                  <tr key={i}>
                    <td className="mono">{short(n.payout_address)}</td>
                    <td className="num">{Number(n.jobs).toLocaleString()}</td>
                    <td className="num">{Number(n.tokens).toLocaleString()}</td>
                    <td className="num">{units(n.earned)}</td>
                    <td className="num">{units(n.paid)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      <div className="grid gap-12 lg:grid-cols-2">
        <section className="flex flex-col gap-4">
          <h2>Payouts to nodes</h2>
          {payouts.rows.length === 0 ? <p className="muted">None yet.</p> : (
            <div className="table-wrap">
              <table>
                <thead><tr><th>When</th><th>To</th><th className="num">{code}</th><th>Transaction</th></tr></thead>
                <tbody>
                  {payouts.rows.map((p, i) => (
                    <tr key={i}><td>{when(p.created_at)}</td><td className="mono">{short(p.address)}</td><td className="num">{units(p.amount)}</td><td>{tx(p.tx_hash)}</td></tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>
        <section className="flex flex-col gap-4">
          <h2>Top-ups</h2>
          {topups.rows.length === 0 ? <p className="muted">None yet.</p> : (
            <div className="table-wrap">
              <table>
                <thead><tr><th>When</th><th className="num">{code}</th><th>Transaction</th></tr></thead>
                <tbody>
                  {topups.rows.map((t) => (
                    <tr key={t.tx_hash}><td>{when(t.created_at)}</td><td className="num">{units(t.amount)}</td><td>{tx(t.tx_hash)}</td></tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>
      </div>
    </div>
  );
}
