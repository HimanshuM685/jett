import type { Metadata } from "next";
import Link from "next/link";
import { config, explorerTx, units } from "@/lib/config";
import { setting } from "@/lib/defaults.mjs";
import { db } from "@/lib/db";
import { requireUser } from "@/lib/session";
import { payoutAsset } from "@/lib/stellar";
import { createNodeToken, revokeNodeToken } from "../actions";
import { ActionButton, Code, NewSecret } from "../ui";

export const dynamic = "force-dynamic";
export const metadata: Metadata = { title: "Run a node" };

export default async function Contribute() {
  const user = await requireUser();
  const [acct, totals, tokens, payouts] = await Promise.all([
    db.query("SELECT payout_address FROM accounts WHERE user_id = $1", [user.id]),
    db.query("SELECT jobs, tokens, earned, paid, owed FROM contributor_totals WHERE user_id = $1", [user.id]),
    db.query("SELECT id, prefix, name, created_at FROM node_tokens WHERE user_id = $1 AND revoked_at IS NULL ORDER BY created_at DESC", [user.id]),
    db.query("SELECT amount, tx_hash, status, created_at FROM payouts WHERE user_id = $1 ORDER BY created_at DESC LIMIT 50", [user.id]),
  ]);
  const address: string | undefined = acct.rows[0]?.payout_address;
  const t = totals.rows[0] ?? { jobs: 0, tokens: 0, earned: 0, paid: 0, owed: 0 };
  const code = payoutAsset().getCode();
  const ws = config.publicUrl().replace(/^http/, "ws") + "/node";
  const min = units(setting("JETT_PAYOUT_MIN") ?? "0");
  const auto = Boolean(process.env.JETT_TREASURY_SECRET);

  return (
    <div className="flex flex-col gap-12">
      <section className="flex max-w-2xl flex-col gap-3">
        <h1>Run a node</h1>
        <p className="lead">
          Your computer answers requests with a small open model. Every call it answers earns you most of
          what the caller paid, in {code}.
        </p>
      </section>

      <section className="grid gap-5 sm:grid-cols-3">
        <div className="panel"><p className="small muted">Calls answered</p><p className="text-3xl font-semibold tabular-nums">{Number(t.jobs).toLocaleString()}</p></div>
        <div className="panel"><p className="small muted">Earned</p><p className="text-3xl font-semibold tabular-nums">{units(t.earned)} <span className="text-base text-muted">{code}</span></p></div>
        <div className="panel"><p className="small muted">Waiting to be paid</p><p className="text-3xl font-semibold tabular-nums">{units(t.owed)} <span className="text-base text-muted">{code}</span></p></div>
      </section>

      <p className="notice">
        {address ? (
          <>Earnings are paid to your wallet <code className="break-all">{address}</code>. </>
        ) : (
          <>Your wallet is still being set up. Earnings wait for it. </>
        )}
        {auto ? `We pay out every few minutes once you're owed ${min} ${code} or more.` : `Payouts are sent once you're owed ${min} ${code} or more.`}
      </p>

      <ol className="flex flex-col gap-10">
        <li className="flex flex-col gap-3">
          <h2><span className="text-accent tabular-nums">1.</span> Create a node token</h2>
          <p className="muted">The token tells Jett which account earns from your node. Keep it secret, like a password.</p>
          <NewSecret create={createNodeToken} what="node token" />
          {tokens.rows.length > 0 && (
            <div className="table-wrap">
              <table>
                <thead><tr><th>Token</th><th>Name</th><th>Created</th><th /></tr></thead>
                <tbody>
                  {tokens.rows.map((k) => (
                    <tr key={k.id}>
                      <td className="mono">{k.prefix}…</td>
                      <td>{k.name || <span className="muted">Unnamed</span>}</td>
                      <td>{new Date(k.created_at).toLocaleDateString()}</td>
                      <td className="num"><ActionButton run={revokeNodeToken.bind(null, k.id)} label="Revoke" confirm="Revoke this token? Nodes using it disconnect the next time they reconnect." /></td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </li>
        <li className="flex flex-col gap-3">
          <h2><span className="text-accent tabular-nums">2.</span> Get the node</h2>
          <p className="muted">You need Rust and llama.cpp. <Link className="link" href="/docs/nodes/requirements">What you need</Link> has the details, and Docker works too.</p>
          <Code>{`cd ~ && git clone https://github.com/HimanshuM685/jett-node && cd jett-node
cp .env.example .env && chmod 600 .env`}</Code>
        </li>
        <li className="flex flex-col gap-3">
          <h2><span className="text-accent tabular-nums">3.</span> Add your token and start it</h2>
          <p className="muted">Put these two lines in <code>.env</code>, with the token from step 1:</p>
          <Code>{`JETT_COORDINATOR=${ws}
JETT_NODE_TOKEN=<your node token>`}</Code>
          <p className="muted">Then start it. The first run downloads about 3 GB of models.</p>
          <Code>./scripts/run.sh</Code>
          <p className="small muted">It shows up in <Link className="link" href="/models">Models</Link> under nodes online within a minute. Stuck? See <Link className="link" href="/docs/nodes/troubleshooting">Troubleshooting</Link>.</p>
        </li>
      </ol>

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
