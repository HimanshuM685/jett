// Chats of signed-in people. A question is saved with a pending answer and the request returns; the
// answer is filled in when it comes, so closing the page loses nothing. The coordinator charges for it.
import type { Pool, PoolClient } from "pg";

export type Message = {
  id: string;
  role: "user" | "assistant";
  content: string;
  model: string | null;
  status: "pending" | "done" | "failed";
  error: string | null;
  charged: string | null;
};
export type Chat = { id: string; title: string };
type Refusal = { status: number; error: string };

export const MAX_CHARS = 16_000;
const MAX_ANSWER_TOKENS = 1024;
/** Answers one account can wait for at the same time, over all its chats. */
const AT_ONCE = 3;
/** The coordinator gives up long before this, so a server restart lost the answer. */
const LOST = "10 minutes";
const LOST_TEXT = "The answer got lost. Try again.";

const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

/** Whether a request comes from one of our own pages. Browsers set these headers; pages can't change them. */
export function fromOurPage(h: Headers): boolean {
  const site = h.get("sec-fetch-site"); // missing on plain http, except on localhost
  if (site) return site === "same-origin";
  try {
    return new URL(h.get("origin") ?? "").host === (h.get("x-forwarded-host") ?? h.get("host"));
  } catch {
    return false;
  }
}

export async function chatsOf(db: Pool, user: string): Promise<Chat[]> {
  const r = await db.query("SELECT id, title FROM chats WHERE user_id = $1 ORDER BY updated_at DESC LIMIT 100", [user]);
  return r.rows;
}

/** One chat of this user, or null if it doesn't exist or is someone else's. */
export async function chatOf(db: Pool, user: string, id: string): Promise<{ title: string; messages: Message[] } | null> {
  if (!UUID.test(id)) return null;
  const chat = await db.query("SELECT title FROM chats WHERE id = $1 AND user_id = $2", [id, user]);
  if (!chat.rows[0]) return null;
  const r = await db.query(
    `SELECT id, role, content, model, charged,
            CASE WHEN lost THEN 'failed' ELSE status END AS status, CASE WHEN lost THEN $2 ELSE error END AS error
     FROM (SELECT *, status = 'pending' AND created_at < now() - $3::interval AS lost
           FROM chat_messages WHERE chat_id = $1) m ORDER BY id`,
    [id, LOST_TEXT, LOST],
  );
  return { title: chat.rows[0].title, messages: r.rows };
}

export async function removeChat(db: Pool, user: string, id: string): Promise<void> {
  if (UUID.test(id)) await db.query("DELETE FROM chats WHERE id = $1 AND user_id = $2", [id, user]);
}

/**
 * Saves a question and its pending answer. Without `chat` it starts a new one; without `text` it asks
 * the last question again, after a failed answer. Nothing is saved if it is refused.
 */
export async function ask(
  db: Pool,
  user: string,
  q: { chat?: unknown; text?: unknown; model: string },
): Promise<{ chat: string; answer: string } | Refusal> {
  const text = typeof q.text === "string" ? q.text.trim() : "";
  if (!text && !q.chat) return { status: 400, error: "Write something first." };
  if (text.length > MAX_CHARS) return { status: 400, error: `That's too long. The limit is ${MAX_CHARS.toLocaleString("en")} characters.` };
  if (text.includes("\0")) return { status: 400, error: "That text can't be sent." }; // Postgres can't store it
  if (q.chat && !UUID.test(String(q.chat))) return { status: 404, error: "This chat doesn't exist." };
  const c = await db.connect();
  try {
    await c.query("BEGIN");
    const r = await save(c, user, q.chat ? String(q.chat) : null, text, q.model);
    await c.query("error" in r ? "ROLLBACK" : "COMMIT");
    return r;
  } catch (e) {
    await c.query("ROLLBACK").catch(() => {});
    throw e;
  } finally {
    c.release();
  }
}

async function save(c: PoolClient, user: string, chat: string | null, text: string, model: string) {
  // The lock makes an account's requests take turns, so the limits below can't be raced.
  const account = await c.query("SELECT balance FROM accounts WHERE user_id = $1 FOR UPDATE", [user]);
  if (!(BigInt(account.rows[0]?.balance ?? 0) > BigInt(0))) return { status: 402, error: "You need credit to chat." };
  await c.query(
    `UPDATE chat_messages m SET status = 'failed', error = $2 FROM chats
     WHERE chats.id = m.chat_id AND user_id = $1 AND status = 'pending' AND m.created_at < now() - $3::interval`,
    [user, LOST_TEXT, LOST],
  );
  const waiting = await c.query(
    "SELECT chat_id FROM chat_messages m JOIN chats ON chats.id = m.chat_id WHERE user_id = $1 AND status = 'pending'",
    [user],
  );
  if (waiting.rows.length >= AT_ONCE) return { status: 429, error: `You're waiting for ${AT_ONCE} answers already. Try again when one is done.` };
  if (chat) {
    const own = await c.query("UPDATE chats SET updated_at = now() WHERE id = $1 AND user_id = $2", [chat, user]);
    if (!own.rowCount) return { status: 404, error: "This chat doesn't exist." };
    if (waiting.rows.some((w) => w.chat_id === chat)) return { status: 409, error: "Wait for the answer first." };
  } else {
    const title = text.split("\n")[0].slice(0, 80);
    chat = (await c.query("INSERT INTO chats (user_id, title) VALUES ($1, $2) RETURNING id", [user, title])).rows[0].id as string;
  }
  if (text) {
    await c.query("INSERT INTO chat_messages (chat_id, role, content) VALUES ($1, 'user', $2)", [chat, text]);
  } else {
    const failed = await c.query(
      `DELETE FROM chat_messages WHERE status = 'failed'
       AND id = (SELECT max(id) FROM chat_messages WHERE chat_id = $1)`,
      [chat],
    );
    if (!failed.rowCount) return { status: 409, error: "There is nothing to try again." };
  }
  const answer = await c.query(
    "INSERT INTO chat_messages (chat_id, role, model, status) VALUES ($1, 'assistant', $2, 'pending') RETURNING id",
    [chat, model],
  );
  return { chat, answer: answer.rows[0].id as string };
}

/** What the model gets: the newest messages, with roles taking turns, which some models insist on. */
export function history(messages: Pick<Message, "role" | "content" | "status">[], maxChars: number) {
  const out: { role: string; content: string }[] = [];
  let size = 0;
  for (const m of messages.filter((m) => m.status === "done").reverse()) {
    size += m.content.length;
    if (out.length && size > maxChars) break;
    if (out[0]?.role === m.role) out[0].content = `${m.content}\n\n${out[0].content}`; // its answer failed
    else out.unshift({ role: m.role, content: m.content });
  }
  return out;
}

/** Why the coordinator gave no answer, in words for the person waiting. */
function problem(status: number, error: string): string {
  if (status === 402) return "You don't have enough credit for this answer.";
  if (status === 400 && error.includes("context")) return "That's too long for this model. Send less text.";
  if (status === 503 && error.includes("busy")) return "All computers with this model are busy. Try again in a minute.";
  if (status === 503 && !error.includes("database")) return "No computer is online for this model right now.";
  if (status === 502 || status === 504) return "The computers that tried couldn't answer. You weren't charged.";
  return "Something went wrong. You weren't charged.";
}

/**
 * Gets a pending answer from the coordinator and saves it, or why there is none. Never throws.
 * While every computer is busy it waits for its turn, up to `patience` milliseconds.
 */
export async function answer(
  db: Pool,
  coordinator: { url: string; token: string },
  user: string,
  q: { chat: string; answer: string; model: string; context: number; patience: number },
): Promise<void> {
  let done: { content: string; charged: string } | { error: string };
  try {
    const messages = (await chatOf(db, user, q.chat))?.messages ?? [];
    const call = () => fetch(`${coordinator.url}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-jett-internal": coordinator.token, "x-jett-user": user },
      // The coordinator counts tokens and drops what doesn't fit. This only keeps the request small:
      // text has about 4 characters per token.
      body: JSON.stringify({ model: q.model, max_tokens: MAX_ANSWER_TOKENS, messages: history(messages, q.context * 8) }),
    });
    let r = await call();
    let body = await r.json();
    // ponytail: whoever asks again first gets the next free computer; a queue in the coordinator if many wait
    for (const start = Date.now(); r.status === 503 && /busy/.test(body.error) && Date.now() - start < q.patience; ) {
      await new Promise((next) => setTimeout(next, 1000));
      r = await call();
      body = await r.json();
    }
    if (r.ok) done = { content: body.choices?.[0]?.message?.content ?? "", charged: body.jett_receipt.fields.charged };
    else done = { error: problem(r.status, String(body.error)) };
  } catch (e) {
    console.error(`chat ${q.chat}: ${(e as Error).message}`);
    done = { error: "Jett can't be reached right now. Try again in a minute." };
  }
  const save = "error" in done
    ? db.query("UPDATE chat_messages SET status = 'failed', error = $2 WHERE id = $1 AND status = 'pending'", [q.answer, done.error])
    : db.query("UPDATE chat_messages SET status = 'done', content = $2, charged = $3 WHERE id = $1 AND status = 'pending'", [
        q.answer, done.content.replaceAll("\0", ""), done.charged,
      ]);
  await save.catch((e) => console.error(`chat ${q.chat}: answer not saved: ${e.message}`));
}
