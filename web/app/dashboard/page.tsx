import type { Metadata } from "next";
import Link from "next/link";
import { config, explorerTx, units } from "@/lib/config";
import { db } from "@/lib/db";
import { requireUser } from "@/lib/session";
import { balances, passphrase, payoutAsset } from "@/lib/stellar";
import { AccountTabs } from "../account-tabs";
import { createApiKey, retryWallet, revokeApiKey, sendFromWallet, topUpFromWallet, withdrawCredit } from "../actions";
import { ActionButton, AmountForm, CopyButton, FreighterTopUp, NewSecret } from "../ui";

export const dynamic = "force-dynamic";
export const metadata: Metadata = { title: "Dashboard" };

const when = (d: Date) => new Date(d).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
const short = (h: string) => `${h.slice(0, 6)}…${h.slice(-4)}`;

export default async function Dashboard() {
  const user = await requireUser();
  const [acct, keys, jobs, moves] = await Promise.all([
    db.query("SELECT payout_address, wallet_secret_enc IS NOT NULL AS held, balance FROM accounts WHERE user_id = $1", [user.id]),
    db.query("SELECT id, prefix, name, created_at FROM api_keys WHERE user_id = $1 AND revoked_at IS NULL ORDER BY created_at DESC", [user.id]),
    db.query("SELECT model, tokens, charged, created_at FROM jobs WHERE user_id = $1 ORDER BY created_at DESC LIMIT 50", [user.id]),
    db.query(
      `SELECT 'Top-up' AS kind, amount, tx_hash, 'sent' AS status, created_at FROM topups WHERE user_id = $1
       UNION ALL SELECT 'Withdrawal', amount, tx_hash, status, created_at FROM withdrawals WHERE user_id = $1
       ORDER BY created_at DESC LIMIT 20`,
      [user.id],
    ),
  ]);
  const { payout_address: address, held, balance = 0 } = acct.rows[0] ?? {};
  const wallet = address ? await balances(address) : null;
  const code = payoutAsset().getCode();
  const explorer = explorerTx("");
  const freighter = <FreighterTopUp network={config.network()} passphrase={passphrase()} explorer={explorer} />;
  const withdrawals = Boolean(process.env.JETT_TREASURY_SECRET);

  return (
    <div className="flex flex-col gap-12">
      <section className="flex flex-col gap-4">
        <AccountTabs here="/dashboard" />
        <h1>{user.name ? `Hi, ${user.name.split(" ")[0]}` : "Your account"}</h1>
        <p className="muted">Credit pays for your chats and API calls. Add some from your wallet, and take back what you don&apos;t spend.</p>
      </section>

      <section className="grid gap-5 lg:grid-cols-[1.1fr_1fr]">
        <div className="panel flex flex-col gap-5">
          <div className="flex items-baseline justify-between gap-4">
            <h2>Credit</h2>
            <span className="small muted">Pays for chats and API calls</span>
          </div>
          <p className="text-[2.6rem] leading-none font-semibold tracking-tight tabular-nums">
            {units(balance)} <span className="text-xl font-medium text-muted">{code}</span>
          </p>
          <div className="flex flex-col gap-2">
            <h3>Add credit</h3>
            {held ? (
              <>
                <p className="small muted">
                  In your wallet: <span className="text-ink tabular-nums">{wallet ? units(wallet.asset) : "0"} {code}</span>.
                  {!(wallet && wallet.asset > BigInt(0)) && ` Send ${code} to its address first, or pay with Freighter.`}
                </p>
                <AmountForm run={topUpFromWallet} label="Add credit" busyLabel="Paying…" done="Credit added." explorer={explorer} max={wallet ? units(wallet.asset) : undefined} />
                <details className="more">
                  <summary>Pay with Freighter instead</summary>
                  {freighter}
                  <p className="small muted">Pays this one amount from your own wallet. Jett doesn&apos;t keep it linked.</p>
                </details>
              </>
            ) : (
              freighter
            )}
            <p className="small muted">The smallest top-up is 0.01 {code}.</p>
          </div>
          <div className="flex flex-col gap-2 border-t border-line pt-5">
            <h3>Withdraw credit</h3>
            {withdrawals ? (
              <>
                <AmountForm run={withdrawCredit} label="Withdraw" busyLabel="Sending…" done="Sent to your wallet." explorer={explorer} max={units(balance)} />
                <p className="small muted">Unspent credit goes back to your wallet. Credit held for a call that is still running stays put.</p>
              </>
            ) : (
              <p className="small muted">Withdrawals are off on this server.</p>
            )}
          </div>
        </div>

        <div className="panel flex flex-col gap-5">
          <div className="flex items-baseline justify-between gap-4">
            <h2>Wallet</h2>
            <span className="small muted">{held ? "Held by Jett for you" : "Your Freighter wallet"}</span>
          </div>
          {address ? (
            <>
              <div className="flex items-center gap-2">
                <code className="min-w-0 flex-1 truncate" title={address}>{address}</code>
                <CopyButton text={address} />
              </div>
              <dl className="grid grid-cols-2 gap-4">
                <div>
                  <dt className="small muted">{code}</dt>
                  <dd className="text-2xl font-semibold tabular-nums">{wallet ? units(wallet.asset) : "–"}</dd>
                </div>
                <div>
                  <dt className="small muted">XLM, for network fees</dt>
                  <dd className="text-2xl font-semibold tabular-nums">{wallet ? units(wallet.xlm) : "–"}</dd>
                </div>
              </dl>
              {!wallet && <p className="small muted">This wallet isn&apos;t on the network yet. It needs some XLM before it can hold {code}.</p>}
              {held && (
                <div className="flex flex-col gap-2 border-t border-line pt-5">
                  <h3>Send {code}</h3>
                  <AmountForm run={sendFromWallet} withAddress label="Send" busyLabel="Sending…" done="Sent." explorer={explorer} />
                  <p className="small muted">To any Stellar account that holds {code}. Check the address: payments can&apos;t be undone.</p>
                </div>
              )}
              <p className="small muted">
                Node earnings are paid here. <a className="link" href={`https://stellar.expert/explorer/${config.network() === "stellar:pubnet" ? "public" : "testnet"}/account/${address}`} target="_blank" rel="noreferrer">See it on Stellar Expert</a>
              </p>
            </>
          ) : (
            <div className="flex flex-col items-start gap-3">
              <p>We&apos;re still setting up your wallet. It usually takes a few seconds.</p>
              <ActionButton run={retryWallet} label="Try again" />
            </div>
          )}
        </div>
      </section>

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
