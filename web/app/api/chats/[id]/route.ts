import { chatOf } from "@/lib/chats";
import { db } from "@/lib/db";
import { currentUser } from "@/lib/session";

/** One of the signed-in user's chats, from message `from` on. The page asks while an answer is pending. */
export async function GET(req: Request, { params }: RouteContext<"/api/chats/[id]">) {
  const user = await currentUser();
  if (!user) return Response.json({ error: "Sign in first." }, { status: 401 });
  const chat = await chatOf(db, user.id, (await params).id, new URL(req.url).searchParams.get("from") ?? "0");
  if (!chat) return Response.json({ error: "This chat doesn't exist." }, { status: 404 });
  return Response.json({ messages: chat.messages });
}
