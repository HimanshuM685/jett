import Link from "next/link";
import { config, units } from "@/lib/config";

export const dynamic = "force-dynamic";

type Model = {
  id: string;
  context_length: number;
  max_output_tokens: number;
  pricing: { per_1k_tokens: string };
  nodes: number;
};

async function models(): Promise<Model[] | null> {
  try {
    const r = await fetch(`${config.coordinator()}/v1/models`, { cache: "no-store" });
    return r.ok ? (await r.json()).data : null;
  } catch {
    return null;
  }
}

export default async function Home() {
  const list = await models();
  const api = config.publicUrl();
  return (
    <>
      <section className="flex flex-col gap-3">
        <h1>AI inference paid in USDC, served by community nodes</h1>
        <p className="max-w-2xl opacity-80">
          Top up credit with x402 on Stellar, create an API key, and call an OpenAI-compatible API.
          You pay for the tokens you use. The nodes that answer are paid in USDC, and every top-up and
          payout is a Stellar transaction anyone can check.
        </p>
        <div className="flex gap-3 text-sm">
          <Link className="underline" href="/signin">Get an API key</Link>
          <Link className="underline" href="/contribute">Run a node</Link>
          <Link className="underline" href="/contributors">See who is paid</Link>
        </div>
      </section>

      <section>
        <h2>Models</h2>
        {list === null ? (
          <p className="text-sm text-red-600">The coordinator is not reachable right now.</p>
        ) : (
          <table>
            <thead>
              <tr>
                <th>Model</th>
                <th className="num">Price per 1,000 tokens</th>
                <th className="num">Context</th>
                <th className="num">Nodes online</th>
              </tr>
            </thead>
            <tbody>
              {list.map((m) => (
                <tr key={m.id}>
                  <td className="font-mono">{m.id}</td>
                  <td className="num">{units(m.pricing.per_1k_tokens)}</td>
                  <td className="num">{m.context_length.toLocaleString()}</td>
                  <td className="num">{m.nodes}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </section>

      <section>
        <h2>Call it</h2>
        <pre className="overflow-x-auto rounded-md bg-black/5 p-4 text-sm dark:bg-white/10">{`curl ${api}/v1/chat/completions \\
  -H "authorization: Bearer $JETT_API_KEY" \\
  -H "content-type: application/json" \\
  -d '{"model": "${list?.[0]?.id ?? "<model>"}", "max_tokens": 200,
       "messages": [{"role": "user", "content": "Hello"}]}'`}</pre>
        <p className="mt-2 text-sm opacity-80">
          Agents without an account can pay per call instead: send the same request without a key and
          pay the <code>402</code> with x402. Each call costs at least 0.01 USDC this way.
        </p>
      </section>
    </>
  );
}
