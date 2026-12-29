"use client";
import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import * as freighter from "@stellar/freighter-api";
import { wrapFetchWithPaymentFromConfig } from "@x402/fetch";
import { ExactStellarScheme } from "@x402/stellar/exact/client";
import { authClient } from "@/lib/auth-client";
import type { Result } from "./actions";

const button =
  "rounded-md bg-foreground px-3 py-1.5 text-sm font-medium text-background disabled:opacity-50";
const quiet = "rounded-md border border-black/15 px-3 py-1.5 text-sm dark:border-white/20 disabled:opacity-50";
const field = "rounded-md border border-black/15 bg-transparent px-2 py-1.5 text-sm dark:border-white/20";

function Message({ r }: { r: Result | null }) {
  if (!r || r.ok) return null;
  return <p role="alert" className="text-sm text-red-600">{r.error}</p>;
}

export function SignInButton() {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  return (
    <div className="flex flex-col gap-2">
      <button
        className={button}
        disabled={busy}
        onClick={async () => {
          setBusy(true);
          setError("");
          const { error } = await authClient.signIn.social({ provider: "google", callbackURL: "/dashboard" });
          if (error) {
            setError(error.message ?? "sign-in failed");
            setBusy(false);
          }
        }}
      >
        {busy ? "Opening Google…" : "Continue with Google"}
      </button>
      {error && <p role="alert" className="text-sm text-red-600">{error}</p>}
    </div>
  );
}

export function SignOutButton() {
  const router = useRouter();
  return (
    <button
      className="text-sm underline"
      onClick={async () => {
        await authClient.signOut();
        router.push("/");
        router.refresh();
      }}
    >
      Sign out
    </button>
  );
}

/** Creates a secret with `create` and shows it once. */
export function NewSecret({ create, what }: { create: (label: string) => Promise<Result>; what: string }) {
  const [label, setLabel] = useState("");
  const [r, setR] = useState<Result | null>(null);
  const [pending, start] = useTransition();
  return (
    <div className="flex flex-col gap-2">
      <form
        className="flex gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          start(async () => setR(await create(label)));
        }}
      >
        <input className={field} placeholder="Name (optional)" value={label} onChange={(e) => setLabel(e.target.value)} />
        <button className={button} disabled={pending}>{pending ? "Creating…" : `Create ${what}`}</button>
      </form>
      {r?.ok && r.value && (
        <div className="rounded-md border border-amber-500/50 bg-amber-500/10 p-3 text-sm">
          <p className="mb-1">Copy it now. It is not shown again.</p>
          <code className="break-all select-all">{r.value}</code>
        </div>
      )}
      <Message r={r} />
    </div>
  );
}

export function ActionButton({ run, label, confirm }: { run: () => Promise<Result>; label: string; confirm?: string }) {
  const [r, setR] = useState<Result | null>(null);
  const [pending, start] = useTransition();
  return (
    <span className="inline-flex flex-col gap-1">
      <button
        className={quiet}
        disabled={pending}
        onClick={() => {
          if (confirm && !window.confirm(confirm)) return;
          start(async () => setR(await run()));
        }}
      >
        {pending ? "…" : label}
      </button>
      {r?.ok && r.value && <code className="break-all select-all text-sm">{r.value}</code>}
      <Message r={r} />
    </span>
  );
}

/** A Freighter address on the expected network. */
async function connectFreighter(passphrase: string): Promise<string> {
  if (!(await freighter.isConnected()).isConnected) throw new Error("install the Freighter extension first");
  const access = await freighter.requestAccess();
  if (access.error || !access.address) throw new Error(access.error?.message ?? "Freighter refused access");
  const net = await freighter.getNetworkDetails();
  if (net.networkPassphrase !== passphrase) throw new Error(`switch Freighter to ${passphrase}`);
  return access.address;
}

export function PayoutForm({
  current,
  passphrase,
  save,
}: {
  current: string;
  passphrase: string;
  save: (a: string) => Promise<Result>;
}) {
  const [address, setAddress] = useState(current);
  const [r, setR] = useState<Result | null>(null);
  const [pending, start] = useTransition();
  return (
    <div className="flex flex-col gap-2">
      <form
        className="flex flex-wrap gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          start(async () => setR(await save(address)));
        }}
      >
        <input className={`${field} w-[34rem] max-w-full font-mono`} placeholder="G..." value={address} onChange={(e) => setAddress(e.target.value)} />
        <button
          type="button"
          className={quiet}
          onClick={async () => {
            try {
              setAddress(await connectFreighter(passphrase));
            } catch (e) {
              setR({ ok: false, error: (e as Error).message });
            }
          }}
        >
          Use Freighter
        </button>
        <button className={button} disabled={pending}>{pending ? "Checking…" : "Save"}</button>
      </form>
      {r?.ok && <p className="text-sm text-green-700">Saved.</p>}
      <Message r={r} />
    </div>
  );
}

/** Pays for credit with x402 from the user's Freighter wallet. */
export function TopUp({ network, passphrase, asset }: { network: string; passphrase: string; asset: string }) {
  const router = useRouter();
  const [amount, setAmount] = useState("1");
  const [status, setStatus] = useState<{ ok: boolean; text: string } | null>(null);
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
          if (!(base >= 100_000)) throw new Error("the smallest top-up is 0.01"); // MIN_PAYMENT in x402.rs
          const address = await connectFreighter(passphrase);
          const signer = {
            address,
            signAuthEntry: async (xdr: string, opts?: { networkPassphrase?: string }) => {
              const r = await freighter.signAuthEntry(xdr, { networkPassphrase: opts?.networkPassphrase ?? passphrase, address });
              if (r.error || !r.signedAuthEntry) throw new Error(r.error?.message ?? "Freighter did not sign the payment");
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
          if (!res.ok) throw new Error(body.error ?? `HTTP ${res.status}`);
          setStatus({ ok: true, text: `Paid in transaction ${body.x402_tx}.` });
          router.refresh();
        } catch (err) {
          setStatus({ ok: false, text: (err as Error).message });
        } finally {
          setBusy(false);
        }
      }}
    >
      <div className="flex items-center gap-2">
        <input className={`${field} w-28`} inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value)} aria-label="Amount" />
        <span className="text-sm">{asset}</span>
        <button className={button} disabled={busy}>{busy ? "Paying…" : "Top up with Freighter"}</button>
      </div>
      {status && (
        <p role={status.ok ? "status" : "alert"} className={`text-sm ${status.ok ? "" : "text-red-600"}`}>
          {status.text}
        </p>
      )}
    </form>
  );
}
