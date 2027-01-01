import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { chatOf } from "@/lib/chats";
import { config } from "@/lib/config";
import { db } from "@/lib/db";
import { models } from "@/lib/models";
import { requireUser } from "@/lib/session";
import { payoutAsset } from "@/lib/stellar";
import { lowCredit } from "@/lib/wallet";
import { deleteChat } from "../../actions";
import { ActionButton } from "../../ui";
import { Conversation } from "./conversation";

export const metadata: Metadata = { title: "Chat" };

export default async function ChatPage({ params }: PageProps<"/chats/[id]">) {
  const [{ id }, user] = await Promise.all([params, requireUser("/signin?to=chats")]);
  const [chat, list, low] = await Promise.all([chatOf(db, user.id, id), models(), lowCredit(user.id)]);
  if (!chat) notFound();
  return (
    <section className="conversation">
      <div className="flex items-start justify-between gap-4">
        <h1 className="min-w-0 truncate text-[1.35rem]">{chat.title}</h1>
        <ActionButton run={deleteChat.bind(null, id)} label="Delete" confirm="Delete this chat for good? This can't be undone." />
      </div>
      <Conversation key={id} chat={id} start={chat.messages} models={list ?? []} code={payoutAsset().getCode()} canSearch={config.search()} low={low} />
    </section>
  );
}
