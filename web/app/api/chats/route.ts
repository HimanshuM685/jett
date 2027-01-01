import { after } from "next/server";
import { answer, ask, fromOurPage } from "@/lib/chats";
import { config } from "@/lib/config";
import { db } from "@/lib/db";
import { chatWindow, models } from "@/lib/models";
import { currentUser } from "@/lib/session";

const refuse = (status: number, error: string) => Response.json({ error }, { status });

/** Asks a model for the signed-in user: `{model, text, chat?, search?}`. Returns the chat's id at once. */
export async function POST(req: Request) {
  if (!fromOurPage(req.headers)) return refuse(403, "Chat works on this website only. Use the API from elsewhere.");
  const user = await currentUser();
  if (!user) return refuse(401, "Sign in first.");
  const q = await req.json().catch(() => null);
  const list = await models();
  if (!list) return refuse(503, "Jett can't be reached right now. Try again in a minute.");
  const model = list.find((m) => m.id === q?.model);
  if (!model) return refuse(400, "Pick a model.");
  if (model.nodes === 0) {
    const others = list.some((m) => m.nodes > 0);
    return refuse(503, others ? "No computer is online for this model right now. Pick another one." : "No computer is online right now. Try again later.");
  }

  const saved = await ask(db, user.id, { chat: q.chat, text: q.text, model: model.id });
  if ("error" in saved) return refuse(saved.status, saved.error);
  after(() =>
    answer(db, { url: config.coordinator(), token: config.internalToken() }, user.id, {
      ...saved, model: model.id, window: chatWindow(model), patience: 60_000, search: q.search !== false,
    }),
  );
  return Response.json({ chat: saved.chat });
}
