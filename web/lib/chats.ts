// Chats of signed-in people. A question is saved with a pending answer and the request returns; the
// answer is filled in when it comes, so closing the page loses nothing. The coordinator charges for it.
import { request as http } from "node:http";
import { request as https } from "node:https";
import type { Pool, PoolClient } from "pg";
import { uncited } from "./citations.ts";

export type Source = { title: string; url: string };
export type Message = {
  id: string;
  role: "user" | "assistant";
  content: string;
  model: string | null;
  status: "pending" | "done" | "failed";
  error: string | null;
  charged: string | null;
  /** The chat up to and including this answer. */
  tokens: string | null;
  /** What the model was given to answer from. [2] in the answer is the second one. */
  sources: Source[] | null;
  /** What the web search cost, part of `charged`. */
  search_fee: string | null;
  /** The answer stopped at its length limit. */
  cut_off: boolean;
};
export type Chat = { id: string; title: string };
type Refusal = { status: number; error: string };

/** Room for the longest context. The coordinator counts tokens and says when it's too much for the model. */
export const MAX_CHARS = 4_000_000;
/** The coordinator takes requests of 8 MB (MAX_BODY_BYTES in lib.rs). */
const MAX_BYTES = 7_000_000;
/** The most every model in models.json allows. */
const MAX_ANSWER_TOKENS = 2048;
/** As in ground.rs, which leaves chats without web search alone: small models can repeat themselves up to the limit. */
const REPEAT_PENALTY = 1.1;
/** Answers one account can wait for at the same time, over all its chats. */
const AT_ONCE = 3;
/** Whoever waits for an answer says so every minute. After this long without, a restart lost it. */
const LOST = "3 minutes";
const STILL_WAITING_MS = 60_000;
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

/** One chat of this user, or null if it doesn't exist or is someone else's. `from`: only messages from this one on. */
export async function chatOf(db: Pool, user: string, id: string, from = "0"): Promise<{ title: string; messages: Message[] } | null> {
  if (!UUID.test(id) || !/^\d{1,18}$/.test(from)) return null;
  const chat = await db.query("SELECT title FROM chats WHERE id = $1 AND user_id = $2", [id, user]);
  if (!chat.rows[0]) return null;
  const r = await db.query(
    `SELECT id, role, content, model, charged, tokens, sources, search_fee, cut_off,
            CASE WHEN lost THEN 'failed' ELSE status END AS status, CASE WHEN lost THEN $2 ELSE error END AS error
     FROM (SELECT *, status = 'pending' AND created_at < now() - $3::interval AS lost
           FROM chat_messages WHERE chat_id = $1 AND id >= $4) m ORDER BY id`,
    [id, LOST_TEXT, LOST, from],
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

/**
 * What the model gets: the newest messages, with roles taking turns, which some models insist on.
 * Without source numbers: the sources aren't sent again, and a model that sees numbers makes links up for them.
 */
export function history(messages: (Pick<Message, "role" | "content" | "status"> & { sources?: Source[] | null })[], maxBytes: number) {
  const out: { role: string; content: string }[] = [];
  let size = 0;
  for (const m of messages.filter((m) => m.status === "done").reverse()) {
    const content = m.sources ? uncited(m.content, m.sources.length) : m.content;
    size += Buffer.byteLength(content);
    if (out.length && size > maxBytes) break;
    // Its answer failed and something else was asked. Joined, the coordinator would take both for one question.
    if (m.role === "user" && out[0]?.role === "user") out.unshift({ role: "assistant", content: "(no answer)" });
    out.unshift({ role: m.role, content });
  }
  return out;
}

/** Why the coordinator gave no answer, in words for the person waiting. */
function problem(status: number, error: string): string {
  if (status === 402 && error.includes("web_search")) return "You don't have enough credit for this answer and its web search. Turn web search off, or add credit.";
  if (status === 402) return "You don't have enough credit for this answer.";
  if (status === 400 && error.includes("context")) return "That's too long for this model. Send less text.";
  if (error.includes("too long for the nodes")) return "This chat is too long for the computers online right now. Start a new chat, or try again later. You weren't charged.";
  if (status === 503 && error.includes("busy")) return "All computers with this model are busy. Try again in a minute.";
  if (status === 503 && !error.includes("database")) return "No computer is online for this model right now.";
  if (status === 502 || status === 504) return "The computers that tried couldn't answer. You weren't charged.";
  return "Something went wrong. You weren't charged.";
}

/** POST that waits as long as it takes. `fetch` gives up after 5 minutes, and a long chat can take longer to read. */
function post(url: string, headers: Record<string, string>, body: string): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = (url.startsWith("https:") ? https : http)(url, { method: "POST", headers }, (res) => {
      let text = "";
      res.setEncoding("utf8").on("data", (part) => (text += part));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, body: text })).on("error", reject);
    });
    req.on("error", reject).end(body);
  });
}

/**
 * Gets a pending answer from the coordinator and saves it, or why there is none. Never throws.
 * While every computer is busy it waits for its turn, up to `patience` milliseconds.
 */
export async function answer(
  db: Pool,
  coordinator: { url: string; token: string },
  user: string,
  q: { chat: string; answer: string; model: string; context: number; patience: number; search: boolean },
): Promise<void> {
  let done: { content: string; charged: string; tokens: number; sources: Source[] | null; fee: string | null; cut: boolean } | { error: string };
  const waiting = setInterval(() => {
    db.query("UPDATE chat_messages SET created_at = now() WHERE id = $1 AND status = 'pending'", [q.answer]).catch(() => {});
  }, STILL_WAITING_MS);
  try {
    const messages = (await chatOf(db, user, q.chat))?.messages ?? [];
    // The coordinator counts tokens and drops what doesn't fit. This only keeps the request within its
    // limit: text has about 4 characters per token.
    const request = JSON.stringify({
      model: q.model, max_tokens: MAX_ANSWER_TOKENS, repeat_penalty: REPEAT_PENALTY, web_search: q.search,
      messages: history(messages, Math.min(q.context * 8, MAX_BYTES)),
    });
    const headers = { "content-type": "application/json", "x-jett-internal": coordinator.token, "x-jett-user": user };
    const call = async () => {
      const r = await post(`${coordinator.url}/v1/chat/completions`, headers, request);
      return { status: r.status, body: JSON.parse(r.body) };
    };
    let r = await call();
    // ponytail: whoever asks again first gets the next free computer; a queue in the coordinator if many wait
    for (const start = Date.now(); r.status === 503 && /busy/.test(r.body.error) && Date.now() - start < q.patience; ) {
      await new Promise((next) => setTimeout(next, 1000));
      r = await call();
    }
    if (r.status === 200) {
      const { charged, tokens, search_fee } = r.body.jett_receipt.fields;
      const said = r.body.choices?.[0];
      done = {
        content: said?.message?.content ?? "", charged, tokens,
        sources: r.body.jett_sources ?? null, fee: search_fee ?? null, cut: said?.finish_reason === "length",
      };
    } else done = { error: problem(r.status, String(r.body.error)) };
  } catch (e) {
    console.error(`chat ${q.chat}: ${(e as Error).message}`);
    done = { error: "Jett can't be reached right now. Try again in a minute." };
  }
  clearInterval(waiting);
  const save = "error" in done
    ? db.query("UPDATE chat_messages SET status = 'failed', error = $2 WHERE id = $1 AND status = 'pending'", [q.answer, done.error])
    : db.query("UPDATE chat_messages SET status = 'done', content = $2, charged = $3, tokens = $4, sources = $5, search_fee = $6, cut_off = $7 WHERE id = $1 AND status = 'pending'", [
        q.answer, done.content.replaceAll("\0", ""), done.charged, done.tokens, done.sources && JSON.stringify(done.sources), done.fee, done.cut,
      ]);
  await save.catch((e) => console.error(`chat ${q.chat}: answer not saved: ${e.message}`));
}
