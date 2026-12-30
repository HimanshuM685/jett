import type { Metadata } from "next";
import Link from "next/link";
import { catalogModels } from "@/lib/catalog";
import { config, units } from "@/lib/config";
import { payoutAsset } from "@/lib/stellar";
import { curlFor } from "../call";
import { ModelsTable } from "../models-table";
import { Stats } from "../nodes-table";
import { Reveal } from "../reveal";
import { Code } from "../ui";

export const dynamic = "force-dynamic";
export const metadata: Metadata = { title: "Models" };

export default async function Models() {
  const { list, live } = await catalogModels();
  const code = payoutAsset().getCode();
  const api = config.publicUrl();
  const totalNodes = list.reduce((sum, m) => sum + m.nodes, 0);
  const lowest = list.length > 0 ? list.reduce((min, m) => (BigInt(m.pricing.per_1k_tokens) < min ? BigInt(m.pricing.per_1k_tokens) : min), BigInt(list[0].pricing.per_1k_tokens)) : null;
  const sampleModel = list.find((m) => m.nodes > 0)?.id ?? list[0]?.id ?? "qwen2.5-1.5b-instruct";

  return (
    <div className="flex flex-col gap-10">
      <section className="flex flex-wrap items-end justify-between gap-6">
        <div className="flex max-w-2xl flex-col gap-3">
          <div className="eyebrow-pill w-fit">
            <span className={live && totalNodes > 0 ? "status on" : "status"}>
              {live ? (totalNodes > 0 ? `${totalNodes} node${totalNodes === 1 ? "" : "s"} serving` : "Coordinator live · no nodes online") : "Showing offline catalog"}
            </span>
          </div>
          <h1>Models</h1>
          <p className="lead">
            Small open models served by people running nodes on spare hardware. You pay only for the tokens in your
            prompt and answer, and most of it goes straight to the node that answered.
          </p>
        </div>
        <Link className="btn-quiet" href="/contributors">Contribute a computer</Link>
      </section>

      <Stats
        items={[
          ["Catalog models", list.length.toLocaleString("en")],
          ["Starting price", lowest !== null ? units(lowest * BigInt(1000)) : "–", `${code} / 1M`],
          ["Nodes online", live ? totalNodes.toLocaleString("en") : "Offline"],
        ]}
      />

      <Reveal className="panel panel-hover">
        <ModelsTable list={list} code={code} live={live} />
      </Reveal>

      <Reveal delay={80} className="panel grid gap-6 lg:grid-cols-[minmax(0,0.85fr)_minmax(0,1.15fr)] lg:items-center">
        <div className="flex min-w-0 flex-col gap-2">
          <h2>Call any model</h2>
          <p className="muted">
            Standard OpenAI chat completions endpoint. Pass your API key to pay from credit by token, or omit it to
            pay per call over x402.
          </p>
          <p className="small muted pt-1">
            Read <Link className="link" href="/docs/reference/models">how prices work</Link> or{" "}
            <Link className="link" href="/docs/api/x402">pay per call with x402</Link>.
          </p>
        </div>
        <div className="min-w-0">
          <Code>{curlFor(api, sampleModel, "Summarize Stellar consensus in one sentence.")}</Code>
        </div>
      </Reveal>
    </div>
  );
}
