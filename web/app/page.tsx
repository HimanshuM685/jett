import Link from "next/link";
import { config } from "@/lib/config";
import { models } from "@/lib/models";
import { currentUser } from "@/lib/session";
import { payoutAsset } from "@/lib/stellar";
import { curlFor } from "./call";
import { Composer, Greeting } from "./composer";
import { FieldControls } from "./field/controls";
import { ModelsTable } from "./models-table";
import { Code } from "./ui";

export const dynamic = "force-dynamic";

export default async function Home() {
  const [list, user] = await Promise.all([models(), currentUser()]);
  const api = config.publicUrl();
  const code = payoutAsset().getCode();
  const model = list?.find((m) => m.nodes > 0)?.id ?? list?.[0]?.id ?? "qwen2.5-1.5b-instruct";
  // someone signed in with a wallet has a shortened address for a name, not one to greet them by
  const name = user && !user.wallet ? user.name.trim().split(/\s+/)[0] : "";
  return (
    <div className="flex flex-col gap-24">
      <section className="hero">
        <div className="stage">
          <div className="masthead">
            <div className="avatar" aria-hidden="true">{(name || "Jett")[0].toUpperCase()}</div>
            <h1><Greeting name={name} /></h1>
          </div>
          <Composer api={api} models={list?.map((m) => m.id) ?? []} signedIn={!!user} />
          <div className="scrim flex flex-col items-center gap-5 text-center">
            <p className="lead">
              Jett is an OpenAI-compatible API served by people who run small open models on their own
              machines. You pay in {code} on Stellar, for what you use, and most of it goes to the node that
              answered.
            </p>
            <div className="flex flex-wrap justify-center gap-3">
              <Link className="btn" href={user ? "/dashboard" : "/signin"}>{user ? "Go to your dashboard" : "Get an API key"}</Link>
              <Link className="btn-quiet" href="/contributors">Contribute a computer</Link>
            </div>
          </div>
        </div>
        <FieldControls />
      </section>

      <section className="flex flex-col gap-8">
        <h2>How it works</h2>
        <ol className="grid gap-8 md:grid-cols-3">
          {[
            ["Add credit", `Sign in with Google or your Stellar wallet and top up with ${code}. Unspent credit can be withdrawn any time.`],
            ["Call the API", "Use any OpenAI client. Each call goes to a node that serves the model you asked for, and costs the tokens it used."],
            ["Nodes get paid", "The node that answered earns most of what the call cost. Payouts land in its owner's wallet every few minutes."],
          ].map(([title, body], i) => (
            <li key={title} className="flex flex-col gap-2 border-t border-line pt-5">
              <span className="text-accent tabular-nums font-semibold">{i + 1}</span>
              <h3>{title}</h3>
              <p className="muted">{body}</p>
            </li>
          ))}
        </ol>
      </section>

      <section className="flex flex-col gap-5">
        <div className="flex flex-wrap items-baseline justify-between gap-3">
          <h2>Models online now</h2>
          <Link className="link small" href="/models">Prices and limits</Link>
        </div>
        <div className="panel"><ModelsTable list={list} code={code} /></div>
      </section>

      <section className="grid items-start gap-10 lg:grid-cols-2">
        <div className="flex min-w-0 flex-col gap-4">
          <h2>One request</h2>
          <p className="muted">
            Use the key from your dashboard. The answer carries a signed receipt you can check against our
            public key.
          </p>
          <p className="muted">
            No account? Agents can pay per call instead: leave out the key and pay the <code>402</code> with
            x402, at least 0.01 {code} a call. <Link className="link" href="/docs/api/x402">Pay per call</Link>
          </p>
          <Code>{curlFor(api, model, "Hello")}</Code>
        </div>
        <Receipt model={model} code={code} />
      </section>

      <section className="panel grid gap-6 md:grid-cols-[1fr_auto] md:items-center">
        <div className="flex flex-col gap-2">
          <h2>Have a spare computer?</h2>
          <p className="muted">
            Let it answer calls while it&apos;s on. Earnings go straight to your wallet. Setting it up is
            one paste into a terminal.
          </p>
        </div>
        <div className="flex gap-3">
          <Link className="btn" href={user ? "/contribute" : "/signin?to=contribute"}>Add contributor</Link>
          <Link className="btn-quiet" href="/contributors">See who&apos;s online</Link>
        </div>
      </section>
    </div>
  );
}

/** What one call looks like from the inside: the signed receipt every answer carries. */
function Receipt({ model, code }: { model: string; code: string }) {
  const rows: [string, string][] = [
    ["Model", model],
    ["Tokens", "46"],
    ["Charged", `0.0000046 ${code}`],
    ["Node earns", `0.0000036 ${code}, 80%`],
    ["Signed by", "Jett, ed25519"],
  ];
  return (
    <figure className="panel mono relative flex flex-col gap-4 text-[0.85rem] shadow-[0_1px_0_var(--line),0_24px_48px_-24px_color-mix(in_srgb,var(--accent)_35%,transparent)]">
      <figcaption className="flex items-center justify-between font-sans text-sm">
        <span className="font-semibold">jett_receipt</span>
        <span className="text-muted">example</span>
      </figcaption>
      <dl className="flex flex-col gap-2.5">
        {rows.map(([k, v]) => (
          <div key={k} className="flex justify-between gap-6 border-b border-dashed border-line pb-2.5 last:border-0 last:pb-0">
            <dt className="text-muted">{k}</dt>
            <dd className="truncate text-right">{v}</dd>
          </div>
        ))}
      </dl>
      <p className="font-sans small muted">Every answer comes with a receipt like this, signed by Jett.</p>
    </figure>
  );
}
