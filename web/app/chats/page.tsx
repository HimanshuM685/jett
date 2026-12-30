import type { Metadata } from "next";
import { models } from "@/lib/models";
import { currentUser } from "@/lib/session";
import { Composer } from "../composer";

export const metadata: Metadata = { title: "New chat" };

export default async function NewChat() {
  const [list, user] = await Promise.all([models(), currentUser()]);
  return (
    <section className="new-chat">
      <h1>What do you want to know?</h1>
      <Composer models={list ?? []} signedIn={!!user} resume />
      <p className="small muted">You pay for the tokens each answer uses. The contributor whose computer answers sees the chat, so leave secrets out.</p>
    </section>
  );
}
