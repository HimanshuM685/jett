import type { Metadata } from "next";
import Link from "next/link";
import { config, explorerTx, units } from "@/lib/config";
import { setting } from "@/lib/defaults.mjs";
import { db } from "@/lib/db";
import type { NodeStatus } from "@/lib/nodes";
import { requireUser } from "@/lib/session";
import { payoutAsset } from "@/lib/stellar";
import { createNodeToken, revokeNodeToken } from "../actions";
import { NodesTable, Stats } from "../nodes-table";
import { ActionButton, AddContributor } from "../ui";

export const dynamic = "force-dynamic";
export const metadata: Metadata = { title: "Add contributor" };

export default async function Contribute() {
  const user = await requireUser();
  const [acct, totals, nodes, payouts] = await Promise.all([
    db.query("SELECT payout_address FROM accounts WHERE user_id = $1", [user.id]),
    db.query("SELECT jobs, tokens, earned, paid, owed FROM contributor_totals WHERE user_id = $1", [user.id]),
    db.query<NodeStatus & { name: string; prefix: string }>(
      `SELECT t.id, t.name, t.prefix, s.online, s.models, s.country, s.connected_at, s.last_seen, s.up_secs, s.window_secs, s.jobs, s.earned
       FROM node_tokens t LEFT JOIN node_status s USING (id)
       WHERE t.user_id = $1 AND t.revoked_at IS NULL ORDER BY t.created_at DESC`,
      [user.id],
    ),
    db.query("SELECT amount, tx_hash, status, created_at FROM payouts WHERE user_id = $1 ORDER BY created_at DESC LIMIT 50", [user.id]),
  ]);
  const address: string | undefined = acct.rows[0]?.payout_address;
  const t = totals.rows[0] ?? { jobs: 0, tokens: 0, earned: 0, paid: 0, owed: 0 };
  const code = payoutAsset().getCode();
  // The node runs in a container, where localhost is the container itself.
  const ws = config.publicUrl().replace(/^http/, "ws").replace(/\/\/(localhost|127\.0\.0\.1)(?=[:/]|$)/, "//host.docker.internal") + "/node";
  const min = units(setting("JETT_PAYOUT_MIN") ?? "0");
  const auto = Boolean(process.env.JETT_TREASURY_SECRET);

  return (
    <div className="flex flex-col gap-12">
      <section className="flex max-w-2xl flex-col gap-3">
        <h1>Add contributor</h1>
        <p className="lead">
          Let your computer answer calls with a small open model. You earn most of what each caller pays,
          in {code}.
        </p>
      </section>

      <section className="panel flex flex-col gap-4">
        <p className="muted">
          You need <a className="link" href="https://docs.docker.com/get-started/get-docker/" target="_blank" rel="noreferrer">Docker</a>, git
          and 3 GB of free disk. <Link className="link" href="/docs/nodes">The guide</Link> has the details.
        </p>
        <AddContributor create={createNodeToken} coordinator={ws} online={nodes.rows.filter((n) => n.online).map((n) => n.prefix)} />
        <p className="small muted">
          The <Link className="link" href="/contributors">Contributors</Link> page shows your shortened wallet address, your country and
          your uptime to everyone. The name you choose stays private, and we don&apos;t store your IP address.
        </p>
      </section>

      {nodes.rows.length > 0 && (
        <section className="flex flex-col gap-4">
          <h2>Your computers</h2>
          <NodesTable
            nodes={nodes.rows}
            code={code}
            who="Name"
            name={(n) => n.name || <span className="muted">Unnamed</span>}
            action={(n) => <ActionButton run={revokeNodeToken.bind(null, n.id)} label="Remove" confirm="Remove this computer? It's disconnected within a minute and its token stops working. What it earned stays yours." />}
          />
        </section>
      )}

      <Stats
        items={[
          ["Calls answered", Number(t.jobs).toLocaleString("en")],
          ["Earned", units(t.earned), code],
          ["Waiting to be paid", units(t.owed), code],
        ]}
      />

      <p className="notice">
        {address ? (
          <>Earnings are paid to your wallet <code className="break-all">{address}</code>. </>
        ) : (
          <>Your wallet is still being set up. Earnings wait for it. </>
        )}
        {auto ? `We pay out every few minutes once you're owed ${min} ${code} or more.` : `Payouts are sent once you're owed ${min} ${code} or more.`}
      </p>

      <section className="flex flex-col gap-4">
        <h2>Payouts</h2>
        {payouts.rows.length === 0 ? (
          <p className="muted">No payouts yet. Paid {units(t.paid)} {code} so far.</p>
        ) : (
          <div className="table-wrap">
            <table>
              <thead><tr><th>When</th><th className="num">Amount</th><th>Status</th><th>Transaction</th></tr></thead>
              <tbody>
                {payouts.rows.map((p) => (
                  <tr key={p.tx_hash + p.created_at}>
                    <td>{new Date(p.created_at).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" })}</td>
                    <td className="num">{units(p.amount)}</td>
                    <td>{p.status === "sent" ? "Paid" : p.status === "pending" ? "Confirming" : "Failed, will retry"}</td>
                    <td><a className="tx" href={explorerTx(p.tx_hash)} target="_blank" rel="noreferrer">{p.tx_hash.slice(0, 6)}…{p.tx_hash.slice(-4)}</a></td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </div>
  );
}
