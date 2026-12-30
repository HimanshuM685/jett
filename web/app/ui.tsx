"use client";
import { useEffect, useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import * as freighter from "@stellar/freighter-api";
import { wrapFetchWithPaymentFromConfig } from "@x402/fetch";
import { ExactStellarScheme } from "@x402/stellar/exact/client";
import { authClient } from "@/lib/auth-client";
import type { Result } from "./actions";

function Problem({ r }: { r: Result | null }) {
  if (!r || r.ok) return null;
  return <p role="alert" className="error">{r.error}</p>;
}

/** A Freighter address on the expected network. */
async function connectFreighter(passphrase: string): Promise<string> {
  if (!(await freighter.isConnected()).isConnected) throw new Error("Freighter isn't installed in this browser.");
  const access = await freighter.requestAccess();
  if (access.error || !access.address) throw new Error(access.error?.message ?? "Freighter didn't share an account.");
  const net = await freighter.getNetworkDetails();
  if (net.networkPassphrase !== passphrase) {
    throw new Error(`Switch Freighter to ${passphrase.includes("Test") ? "Testnet" : "Mainnet"}, then try again.`);
  }
  return access.address;
}

function base64(sig: string | Uint8Array): string {
  if (typeof sig === "string") return sig;
  let s = "";
  for (const b of sig) s += String.fromCharCode(b);
  return btoa(s);
}

const GoogleIcon = () => (
  <svg width="18" height="18" viewBox="0 0 48 48" aria-hidden="true" className="shrink-0">
    <path fill="#FFC107" d="M43.6 20.5H42V20H24v8h11.3C33.7 32.7 29.2 36 24 36c-6.6 0-12-5.4-12-12s5.4-12 12-12c3.1 0 5.8 1.2 7.9 3.1l5.7-5.7C34 6.1 29.3 4 24 4 12.9 4 4 12.9 4 24s8.9 20 20 20 20-8.9 20-20c0-1.3-.1-2.4-.4-3.5z" />
    <path fill="#FF3D00" d="m6.3 14.7 6.6 4.8C14.7 15.1 19 12 24 12c3.1 0 5.8 1.2 7.9 3.1l5.7-5.7C34 6.1 29.3 4 24 4 16.3 4 9.7 8.3 6.3 14.7z" />
    <path fill="#4CAF50" d="M24 44c5.2 0 9.9-2 13.4-5.2l-6.2-5.2C29.2 35.1 26.7 36 24 36c-5.2 0-9.6-3.3-11.3-8l-6.5 5C9.5 39.6 16.2 44 24 44z" />
    <path fill="#1976D2" d="M43.6 20.5H42V20H24v8h11.3c-.8 2.2-2.2 4.2-4.1 5.6l6.2 5.2C37 39.2 44 34 44 24c0-1.3-.1-2.4-.4-3.5z" />
  </svg>
);

/** The two ways in: Google (Jett holds a wallet for you) or your own Stellar wallet. */
export function SignInOptions({ passphrase, to, googleConfigured = true }: { passphrase: string; to: string; googleConfigured?: boolean }) {
  const router = useRouter();
  const [busy, setBusy] = useState<"google" | "wallet" | null>(null);
  const [error, setError] = useState("");
  const [noFreighter, setNoFreighter] = useState(false);

  async function google() {
    if (!googleConfigured) {
      setError("Google sign-in isn't configured on this server yet. Set NEON_AUTH_BASE_URL and NEON_AUTH_COOKIE_SECRET in .env.");
      return;
    }
    setBusy("google");
    setError("");
    const { error } = await authClient.signIn.social({ provider: "google", callbackURL: to });
    if (error) {
      setError(error.message ?? "Google sign-in didn't finish. Try again.");
      setBusy(null);
    }
  }

  async function wallet() {
    setBusy("wallet");
    setError("");
    setNoFreighter(false);
    try {
      if (!(await freighter.isConnected()).isConnected) {
        setNoFreighter(true);
        return;
      }
      const address = await connectFreighter(passphrase);
      const c = await fetch(`/api/wallet/challenge?address=${address}`).then((r) => r.json());
      if (c.error) throw new Error(c.error);
      const signed = await freighter.signMessage(c.message, { networkPassphrase: passphrase, address });
      if (signed.error || !signed.signedMessage) throw new Error(signed.error?.message ?? "Freighter didn't sign.");
      const r = await fetch("/api/wallet/signin", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ address, nonce: c.nonce, expires: c.expires, signature: base64(signed.signedMessage) }),
      });
      const body = await r.json();
      if (!r.ok) throw new Error(body.error ?? "Sign-in failed.");
      router.push(to);
      router.refresh();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(null);
    }
  }

  return (
    <div className="flex flex-col gap-3">
      <button className="btn-quiet justify-start px-4 py-3.5 text-base" disabled={busy !== null} onClick={google}>
        <GoogleIcon />
        <span className="flex min-w-0 flex-col items-start text-left whitespace-normal">
          <span>{busy === "google" ? "Opening Google…" : "Continue with Google"}</span>
          <span className="small font-normal text-muted">We create a Stellar wallet for you and keep it safe.</span>
        </span>
      </button>
      <button className="btn-quiet justify-start px-4 py-3.5 text-base" disabled={busy !== null} onClick={wallet}>
        <WalletIcon />
        <span className="flex min-w-0 flex-col items-start text-left whitespace-normal">
          <span>{busy === "wallet" ? "Waiting for Freighter…" : "Use wallet"}</span>
          <span className="small font-normal text-muted">Sign in with Freighter. Your wallet stays yours.</span>
        </span>
      </button>
      {noFreighter && (
        <p className="notice">
          Freighter isn&apos;t installed in this browser.{" "}
          <a className="link" href="https://www.freighter.app" target="_blank" rel="noreferrer">Get Freighter</a>, then
          come back and choose Use wallet.
        </p>
      )}
      {error && <p role="alert" className="error">{error}</p>}
    </div>
  );
}

const WalletIcon = () => (
  <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" aria-hidden="true" className="shrink-0">
    <rect x="3" y="6" width="18" height="13" rx="2.5" />
    <path d="M3 10h18M16 14.5h2" />
    <path d="M6 6V5a1.5 1.5 0 0 1 1.8-1.5L17 5.5" />
  </svg>
);

export function SignOutButton() {
  const router = useRouter();
  return (
    <button
      className="text-[0.925rem] text-muted hover:text-ink"
      onClick={async () => {
        await fetch("/api/wallet/signout", { method: "POST" });
        await authClient.signOut().catch(() => {});
        router.push("/");
        router.refresh();
      }}
    >
      Sign out
    </button>
  );
}

export function CopyButton({ text, label = "Copy" }: { text: string; label?: string }) {
  const [done, setDone] = useState(false);
  return (
    <button
      type="button"
      className="btn-quiet px-2.5 py-1 text-sm"
      onClick={async () => {
        await navigator.clipboard.writeText(text);
        setDone(true);
        setTimeout(() => setDone(false), 1500);
      }}
    >
      {done ? "Copied" : label}
    </button>
  );
}

/** A code block with a copy button. */
export function Code({ children }: { children: string }) {
  return (
    <div className="relative min-w-0 max-w-full">
      <pre className="pr-20">{children}</pre>
      <span className="absolute top-2.5 right-2.5"><CopyButton text={children} /></span>
    </div>
  );
}

/** Creates a secret with `create` and shows it once. */
export function NewSecret({ create, what }: { create: (label: string) => Promise<Result>; what: string }) {
  const [label, setLabel] = useState("");
  const [r, setR] = useState<Result | null>(null);
  const [pending, start] = useTransition();
  return (
    <div className="flex flex-col gap-3">
      <form
        className="flex flex-wrap gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          start(async () => {
            setR(await create(label));
            setLabel("");
          });
        }}
      >
        <input className="field w-64 max-w-full" placeholder="Name it (optional)" aria-label={`Name for the new ${what}`} value={label} onChange={(e) => setLabel(e.target.value)} />
        <button className="btn" disabled={pending}>{pending ? "Creating…" : `Create ${what}`}</button>
      </form>
      {r?.ok && r.value && (
        <div className="notice flex flex-col gap-2">
          <p>Here&apos;s your new {what}. Copy it now: we only show it once.</p>
          <div className="flex items-center gap-2">
            <code className="min-w-0 flex-1 break-all select-all">{r.value}</code>
            <CopyButton text={r.value} />
          </div>
        </div>
      )}
      <Problem r={r} />
    </div>
  );
}

/** Makes a node token, shows the commands that use it once, and waits for the computer to connect. */
export function AddContributor({ create, coordinator, online }: {
  create: (label: string) => Promise<Result>;
  coordinator: string;
  /** The first characters of each connected node's token. */
  online: string[];
}) {
  const router = useRouter();
  const [label, setLabel] = useState("");
  const [r, setR] = useState<Result | null>(null);
  const [pending, start] = useTransition();
  const token = r?.ok ? r.value : undefined;
  const connected = token !== undefined && online.some((prefix) => token.startsWith(prefix));
  const waiting = token !== undefined && !connected;

  useEffect(() => {
    if (!waiting) return;
    const t = setInterval(() => router.refresh(), 5000);
    return () => clearInterval(t);
  }, [waiting, router]);

  return (
    <div className="flex min-w-0 flex-col gap-4">
      <form
        className="flex flex-wrap gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          start(async () => {
            setR(await create(label));
            setLabel("");
          });
        }}
      >
        <input className="field w-64 max-w-full" placeholder="Name this computer (optional)" aria-label="Name for this computer" value={label} onChange={(e) => setLabel(e.target.value)} />
        <button className={token ? "btn-quiet" : "btn"} disabled={pending}>{pending ? "Adding…" : token ? "Add another" : "Add contributor"}</button>
      </form>
      <Problem r={r} />
      {token && (
        <>
          <p>Copy this into a terminal on that computer. It holds a secret token that we only show once.</p>
          <Code>{`git clone https://github.com/HimanshuM685/jett-node && cd jett-node
cat > .env <<'END'
JETT_COORDINATOR=${coordinator}
JETT_NODE_TOKEN=${token}
END
chmod 600 .env
docker compose up -d --build`}</Code>
          <p role="status" className="flex flex-wrap items-center gap-x-3 gap-y-1">
            <span className={connected ? "status on" : "status"}>{connected ? "Online" : "Waiting for it to connect"}</span>
            <span className="small muted">
              {connected ? "Your computer is answering calls. You can close this page." : "The first start downloads about 3 GB, so it can take a while. You can close this page once you've copied the commands."}
            </span>
          </p>
        </>
      )}
    </div>
  );
}

export function ActionButton({ run, label, confirm }: { run: () => Promise<Result>; label: string; confirm?: string }) {
  const [r, setR] = useState<Result | null>(null);
  const [pending, start] = useTransition();
  return (
    <span className="inline-flex flex-col items-start gap-1">
      <button
        className="btn-quiet px-2.5 py-1 text-sm"
        disabled={pending}
        onClick={() => {
          if (confirm && !window.confirm(confirm)) return;
          start(async () => setR(await run()));
        }}
      >
        {pending ? "Working…" : label}
      </button>
      <Problem r={r} />
    </span>
  );
}

/** An amount form for one money action. Shows the transaction when it is done. */
export function AmountForm({
  run, label, busyLabel, done, explorer, max, withAddress,
}: {
  run: (amount: string, to: string) => Promise<Result>;
  label: string;
  busyLabel: string;
  done: string;
  explorer: string;
  max?: string;
  withAddress?: boolean;
}) {
  const [amount, setAmount] = useState("");
  const [to, setTo] = useState("");
  const [r, setR] = useState<Result | null>(null);
  const [pending, start] = useTransition();
  return (
    <form
      className="flex flex-col gap-2"
      onSubmit={(e) => {
        e.preventDefault();
        start(async () => setR(await run(amount, to)));
      }}
    >
      <div className="flex flex-wrap items-center gap-2">
        {withAddress && (
          <input className="field mono w-full sm:w-[25rem]" placeholder="Send to G…" aria-label="Destination address" value={to} onChange={(e) => setTo(e.target.value)} />
        )}
        <input className="field w-32" inputMode="decimal" placeholder="Amount" aria-label="Amount in USDC" value={amount} onChange={(e) => setAmount(e.target.value)} />
        {max && (
          <button type="button" className="small text-muted underline" onClick={() => setAmount(max)}>All of it</button>
        )}
        <button className="btn" disabled={pending}>{pending ? busyLabel : label}</button>
      </div>
      {r?.ok && (
        <p role="status" className="small">
          {done}{" "}
          {r.value && <a className="tx" href={`${explorer}${r.value}`} target="_blank" rel="noreferrer">See the transaction</a>}
        </p>
      )}
      <Problem r={r} />
    </form>
  );
}

/** Pays for credit with x402 from the user's own Freighter wallet. */
export function FreighterTopUp({ network, passphrase, explorer }: { network: string; passphrase: string; explorer: string }) {
  const router = useRouter();
  const [amount, setAmount] = useState("1");
  const [status, setStatus] = useState<{ ok: boolean; text: string; tx?: string } | null>(null);
  const [busy, setBusy] = useState(false);
  return (
    <form
      className="flex flex-col gap-2"
      onSubmit={async (e) => {
        e.preventDefault();
        setBusy(true);
        setStatus(null);
        try {
          const base = Math.round(Number(amount) * 1e7);
          if (!(base >= 100_000)) throw new Error("The smallest top-up is 0.01 USDC."); // MIN_PAYMENT in x402.rs
          const address = await connectFreighter(passphrase);
          const signer = {
            address,
            signAuthEntry: async (xdr: string, opts?: { networkPassphrase?: string }) => {
              const r = await freighter.signAuthEntry(xdr, { networkPassphrase: opts?.networkPassphrase ?? passphrase, address });
              if (r.error || !r.signedAuthEntry) throw new Error(r.error?.message ?? "Freighter didn't sign the payment.");
              return { signedAuthEntry: r.signedAuthEntry, signerAddress: r.signerAddress };
            },
          };
          const pay = wrapFetchWithPaymentFromConfig(fetch, {
            schemes: [{ network: network as `${string}:${string}`, client: new ExactStellarScheme(signer) }],
          });
          setStatus({ ok: true, text: "Approve the payment in Freighter…" });
          const res = await pay("/api/topup", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ amount: String(base) }),
          });
          const body = await res.json();
          if (!res.ok) throw new Error(body.error ?? `The top-up failed (HTTP ${res.status}).`);
          setStatus({ ok: true, text: "Credit added.", tx: body.x402_tx });
          router.refresh();
        } catch (err) {
          setStatus({ ok: false, text: (err as Error).message });
        } finally {
          setBusy(false);
        }
      }}
    >
      <div className="flex flex-wrap items-center gap-2">
        <input className="field w-32" inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value)} aria-label="Amount in USDC" />
        <button className="btn" disabled={busy}>{busy ? "Paying…" : "Add credit with Freighter"}</button>
      </div>
      {status && (
        <p role={status.ok ? "status" : "alert"} className={status.ok ? "small" : "error"}>
          {status.text}{" "}
          {status.tx && <a className="tx" href={`${explorer}${status.tx}`} target="_blank" rel="noreferrer">See the transaction</a>}
        </p>
      )}
    </form>
  );
}
