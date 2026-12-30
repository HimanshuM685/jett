import type { Metadata } from "next";
import Link from "next/link";
import { explorerTx, units } from "@/lib/config";
import { db } from "@/lib/db";
import type { NodeStatus } from "@/lib/nodes";
import { currentUser } from "@/lib/session";
import { payoutAsset } from "@/lib/stellar";
import { NodesTable, Stats } from "../nodes-table";
import { Reveal } from "../reveal";

export const dynamic = "force-dynamic";
export const metadata: Metadata = { title: "Contributors" };

// Public: no names or emails, only shortened wallet addresses, countries and on-chain transactions.
const short = (a: string | null) => (a ? `${a.slice(0, 5)}…${a.slice(-4)}` : "wallet not set up");
const when = (d: Date) => new Date(d).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });

type PublicNode = NodeStatus & { payout_address: string | null };
type PayoutRow = { address: string; amount: string; tx_hash: string; created_at: Date };
type TopupRow = { amount: string; tx_hash: string; created_at: Date };

export default async function Contributors() {
  const user = await currentUser();
  let dbOffline = false;
  let nodeRows: PublicNode[] = [];
  let onlineCount = 0;
  let jobCount = 0;
  let paidTotal: string | number = 0;
  let payoutRows: PayoutRow[] = [];
  let topupRows: TopupRow[] = [];

  if (!process.env.DATABASE_URL) {
    dbOffline = true;
  } else {
    try {
      const [nodes, totals, payouts, topups] = await Promise.all([
        db.query<PublicNode>(
          `SELECT id, payout_address, online, models, country, connected_at, last_seen, up_secs, window_secs, jobs, earned
           FROM node_status WHERE revoked_at IS NULL ORDER BY online DESC, earned DESC, last_seen DESC LIMIT 100`,
        ),
        db.query<{ online: string; jobs: string; paid: string }>(
          `SELECT (SELECT count(*) FROM node_status WHERE online AND revoked_at IS NULL) AS online,
                  (SELECT count(*) FROM jobs) AS jobs,
                  (SELECT COALESCE(sum(amount), 0) FROM payouts WHERE status = 'sent') AS paid`,
        ),
        db.query<PayoutRow>("SELECT address, amount, tx_hash, created_at FROM payouts WHERE status = 'sent' ORDER BY created_at DESC LIMIT 30"),
        db.query<TopupRow>("SELECT amount, tx_hash, created_at FROM topups ORDER BY created_at DESC LIMIT 30"),
      ]);
      nodeRows = nodes.rows;
      onlineCount = Number(totals.rows[0].online);
      jobCount = Number(totals.rows[0].jobs);
      paidTotal = totals.rows[0].paid;
      payoutRows = payouts.rows;
      topupRows = topups.rows;
    } catch {
      dbOffline = true;
    }
  }

  const code = payoutAsset().getCode();
  const tx = (h: string) => <a className="tx" href={explorerTx(h)} target="_blank" rel="noreferrer">{h.slice(0, 6)}…{h.slice(-4)}</a>;
  return (
    <div className="flex flex-col gap-12">
      <section className="flex flex-wrap items-end justify-between gap-x-10 gap-y-5">
        <div className="flex max-w-2xl flex-col gap-3">
          <h1>Contributors</h1>
          <p className="lead">The computers that answer Jett&apos;s calls. Each one belongs to somebody who gets paid for it.</p>
        </div>
        <Link className="btn" href={user ? "/contribute" : "/signin?to=contribute"}>Add contributor</Link>
      </section>

      {dbOffline && (
        <p className="notice notice-warn">
          Database isn&apos;t connected right now, so live node stats and transaction history aren&apos;t available. Set <code>DATABASE_URL</code> in <code>.env</code> and start the coordinator to apply migrations.
        </p>
      )}

      <Stats
        items={[
          ["Online now", onlineCount.toLocaleString("en")],
          ["Calls answered", jobCount.toLocaleString("en")],
          ["Paid out", units(paidTotal), code],
        ]}
      />

      <Reveal className="flex flex-col gap-4">
        {nodeRows.length === 0 ? (
          <p className="panel muted">
            {dbOffline ? "No contributor records loaded yet." : "Nobody is contributing yet. Add your computer and be the first."}
          </p>
        ) : (
          <NodesTable nodes={nodeRows} code={code} who="Wallet" name={(n) => <span className="mono">{short(n.payout_address)}</span>} />
        )}
        <p className="small muted">Uptime and downtime cover the last 30 days, or the time since a computer first connected.</p>
      </Reveal>

      <Reveal delay={80} className="grid gap-12 lg:grid-cols-2">
        <section className="flex flex-col gap-4">
          <h2>Payouts to contributors</h2>
          {payoutRows.length === 0 ? <p className="muted">None yet.</p> : (
            <div className="table-wrap">
              <table>
                <thead><tr><th>When</th><th>To</th><th className="num">{code}</th><th>Transaction</th></tr></thead>
                <tbody>
                  {payoutRows.map((p, i) => (
                    <tr key={i}><td>{when(p.created_at)}</td><td className="mono">{short(p.address)}</td><td className="num">{units(p.amount)}</td><td>{tx(p.tx_hash)}</td></tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>
        <section className="flex flex-col gap-4">
          <h2>Top-ups</h2>
          {topupRows.length === 0 ? <p className="muted">None yet.</p> : (
            <div className="table-wrap">
              <table>
                <thead><tr><th>When</th><th className="num">{code}</th><th>Transaction</th></tr></thead>
                <tbody>
                  {topupRows.map((t) => (
                    <tr key={t.tx_hash}><td>{when(t.created_at)}</td><td className="num">{units(t.amount)}</td><td>{tx(t.tx_hash)}</td></tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>
      </Reveal>
    </div>
  );
}
