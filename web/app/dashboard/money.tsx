"use client";
import { units } from "@/lib/config";
import type { Account } from "@/lib/wallet";
import { retryWallet, sendFromWallet, withdrawCredit, type Result } from "../actions";
import { GetUsdc, TopUp, useAccount } from "../topup";
import { ActionButton, AmountForm, CopyButton } from "../ui";

/** Credit and wallet, side by side. Credit is there at once; the wallet follows when Stellar answers. */
export function Money({ start, withdrawals }: { start: Account; withdrawals: boolean }) {
  const { account, wallet, reload } = useAccount(start);
  const { credit, address, held, code, explorer } = account ?? start;
  /** Runs a money action and shows the balances it leaves. */
  const then = <A extends unknown[]>(run: (...a: A) => Promise<Result>) => async (...a: A) => {
    const r = await run(...a);
    await reload();
    return r;
  };
  const amount = (pick: "usdc" | "xlm") => (wallet?.state === "ok" ? units(wallet[pick]) : "–");

  return (
    <section className="grid items-start gap-5 lg:grid-cols-[1.1fr_1fr]">
      <div className="panel flex flex-col gap-5">
        <div className="flex items-baseline justify-between gap-4">
          <h2>Credit</h2>
          <span className="small muted">Pays for chats and API calls</span>
        </div>
        <p className="text-[2.6rem] leading-none font-semibold tracking-tight tabular-nums">
          {units(credit)} <span className="text-xl font-medium text-muted">{code}</span>
        </p>
        <div className="flex flex-col gap-3 border-t border-line pt-5">
          <h3>Add credit</h3>
          <TopUp account={account ?? start} wallet={wallet} reload={reload} />
        </div>
      </div>

      <div className="panel flex flex-col gap-5">
        <div className="flex items-center justify-between gap-4">
          <h2>Wallet</h2>
          {address && <ActionButton run={then(async () => ({ ok: true }))} label="Refresh" />}
        </div>
        {address ? (
          <>
            <div className="flex flex-col gap-1">
              <p className="small muted">{held ? "Held by Jett for you" : "Your Freighter wallet"}</p>
              <div className="flex items-center gap-2">
                <code className="min-w-0 flex-1 truncate" title={address}>{address}</code>
                <CopyButton text={address} />
              </div>
            </div>
            {wallet?.state === "unreachable" ? (
              <div role="alert" className="notice notice-warn">
                We couldn&apos;t load your wallet, because Stellar&apos;s network didn&apos;t answer. Refresh to try again.
              </div>
            ) : (
              <dl className="grid grid-cols-2 gap-4" aria-busy={!wallet}>
                <div>
                  <dt className="small muted">{code}</dt>
                  <dd className={`text-2xl font-semibold tabular-nums ${wallet ? "" : "animate-pulse text-muted"}`}>{amount("usdc")}</dd>
                </div>
                <div>
                  <dt className="small muted">XLM, for network fees</dt>
                  <dd className={`text-2xl font-semibold tabular-nums ${wallet ? "" : "animate-pulse text-muted"}`}>{amount("xlm")}</dd>
                </div>
              </dl>
            )}
            {wallet?.state === "missing" && <p className="small muted">This wallet isn&apos;t on the network yet. It needs some XLM before it can hold {code}.</p>}
            {wallet?.state === "ok" && !wallet.trusts && <p className="small muted">This wallet isn&apos;t set up to hold {code} yet. Add {code} to it in Freighter, so it can pay and be paid.</p>}
            {!held && wallet?.state === "ok" && wallet.trusts && wallet.usdc === "0" && <GetUsdc account={account ?? start} address={address} />}
            <div className="flex flex-col gap-3 border-t border-line pt-5">
              <details className="more">
                <summary>Withdraw credit to this wallet</summary>
                {withdrawals ? (
                  <>
                    <AmountForm run={then(withdrawCredit)} label="Withdraw" busyLabel="Sending…" done="Sent to your wallet." explorer={explorer} max={units(credit)} />
                    <p className="small muted">Credit held for a call that is still running stays put.</p>
                  </>
                ) : (
                  <p className="small muted">Withdrawals are off on this server.</p>
                )}
              </details>
              {held && (
                <details className="more">
                  <summary>Send {code} to another wallet</summary>
                  <AmountForm run={then(sendFromWallet)} withAddress label="Send" busyLabel="Sending…" done="Sent." explorer={explorer} max={wallet?.state === "ok" ? units(wallet.usdc) : undefined} />
                  <p className="small muted">To any Stellar account that holds {code}. Check the address: payments can&apos;t be undone.</p>
                </details>
              )}
            </div>
            <p className="small muted">
              Node earnings are paid here. <a className="link" href={explorer.replace(/tx\/$/, `account/${address}`)} target="_blank" rel="noreferrer">See it on Stellar Expert</a>
            </p>
          </>
        ) : (
          <div className="flex flex-col items-start gap-3">
            <p>We&apos;re still setting up your wallet. It usually takes a few seconds.</p>
            <ActionButton run={then(retryWallet)} label="Try again" />
          </div>
        )}
      </div>
    </section>
  );
}
