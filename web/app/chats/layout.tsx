import { chatsOf } from "@/lib/chats";
import { units } from "@/lib/config";
import { db } from "@/lib/db";
import { requireUser } from "@/lib/session";
import { payoutAsset } from "@/lib/stellar";
import { ChatList } from "./chat-list";

export const dynamic = "force-dynamic";

export default async function ChatsLayout({ children }: LayoutProps<"/chats">) {
  const user = await requireUser("/signin?to=chats");
  const [chats, account] = await Promise.all([
    chatsOf(db, user.id),
    db.query("SELECT balance FROM accounts WHERE user_id = $1", [user.id]),
  ]);
  return (
    <div className="chats">
      <ChatList chats={chats} credit={`${units(account.rows[0]?.balance ?? 0)} ${payoutAsset().getCode()}`} />
      {children}
    </div>
  );
}
