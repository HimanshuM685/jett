// Buying credit over x402, from the browser (Freighter) or the server (the wallet Jett holds), and what to
// tell people when it fails. The first thing they want to know is whether they paid.
import { wrapFetchWithPaymentFromConfig } from "@x402/fetch";
import { units } from "./config.ts";

/** The smallest top-up: MIN_PAYMENT in x402.rs. */
export const MIN_TOPUP = BigInt(100_000);

/** `unsure`: the money may have moved, so paying again could pay twice. `byHand`: if it did, we have to add the credit. */
export type TopUp =
  | { ok: true; credit: string; tx: string }
  | { ok: false; error: string; unsure?: boolean; byHand?: boolean; tx?: string };

const FREE = "You weren't charged.";
const no = (why: string): TopUp => ({ ok: false, error: `${why} ${FREE}` });
const unsure = (tx?: string, byHand = false): TopUp => ({
  ok: false,
  unsure: true,
  byHand,
  tx,
  error: "We can't tell yet if this payment went through. Don't pay again until you've checked.",
});

/** What the coordinator's refusal means. `sent`: it had our signed payment. */
export function refused(status: number, body: { error?: unknown; x402_tx?: unknown } | null, sent: boolean): TopUp {
  const why = typeof body?.error === "string" ? body.error : "";
  const tx = typeof body?.x402_tx === "string" ? body.x402_tx : undefined;
  if (status === 424) return unsure(tx, true);
  const paid = /paid in transaction (\w*)/.exec(why); // credits.rs: settled, but the database failed
  if (paid) {
    return { ok: false, unsure: true, byHand: true, tx: paid[1] || undefined, error: "Your payment went through, but the credit isn't added yet. Don't pay again." };
  }
  if (status === 401) return no("You're signed out. Sign in and try again.");
  if (status === 402) {
    if (/already used|duplicate/i.test(why)) return unsure(undefined, /duplicate/i.test(why));
    if (/expir/i.test(why)) return no("The approval came too late. Try again and approve it within a minute.");
    if (/insufficient|balance/i.test(why)) return no("This wallet doesn't hold enough USDC.");
    return no("The payment was refused. Try again.");
  }
  if (status === 502 && why.startsWith("facilitator")) return no("The payment service is busy. Try again in a minute.");
  if (status === 503 && why.includes("database")) return no("Jett is having trouble. Try again in a minute.");
  if (status === 400 && why) return no("Jett didn't accept this payment. Try again.");
  return sent ? unsure() : no("Jett can't be reached right now. Try again in a minute."); // a proxy's error page, a crash
}

/** What an exception means. `sent`: the signed payment had left, so only silence followed. */
export function broke(e: unknown, sent: boolean): TopUp {
  if (sent) return unsure();
  const why = e instanceof Error ? e.message : String((e as { message?: unknown })?.message ?? e);
  if (/reject|declin|denied|cancel/i.test(why)) return no("You didn't approve it in Freighter.");
  if (/insufficient balance/i.test(why)) return no("This wallet doesn't hold enough USDC.");
  if (/trustline/i.test(why)) return no("This wallet isn't set up to hold USDC yet.");
  if (/fetch|network|timeout|timed out|socket|ECONN|HTTP|status code/i.test(why)) return no("Stellar's network didn't answer. Try again in a minute.");
  console.error(`top-up: ${why}`);
  return no("The payment couldn't be prepared. Try again.");
}

type Schemes = Parameters<typeof wrapFetchWithPaymentFromConfig>[1]["schemes"];

/** Pays `amount` base units at `url`. Never throws. `sending` runs when the signed payment leaves. */
export async function payTopUp(o: {
  url: string;
  amount: bigint;
  network: string;
  client: Schemes[number]["client"];
  headers?: Record<string, string>;
  sending?: () => void;
  fetch?: typeof fetch;
}): Promise<TopUp> {
  let sent = false;
  const send = o.fetch ?? fetch;
  const pay = wrapFetchWithPaymentFromConfig(
    (input, init) => {
      if (input instanceof Request && input.headers.has("payment-signature")) {
        sent = true;
        o.sending?.();
      }
      return send(input, init);
    },
    {
      schemes: [{ network: o.network as `${string}:${string}`, client: o.client }],
      spendControls: { maxAmountPerPayment: units(o.amount) }, // never more than was asked for; the library's own limit is $1
    },
  );
  try {
    const r = await pay(o.url, {
      method: "POST",
      headers: { "content-type": "application/json", ...o.headers },
      body: JSON.stringify({ amount: o.amount.toString() }),
    });
    const body = await r.json().catch(() => null);
    return r.ok && body ? { ok: true, credit: String(body.balance), tx: String(body.x402_tx) } : refused(r.status, body, sent);
  } catch (e) {
    return broke(e, sent);
  }
}
