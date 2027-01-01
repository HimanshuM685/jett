"use client";
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import * as freighter from "@stellar/freighter-api";
import { ExactStellarScheme } from "@x402/stellar/exact/client";
import { toUnits, units } from "@/lib/config";
import { connect, connected, installed } from "@/lib/freighter";
import { broke, MIN_TOPUP, payTopUp, type TopUp as Outcome } from "@/lib/topup";
import type { Account, Holds } from "@/lib/wallet";
import { topUpFromWallet } from "./actions";
import { CopyButton } from "./ui";

export const shortAddress = (a: string) => `${a.slice(0, 4)}…${a.slice(-4)}`;

async function read(query = ""): Promise<{ account?: Account; wallet: Holds | null } | null> {
  const r = await fetch(`/api/wallet/balance${query}`).catch(() => null);
  return r?.ok ? r.json().catch(() => null) : null;
}

/** Runs `look` now and whenever the person comes back to this tab: from Freighter, a faucet or an exchange. */
function useLook(look: () => void) {
  useEffect(() => {
    const t = setTimeout(look);
    window.addEventListener("focus", look);
    return () => {
      clearTimeout(t);
      window.removeEventListener("focus", look);
    };
  }, [look]);
}

/** The account and what its wallet holds. `wallet` is undefined until the first answer, null if there is none yet. */
export function useAccount(start: Account | null = null) {
  const [account, setAccount] = useState(start);
  const [wallet, setWallet] = useState<Holds | null>();
  const reload = useCallback(async () => {
    const now = await read();
    if (now?.account) setAccount(now.account);
    setWallet(now ? now.wallet : { state: "unreachable" });
  }, []);
  useLook(reload);
  return { account, wallet, reload };
}

/** How to get USDC into a wallet that has none. */
export function GetUsdc({ account, address }: { account: Account; address: string }) {
  return (
    <div className="notice flex flex-col items-start gap-2">
      <p>
        This wallet has no {account.code} yet.{" "}
        {account.network === "stellar:testnet" ? (
          <>
            Copy its address, then get free test {account.code} from{" "}
            <a className="link" href="https://faucet.circle.com" target="_blank" rel="noreferrer">Circle&apos;s faucet</a>. Choose Stellar
            Testnet there.
          </>
        ) : (
          <>Send some to its address first.</>
        )}
      </p>
      <CopyButton text={address} label={`Copy ${shortAddress(address)}`} />
    </div>
  );
}

type Freighter =
  | { at: "looking" | "absent" | "off" }
  | { at: "wrong"; why: string } // on another network
  | { at: "on"; address: string; holds: Holds | null };

const STEPS = {
  checking: "Checking your wallet…",
  approve: "Approve the payment in Freighter. If no window opened, click the Freighter icon in your browser.",
  sending: "Sending the payment. This takes about 10 to 15 seconds.",
};

/** Buys credit, from the wallet Jett holds or from Freighter. */
export function TopUp({ account, wallet, reload, paid, onBusy }: {
  account: Account;
  /** What the account's own wallet holds. */
  wallet: Holds | null | undefined;
  reload: () => Promise<void>;
  paid?: () => void;
  onBusy?: (busy: boolean) => void;
}) {
  const router = useRouter();
  const { code, held, passphrase, network } = account;
  const [own, setOwn] = useState(!held); // pays from Freighter
  const [from, setFrom] = useState<Freighter>({ at: "looking" });
  const [amount, setAmount] = useState("1");
  const [step, setStep] = useState<keyof typeof STEPS | null>(null);
  const [result, setResult] = useState<Outcome | null>(null);

  const show = useCallback(async (address: string): Promise<Holds> => {
    setFrom((f) => (f.at === "on" && f.address === address ? f : { at: "on", address, holds: null }));
    const holds = (await read(`?address=${address}`))?.wallet ?? { state: "unreachable" as const };
    setFrom({ at: "on", address, holds });
    return holds;
  }, []);
  const look = useCallback(async () => {
    if (!own) return;
    try {
      if (!(await installed())) return setFrom({ at: "absent" });
      const address = await connected(passphrase);
      if (address) await show(address);
      else setFrom({ at: "off" });
    } catch (e) {
      setFrom({ at: "wrong", why: (e as Error).message });
    }
  }, [own, passphrase, show]);
  useLook(look);

  const fail = (error: string) => setResult({ ok: false, error });

  /** Connects Freighter. Says why if it can't. */
  async function open(): Promise<string | null> {
    try {
      if (!(await installed())) {
        setFrom({ at: "absent" });
        return null;
      }
      return await connect(passphrase);
    } catch (e) {
      const why = (e as Error).message;
      fail(why.startsWith("Switch") ? why : "Freighter didn't connect. Open it, unlock it and try again.");
      return null;
    }
  }

  /** Why a wallet can't pay `n`, or null. If the network is silent, the payment itself will tell. */
  function short(holds: Holds | null | undefined, n: bigint): string | null {
    if (holds?.state === "missing") return "This wallet isn't on the Stellar network yet. It needs some XLM first.";
    if (holds?.state !== "ok") return null;
    if (!holds.trusts) return `This wallet isn't set up to hold ${code} yet. Add ${code} to it in Freighter first.`;
    return BigInt(holds.usdc) < n ? `That's more than this wallet holds (${units(holds.usdc)} ${code}).` : null;
  }

  async function payFromFreighter(n: bigint): Promise<Outcome | null> {
    const address = await open();
    if (!address) return null;
    const problem = short(await show(address), n);
    if (problem) return { ok: false, error: problem };
    const client = new ExactStellarScheme({
      address,
      signAuthEntry: async (xdr: string, opts?: { networkPassphrase?: string }) => {
        setStep("approve");
        const r = await freighter.signAuthEntry(xdr, { networkPassphrase: opts?.networkPassphrase ?? passphrase, address });
        if (r.error || !r.signedAuthEntry) throw new Error(r.error?.message ?? "declined");
        return { signedAuthEntry: r.signedAuthEntry, signerAddress: r.signerAddress };
      },
    });
    return payTopUp({ url: "/api/topup", amount: n, network, client, sending: () => setStep("sending") });
  }

  async function pay() {
    let n: bigint;
    try {
      n = toUnits(amount);
    } catch {
      return fail("Enter an amount like 1.5.");
    }
    if (n < MIN_TOPUP) return fail(`The smallest top-up is ${units(MIN_TOPUP)} ${code}.`);
    setResult(null);
    setStep("checking");
    onBusy?.(true);
    let r: Outcome | null;
    if (own) r = await payFromFreighter(n).catch((e) => broke(e, false));
    else {
      const problem = short(wallet, n);
      if (!problem) setStep("sending");
      // no answer from our own server: it may have paid
      r = problem ? { ok: false, error: problem } : await topUpFromWallet(amount).catch((e) => broke(e, true));
    }
    setStep(null);
    onBusy?.(false);
    if (r) setResult(r);
    if (!r?.ok) return;
    void reload();
    if (own && from.at === "on") void show(from.address);
    router.refresh();
    paid?.();
  }

  const payer = own ? (from.at === "on" ? { address: from.address, holds: from.holds } : null) : { address: account.address ?? "", holds: wallet };
  const unsure = result && !result.ok && result.unsure;

  return (
    <div className="flex flex-col gap-4">
      {held && (
        <div role="group" aria-label="Pay from" className="flex flex-wrap gap-2">
          {[["Jett wallet", false], ["Freighter", true]].map(([label, mine]) => (
            <button key={String(label)} type="button" className="pick" aria-pressed={own === mine} disabled={step !== null} onClick={() => { setOwn(Boolean(mine)); setResult(null); }}>
              {label}
            </button>
          ))}
        </div>
      )}

      {payer?.address && (
        <p className="small flex flex-wrap justify-between gap-x-4">
          <span className="muted">Paying from <code title={payer.address}>{shortAddress(payer.address)}</code></span>
          <span className="tabular-nums">
            {!payer.holds ? "Loading…" : payer.holds.state === "ok" ? `${units(payer.holds.usdc)} ${code}` : payer.holds.state === "missing" ? "Not on the network yet" : "Balance not available"}
          </span>
        </p>
      )}
      {payer?.holds?.state === "ok" && payer.holds.trusts && payer.holds.usdc === "0" && <GetUsdc account={account} address={payer.address} />}

      {own && from.at === "absent" ? (
        <p className="notice">
          We can&apos;t find Freighter in this browser.{" "}
          <a className="link" href="https://www.freighter.app" target="_blank" rel="noreferrer">Get Freighter</a>, then come back here.
        </p>
      ) : own && from.at !== "on" ? (
        <div className="flex flex-col items-start gap-2">
          {from.at === "wrong" && <p className="small">{from.why}</p>}
          <button
            type="button"
            className="btn"
            disabled={from.at === "looking"}
            onClick={async () => {
              setResult(null);
              const address = await open();
              if (address) await show(address);
            }}
          >
            {from.at === "looking" ? "Looking for Freighter…" : "Connect Freighter"}
          </button>
        </div>
      ) : !unsure && (
        <form
          className="flex flex-col gap-3"
          onSubmit={(e) => {
            e.preventDefault();
            if (!step) void pay();
          }}
        >
          <div className="flex flex-wrap items-center gap-2">
            {["1", "5", "10"].map((n) => (
              <button key={n} type="button" className="pick" aria-pressed={amount === n} disabled={step !== null} onClick={() => setAmount(n)}>{n}</button>
            ))}
            <input className="field w-20" inputMode="decimal" value={amount} disabled={step !== null} onChange={(e) => setAmount(e.target.value)} aria-label={`Amount in ${code}`} />
            <span className="small muted">{code}</span>
          </div>
          <button className="btn self-start" disabled={step !== null}>{step ? "Adding credit…" : "Add credit"}</button>
        </form>
      )}

      <div aria-live="polite" className="flex flex-col gap-2 empty:hidden">
        {step && <p className="small">{STEPS[step]}</p>}
        {result?.ok && (
          <p className="small">
            Credit added. You have {units(result.credit)} {code}.{" "}
            <a className="tx" href={`${account.explorer}${result.tx}`} target="_blank" rel="noreferrer">See the transaction</a>
          </p>
        )}
        {result && !result.ok && !result.unsure && <p className="error">{result.error}</p>}
        {result && !result.ok && result.unsure && (
          <div className="notice notice-warn flex flex-col items-start gap-2">
            <p>
              {result.error}{" "}
              {result.tx ? (
                <a className="link" href={`${account.explorer}${result.tx}`} target="_blank" rel="noreferrer">See the transaction</a>
              ) : (
                "Your credit and your wallet's balance show it within a minute."
              )}
            </p>
            <button
              type="button"
              className="btn-quiet"
              onClick={async () => {
                await reload();
                router.refresh();
                setResult(null);
              }}
            >
              I&apos;ve checked, continue
            </button>
          </div>
        )}
      </div>
    </div>
  );
}

/** The top-up box over a page. Mounting it opens it. */
export function TopUpDialog({ close, paid }: { close: () => void; paid: () => void }) {
  const box = useRef<HTMLDialogElement>(null);
  const [busy, setBusy] = useState(false);
  const { account, wallet, reload } = useAccount();
  useEffect(() => {
    if (!box.current?.open) box.current?.showModal();
  }, []);
  // In the body: it may be opened from inside a paragraph.
  return createPortal(
    <dialog ref={box} className="sheet" aria-labelledby="top-up-title" onCancel={(e) => busy && e.preventDefault()} onClose={close}>
      <div className="flex items-center justify-between gap-4">
        <h2 id="top-up-title">Add credit</h2>
        <button type="button" className="btn-quiet px-2.5 py-1 text-sm" disabled={busy} onClick={() => box.current?.close()}>Close</button>
      </div>
      {account ? (
        <>
          <p className="muted small">You have {units(account.credit)} {account.code} of credit. It pays for your chats and API calls.</p>
          <TopUp account={account} wallet={wallet} reload={reload} paid={paid} onBusy={setBusy} />
        </>
      ) : wallet === undefined ? (
        <p className="muted small">Loading your wallet…</p>
      ) : (
        <div className="flex flex-col items-start gap-2">
          <p className="error">Your account couldn&apos;t be loaded.</p>
          <button type="button" className="btn-quiet" onClick={reload}>Try again</button>
        </div>
      )}
    </dialog>,
    document.body,
  );
}
