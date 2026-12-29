import { config, explorerTx, units } from "@/lib/config";
import { db } from "@/lib/db";
import { requireUser } from "@/lib/session";
import { passphrase, payoutAsset } from "@/lib/stellar";
import { createNodeToken, createWallet, exportWallet, revokeNodeToken, setPayoutAddress } from "../actions";
import { ActionButton, NewSecret, PayoutForm } from "../ui";

export const dynamic = "force-dynamic";

export default async function Contribute() {
  const user = await requireUser();
  const [acct, totals, tokens, payouts] = await Promise.all([
    db.query("SELECT payout_address, wallet_secret_enc IS NOT NULL AS generated FROM accounts WHERE user_id = $1", [user.id]),
    db.query("SELECT jobs, tokens, earned, paid, owed FROM contributor_totals WHERE user_id = $1", [user.id]),
    db.query(
      "SELECT id, prefix, name, created_at FROM node_tokens WHERE user_id = $1 AND revoked_at IS NULL ORDER BY created_at DESC",
      [user.id],
    ),
    db.query("SELECT amount, tx_hash, status, created_at FROM payouts WHERE user_id = $1 ORDER BY created_at DESC LIMIT 50", [
      user.id,
    ]),
  ]);
  const { payout_address: address, generated } = acct.rows[0] ?? {};
  const t = totals.rows[0] ?? { jobs: 0, tokens: 0, earned: 0, paid: 0, owed: 0 };
  const code = payoutAsset().getCode();
  const ws = config.publicUrl().replace(/^http/, "ws") + "/node";
  return (
    <>
      <section className="flex flex-col gap-2">
        <h1>Run a node</h1>
        <p className="max-w-2xl opacity-80">
          Your computer answers requests with a small open model. Each answered call earns you a share
          of what the caller paid, sent to your Stellar address in {code}.
        </p>
      </section>

      <section className="flex flex-col gap-3">
        <h2>1. Payout address</h2>
        <p className="text-sm opacity-80">A Stellar account with a {code} trustline. Paste one, connect Freighter, or let Jett create one.</p>
        <PayoutForm current={address ?? ""} passphrase={passphrase()} save={setPayoutAddress} />
        {!address && config.network() === "stellar:testnet" && (
          <div><ActionButton run={createWallet} label="Create a testnet wallet for me" /></div>
        )}
        {generated && (
          <p className="text-sm">
            Jett holds this wallet&apos;s secret key for you.{" "}
            <ActionButton run={exportWallet} label="Show the secret key and stop holding it" confirm="The key is shown once and Jett forgets it. Store it somewhere safe. Continue?" />
          </p>
        )}
      </section>

      <section className="flex flex-col gap-3">
        <h2>2. Node token</h2>
        <NewSecret create={createNodeToken} what="node token" />
        <table>
          <thead><tr><th>Token</th><th>Name</th><th>Created</th><th /></tr></thead>
          <tbody>
            {tokens.rows.map((k) => (
              <tr key={k.id}>
                <td className="font-mono">{k.prefix}…</td>
                <td>{k.name}</td>
                <td>{new Date(k.created_at).toLocaleDateString()}</td>
                <td><ActionButton run={revokeNodeToken.bind(null, k.id)} label="Revoke" confirm="Revoke this token? Nodes using it disconnect at their next reconnect." /></td>
              </tr>
            ))}
          </tbody>
        </table>
      </section>

      <section className="flex flex-col gap-2">
        <h2>3. Start the node</h2>
        <p className="text-sm opacity-80">
          With Rust and llama.cpp installed. The{" "}
          <a href="https://github.com/HimanshuM685/jett-node#readme">jett-node README</a> also covers Docker.
        </p>
        <pre className="overflow-x-auto rounded-md bg-black/5 p-4 text-sm dark:bg-white/10">{`git clone https://github.com/HimanshuM685/jett-node && cd jett-node
./scripts/fetch-models.sh
./scripts/llama.sh &
JETT_COORDINATOR=${ws} \\
JETT_LOCAL=http://127.0.0.1:8080 \\
JETT_NODE_TOKEN=<your node token> \\
cargo run --release`}</pre>
      </section>

      <section className="flex flex-col gap-2">
        <h2>Earnings</h2>
        <p className="text-sm">
          {t.jobs} calls, {Number(t.tokens).toLocaleString()} tokens. Earned {units(t.earned)} {code}, paid{" "}
          {units(t.paid)}, waiting {units(t.owed)}.
        </p>
        {payouts.rows.length > 0 && (
          <table>
            <thead><tr><th>When</th><th className="num">Amount</th><th>Status</th><th>Transaction</th></tr></thead>
            <tbody>
              {payouts.rows.map((p) => (
                <tr key={p.tx_hash + p.created_at}>
                  <td>{new Date(p.created_at).toLocaleString()}</td>
                  <td className="num">{units(p.amount)}</td>
                  <td>{p.status}</td>
                  <td><a className="tx" href={explorerTx(p.tx_hash)}>{p.tx_hash.slice(0, 12)}…</a></td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </section>
    </>
  );
}
