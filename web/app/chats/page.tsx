import type { Metadata } from "next";
import { config } from "@/lib/config";
import { models } from "@/lib/models";
import { currentUser } from "@/lib/session";
import { lowCredit } from "@/lib/wallet";
import { Composer } from "../composer";

export const metadata: Metadata = { title: "New chat" };

export default async function NewChat() {
  const [list, user] = await Promise.all([models(), currentUser()]);
  const low = user && (await lowCredit(user.id));
  return (
    <section className="new-chat">
      <h1>What do you want to know?</h1>
      <Composer models={list ?? []} signedIn={!!user} canSearch={config.search()} low={low} resume />
      <p className="small muted">You pay for the tokens each answer uses. The contributor whose computer answers sees the chat, so leave secrets out.{config.search() && " With web search on, your question also goes to TinyFish, a search service."}</p>
    </section>
  );
}
