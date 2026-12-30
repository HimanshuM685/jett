import type { Metadata } from "next";
import Link from "next/link";
import { catalogModels } from "@/lib/catalog";
import { config, explorerTx, units } from "@/lib/config";
import { setting } from "@/lib/defaults.mjs";
import { db } from "@/lib/db";
import { duration, uptime, type ModelState, type NodeStatus } from "@/lib/nodes";
import { requireUser } from "@/lib/session";
import { payoutAsset } from "@/lib/stellar";
import { AccountTabs } from "../account-tabs";
import { createNodeToken, revokeNodeToken, setNodeModels } from "../actions";
import { Stats } from "../nodes-table";
import { ActionButton } from "../ui";
import { AddComputer, Live, ModelSwitches } from "./computers";

export const dynamic = "force-dynamic";
export const metadata: Metadata = { title: "Contributing" };

type Computer = NodeStatus & {
  name: string;
  prefix: string;
  /** The models its owner picked, and what the computer last said about them. */
  picked: string[];
  report: ModelState[] | null;
};

function facts(n: Computer, code: string): string {
  const secs = (d: Date | null) => (d ? (Date.now() - d.getTime()) / 1000 : 0);
  const calls = Number(n.jobs ?? 0);
  return [
    n.online ? `Running for ${duration(secs(n.connected_at))}` : `Stopped ${duration(secs(n.last_seen))} ago`,
    `${uptime(Number(n.up_secs ?? 0), Number(n.window_secs ?? 0))} uptime`,
    `${calls.toLocaleString("en")} call${calls === 1 ? "" : "s"}`,
    `${units(n.earned ?? 0)} ${code} earned`,
  ].join(", ");
}

export default async function Contribute() {
  const user = await requireUser();
  const [acct, totals, nodes, payouts, { list: offers }] = await Promise.all([
    db.query("SELECT payout_address FROM accounts WHERE user_id = $1", [user.id]),
    db.query("SELECT jobs, tokens, earned, paid, owed FROM contributor_totals WHERE user_id = $1", [user.id]),
    db.query<Computer>(
      `SELECT t.id, t.name, t.prefix, s.online, s.models, s.country, s.connected_at, s.last_seen, s.up_secs, s.window_secs, s.jobs, s.earned,
              t.models AS picked, last.report
       FROM node_tokens t LEFT JOIN node_status s USING (id)
       LEFT JOIN LATERAL (SELECT report FROM node_sessions WHERE node_id = t.id ORDER BY connected_at DESC LIMIT 1) last ON true
       WHERE t.user_id = $1 AND t.revoked_at IS NULL ORDER BY t.created_at DESC`,
      [user.id],
    ),
    db.query("SELECT amount, tx_hash, status, created_at FROM payouts WHERE user_id = $1 ORDER BY created_at DESC LIMIT 50", [user.id]),
    catalogModels(),
  ]);
  const address: string | undefined = acct.rows[0]?.payout_address;
  const t = totals.rows[0] ?? { jobs: 0, tokens: 0, earned: 0, paid: 0, owed: 0 };
  const code = payoutAsset().getCode();
  // The node runs in a container, where localhost is the container itself.
  const ws = config.publicUrl().replace(/^http/, "ws").replace(/\/\/(localhost|127\.0\.0\.1)(?=[:/]|$)/, "//host.docker.internal") + "/node";
  const min = units(setting("JETT_PAYOUT_MIN") ?? "0");
  const auto = Boolean(process.env.JETT_TREASURY_SECRET);

  // A computer that hasn't connected yet, or one that isn't done with what was picked.
  const settled = (n: Computer) => n.picked.every((id) => n.report?.some((r) => r.id === id && ["ready", "failed"].includes(r.state)));
  const busy = nodes.rows.some((n) => !n.connected_at || (n.online && n.report !== null && !settled(n)));

  const add = (
    <section id="add" className="flex flex-col gap-4">
      <h2>Add a computer</h2>
      <div className="panel flex flex-col gap-4">
        <p className="muted">
          It needs <a className="link" href="https://docs.docker.com/get-started/get-docker/" target="_blank" rel="noreferrer">Docker</a> and
          git. If llama.cpp is installed it&apos;s used, and if not, Docker brings it. <Link className="link" href="/docs/nodes">The guide</Link> has the details.
        </p>
        <AddComputer create={createNodeToken} coordinator={ws} offers={offers} online={nodes.rows.filter((n) => n.online).map((n) => n.prefix)} />
      </div>
    </section>
  );

  return (
    <div className="flex flex-col gap-12">
      <Live busy={busy} />
      <section className="flex flex-col gap-4">
        <AccountTabs here="/contribute" />
        <h1>Contributing</h1>
        <p className="lead">Your computers answer calls with the models you pick, and you earn most of what each caller pays, in {code}.</p>
      </section>

      <Stats
        items={[
          ["Earned", units(t.earned), code],
          ["Waiting to be paid", units(t.owed), code],
          ["Calls answered", Number(t.jobs).toLocaleString("en")],
        ]}
      />

      {nodes.rows.length > 0 && (
        <section className="flex flex-col gap-4">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <h2>Your computers</h2>
            <a className="btn-quiet" href="#add">Add a computer</a>
          </div>
          {nodes.rows.map((n) => (
            <article key={n.id} className="panel flex flex-col gap-3">
              <div className="flex flex-wrap items-start justify-between gap-x-6 gap-y-2">
                <div className="flex min-w-0 flex-col gap-1">
                  <h3 className="flex flex-wrap items-center gap-x-4 gap-y-1">
                    <span className="wrap-anywhere">{n.name || "Unnamed computer"}</span>
                    <span className={`small ${n.online ? "status on" : "status"}`}>{n.online ? "Online" : n.connected_at ? "Offline" : "Waiting for it to connect"}</span>
                  </h3>
                  {n.connected_at && <p className="small muted">{facts(n, code)}</p>}
                </div>
                <ActionButton run={revokeNodeToken.bind(null, n.id)} label="Remove" confirm="Remove this computer? It's disconnected within a minute and its token stops working. What it earned stays yours." />
              </div>
              <ModelSwitches offers={offers} picked={n.picked} report={n.report} online={n.online === true} save={setNodeModels.bind(null, n.id)} />
            </article>
          ))}
        </section>
      )}

      {add}

      <section className="flex flex-col gap-4">
        <h2>Payouts</h2>
        <p className="muted">
          {address ? (
            <>Earnings are paid to your wallet <code className="break-all">{address}</code>. </>
          ) : (
            <>Your wallet is still being set up. Earnings wait for it. </>
          )}
          {auto ? `We pay out every few minutes once you're owed ${min} ${code} or more.` : `Payouts are sent once you're owed ${min} ${code} or more.`}
        </p>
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

      <p className="small muted">
        The <Link className="link" href="/contributors">Contributors</Link> page shows your shortened wallet address, your country and
        your uptime to everyone. The names you choose stay private, and we don&apos;t store IP addresses.
      </p>
    </div>
  );
}
