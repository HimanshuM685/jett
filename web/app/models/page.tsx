import type { Metadata } from "next";
import Link from "next/link";
import { models } from "@/lib/models";
import { payoutAsset } from "@/lib/stellar";
import { ModelsTable } from "../models-table";

export const dynamic = "force-dynamic";
export const metadata: Metadata = { title: "Models" };

export default async function Models() {
  const list = await models();
  return (
    <div className="flex flex-col gap-10">
      <section className="flex flex-col gap-3">
        <h1>Models</h1>
        <p className="lead">
          Small open models, served by people who run a node. You pay for the tokens in your prompt and the
          answer, and most of it goes to the node that answered.
        </p>
      </section>
      <section className="panel">
        <ModelsTable list={list} code={payoutAsset().getCode()} />
      </section>
      <p className="small muted">
        A model with no nodes online can&apos;t answer until one joins. <Link className="link" href="/contributors">Add your computer</Link> to
        serve them yourself, or read <Link className="link" href="/docs/reference/models">how prices work</Link>.
      </p>
    </div>
  );
}
