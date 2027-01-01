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
  /** What the model reads in place of the chat up to and including this answer, and what it cost. */
  summary: string | null;
  summary_charged: string | null;
};
export type Chat = { id: string; title: string };
type Refusal = { status: number; error: string };

/** Room for the longest context. The coordinator counts tokens and says when it's too much for the model. */
export const MAX_CHARS = 4_000_000;
/** The most every model in models.json allows. */
const MAX_ANSWER_TOKENS = 2048;
/** What the coordinator keeps free for sources: `ROOM` in ground.rs. */
const SOURCE_TOKENS = 2000;
/** Text has at least this many bytes per token, in most languages. The coordinator counts exactly. */
const BYTES_PER_TOKEN = 3;
/** In a smaller window, a summary would leave too little room for the newest messages. */
const SUMMARY_WINDOW = 8192;
const SUMMARY_TOKENS = 512;
/** Bytes of the person's own earlier messages to send along with a summary. */
const OWN_WORDS = 2000;
const SUM_UP = "Sum up our chat so far in at most 250 words, so that you can go on from the summary alone. Keep every name, number, date and decision, what I want, and what is still open. Write only the summary.";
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

/** One chat of this user, or null if it doesn't exist or is someone else's. `from`: only messages from this one on, and those with a summary. */
export async function chatOf(db: Pool, user: string, id: string, from = "0"): Promise<{ title: string; messages: Message[] } | null> {
  if (!UUID.test(id) || !/^\d{1,18}$/.test(from)) return null;
  const chat = await db.query("SELECT title FROM chats WHERE id = $1 AND user_id = $2", [id, user]);
  if (!chat.rows[0]) return null;
  const r = await db.query(
    `SELECT id, role, content, model, charged, tokens, sources, search_fee, cut_off, summary, summary_charged,
            CASE WHEN lost THEN 'failed' ELSE status END AS status, CASE WHEN lost THEN $2 ELSE error END AS error
     FROM (SELECT *, status = 'pending' AND created_at < now() - $3::interval AS lost
           FROM chat_messages WHERE chat_id = $1 AND (id >= $4 OR summary IS NOT NULL)) m ORDER BY id`,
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

type Said = { role: string; content: string };
type Kept = Pick<Message, "role" | "content" | "status"> & { sources?: Source[] | null; summary?: string | null };
const bytes = (all: { content: string }[]) => all.reduce((n, m) => n + Buffer.byteLength(m.content), 0);

/** The start of a text, at most `n` bytes of it. */
const start = (s: string, n: number) =>
  Buffer.byteLength(s) > n ? `${Buffer.from(s).subarray(0, n).toString().replace(/\uFFFD$/, "")}…` : s;

/**
 * The newest summary, as a question and its answer, and the finished messages since. The question repeats
 * what the person wrote, the first message and the newest: small models mostly sum up their own answers.
 */
function sinceSummary<T extends Kept>(messages: T[]): { summary: Said[]; rest: T[] } {
  const at = messages.findLastIndex((m) => m.summary);
  const rest = messages.slice(at + 1).filter((m) => m.status === "done");
  if (at < 0) return { summary: [], rest };
  const [first, ...wrote] = messages.slice(0, at).filter((m) => m.role === "user").map((m) => `- ${start(m.content, 300)}`);
  let free = OWN_WORDS;
  const newest = wrote.reverse().filter((line) => (free -= Buffer.byteLength(line)) >= 0).reverse();
  const asked = ["Sum up our chat so far. This is what I wrote:", first, ...newest].join("\n");
  return { summary: [{ role: "user", content: asked }, { role: "assistant", content: messages[at].summary! }], rest };
}

/**
 * What the model gets: the summary, if there is one, and the newest messages, with roles taking turns,
 * which some models insist on.
 * Without source numbers: the sources aren't sent again, and a model that sees numbers makes links up for them.
 */
export function history(messages: Kept[], maxBytes: number): Said[] {
  const { summary, rest } = sinceSummary(messages);
  const out: Said[] = [];
  let size = bytes(summary);
  for (const m of rest.reverse()) {
    const content = m.sources ? uncited(m.content, m.sources.length) : m.content;
    size += Buffer.byteLength(content);
    if (out.length && size > maxBytes) break;
    // Its answer failed and something else was asked. Joined, the coordinator would take both for one question.
    if (m.role === "user" && out[0]?.role === "user") out.unshift({ role: "assistant", content: "(no answer)" });
    out.unshift({ role: m.role, content });
  }
  if (summary.length && out[0]?.role === "assistant") out.shift();
  return [...summary, ...out];
}

/**
 * The answer to summarize up to, or null if the chat fits or there is nothing to summarize. Keeps the last
 * question and answer as they are if there's room for them, and the ones before while they are short.
 */
export function summarizeUpTo<T extends Kept>(messages: T[], maxBytes: number): T | null {
  const { summary, rest } = sinceSummary(messages);
  if (bytes(summary) + bytes(rest) <= maxBytes) return null;
  let found: T | null = null;
  for (let i = rest.length - 2; i >= 0; i--) {
    if (rest[i].role !== "assistant") continue;
    const kept = rest.slice(i + 1);
    const answers = kept.filter((m) => m.role === "assistant").length;
    if (found && bytes(kept) > maxBytes * (answers > 1 ? 0.25 : 0.75)) break;
    found = rest[i];
  }
  return found;
}

/** The chat up to `last`, and the request to sum it up. Long messages are shortened if it's too much to read. */
export function summaryRequest<T extends Kept>(messages: T[], last: T, maxBytes: number): Said[] {
  const all = history(messages.slice(0, messages.indexOf(last) + 1), Infinity);
  const most = bytes(all) > maxBytes ? Math.floor(maxBytes / all.length) : Infinity;
  return [...all.map((m) => ({ ...m, content: start(m.content, most) })), { role: "user", content: SUM_UP }];
}

/** Why the coordinator gave no answer, in words for the person waiting. */
function problem(status: number, error: string): string {
  if (status === 402 && error.includes("web_search")) return "You don't have enough credit for this answer and its web search. Turn web search off, or add credit.";
  if (status === 402) return "You don't have enough credit for this answer.";
  if (status === 400 && error.includes("context")) return "That's too long for this model. Send less text.";
  if (error.includes("too long for the nodes")) return "Your message is too long for the computers online right now. Send less text, or try again later. You weren't charged.";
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
 * `window`: the most tokens to send and get back. The start of a chat that outgrows it is summed up first.
 */
export async function answer(
  db: Pool,
  coordinator: { url: string; token: string },
  user: string,
  q: { chat: string; answer: string; model: string; window: number; patience: number; search: boolean },
): Promise<void> {
  let done: { content: string; charged: string; tokens: number; sources: Source[] | null; fee: string | null; cut: boolean } | { error: string };
  const waiting = setInterval(() => {
    db.query("UPDATE chat_messages SET created_at = now() WHERE id = $1 AND status = 'pending'", [q.answer]).catch(() => {});
  }, STILL_WAITING_MS);
  try {
    const messages = (await chatOf(db, user, q.chat))?.messages ?? [];
    const headers = { "content-type": "application/json", "x-jett-internal": coordinator.token, "x-jett-user": user };
    const call = async (messages: Said[], max_tokens: number, web_search: boolean) => {
      const request = JSON.stringify({ model: q.model, max_tokens, repeat_penalty: REPEAT_PENALTY, web_search, messages });
      // ponytail: whoever asks again first gets the next free computer; a queue in the coordinator if many wait
      for (const start = Date.now(); ; await new Promise((next) => setTimeout(next, 1000))) {
        const r = await post(`${coordinator.url}/v1/chat/completions`, headers, request);
        const body = JSON.parse(r.body);
        if (r.status !== 503 || !/busy/.test(body.error) || Date.now() - start >= q.patience) return { status: r.status, body };
      }
    };
    // the coordinator does the same with the answer's share of a small window
    const room = (q.window - Math.min(MAX_ANSWER_TOKENS, q.window / 4) - SOURCE_TOKENS) * BYTES_PER_TOKEN;
    const upTo = q.window >= SUMMARY_WINDOW ? summarizeUpTo(messages, room) : null;
    if (upTo) {
      const r = await call(summaryRequest(messages, upTo, (q.window - 2 * SUMMARY_TOKENS) * BYTES_PER_TOKEN), SUMMARY_TOKENS, false);
      const text: string = r.status === 200 ? (r.body.choices?.[0]?.message?.content ?? "").replaceAll("\0", "").trim() : "";
      if (text) {
        upTo.summary = text;
        await db.query("UPDATE chat_messages SET summary = $2, summary_charged = $3 WHERE id = $1", [upTo.id, text, r.body.jett_receipt.fields.charged]);
      } else console.error(`chat ${q.chat}: no summary, so its oldest messages are left out: ${r.status} ${r.body.error ?? ""}`);
    }
    const r = await call(history(messages, room), MAX_ANSWER_TOKENS, q.search);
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
