// Chats against a real database: who may read and ask, the limits, and what is saved when a call fails.
// Needs JETT_TEST_DATABASE_URL (default postgres://postgres@127.0.0.1:54329/postgres).
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { createServer } from "node:http";
import { after, before, test } from "node:test";
import pg from "pg";
import { answer, ask, chatOf, chatsOf, fromOurPage, history, MAX_CHARS, removeChat, summarizeUpTo, toSummarize } from "../lib/chats.ts";

const admin = process.env.JETT_TEST_DATABASE_URL ?? "postgres://postgres@127.0.0.1:54329/postgres";
let db, coordinator, server, reply, got;
const asked = [];

before(async () => {
  const name = `jett_test_${randomUUID().replaceAll("-", "")}`;
  const a = new pg.Client(admin);
  await a.connect();
  await a.query(`CREATE DATABASE ${name}`);
  await a.end();
  db = new pg.Pool({ connectionString: admin.replace(/\/[^/]*$/, `/${name}`), max: 10 });
  const dir = new URL("../../db/migrations/", import.meta.url);
  for (const f of readdirSync(dir).sort()) await db.query(readFileSync(new URL(f, dir), "utf8"));
  server = createServer(async (req, res) => {
    let raw = "";
    for await (const part of req) raw += part;
    got = { headers: req.headers, body: JSON.parse(raw) };
    asked.push(got.body);
    const { status, body } = (Array.isArray(reply) ? reply.shift() : reply) ?? { status: 500, body: { error: "one call too many" } };
    res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  coordinator = { url: `http://127.0.0.1:${server.address().port}`, token: "internal" };
});
after(async () => {
  server?.close();
  await db?.end();
});

async function person(balance) {
  const id = `user-${randomUUID()}`;
  await db.query("INSERT INTO accounts (user_id, balance) VALUES ($1, $2)", [id, balance]);
  return id;
}
const model = "m";
const good = { status: 200, body: { choices: [{ message: { content: "Hi!" } }], jett_receipt: { fields: { charged: "42", tokens: 7 } } } };
const run = (user, q, more) => answer(db, coordinator, user, { ...q, model, window: 4096, patience: 0, search: true, ...more });
const rows = async () => Number((await db.query("SELECT (SELECT count(*) FROM chats) + (SELECT count(*) FROM chat_messages) AS n")).rows[0].n);

test("only our own pages may ask", () => {
  const from = (h) => fromOurPage(new Headers(h));
  assert.ok(from({ "sec-fetch-site": "same-origin" }));
  assert.ok(from({ origin: "https://jett.example.com", host: "jett.example.com" }));
  assert.ok(from({ origin: "https://jett.example.com", host: "127.0.0.1:3000", "x-forwarded-host": "jett.example.com" }));
  for (const site of ["cross-site", "same-site", "none"]) {
    assert.ok(!from({ "sec-fetch-site": site, origin: "https://jett.example.com", host: "jett.example.com" }), site);
  }
  for (const origin of ["https://evil.example.com", "https://jett.example.com.evil.com", "null", ""]) {
    assert.ok(!from({ origin, host: "jett.example.com" }), origin);
  }
  assert.ok(!from({ host: "jett.example.com" }));
});

test("history keeps the newest messages, takes turns, and says where an answer failed", () => {
  const m = (role, content, status = "done") => ({ role, content, status });
  assert.deepEqual(
    history([m("user", "a"), m("assistant", "", "failed"), m("user", "b"), m("assistant", "c"), m("user", "d"), m("assistant", "", "pending")], 1000),
    [{ role: "user", content: "a" }, { role: "assistant", content: "(no answer)" }, { role: "user", content: "b" }, { role: "assistant", content: "c" }, { role: "user", content: "d" }],
  );
  assert.deepEqual(history([m("user", "xxxx"), m("assistant", "y"), m("user", "zz")], 21).map((x) => x.content), ["y", "zz"]);
  const answered = { ...m("assistant", "Yes [1]."), sources: [{ title: "", url: "" }] };
  assert.deepEqual(history([m("user", "x"), answered, m("user", "y [1]")], 1000).map((x) => x.content), ["x", "Yes.", "y [1]"]);
  assert.equal(history([m("user", "too long by itself")], 3).length, 1);
  assert.equal(history([m("user", "x"), m("assistant", "y"), m("user", "नमस्ते")], 29).length, 1, "Hindi takes more tokens per letter");
});

test("a question is answered, charged and remembered", async () => {
  const user = await person(1000);
  reply = good;
  const first = await ask(db, user, { text: "  Hello\nthere ", model });
  assert.deepEqual((await chatOf(db, user, first.chat)).messages.map((m) => m.status), ["done", "pending"]);
  await run(user, first);
  assert.equal(got.headers["x-jett-user"], user);
  assert.equal(got.headers["x-jett-internal"], "internal");
  const { title, messages } = await chatOf(db, user, first.chat);
  assert.equal(title, "Hello");
  assert.deepEqual([messages[1].content, messages[1].charged, messages[1].status, messages[1].model], ["Hi!", "42", "done", model]);

  assert.equal(messages[1].tokens, "7");
  // the page asks for the last message only
  const from = async (id) => (await chatOf(db, user, first.chat, id))?.messages.map((m) => m.role);
  assert.deepEqual(await from(messages[1].id), ["assistant"]);
  assert.deepEqual(await from("0"), ["user", "assistant"]);
  for (const bad of ["", "-1", "1; DROP TABLE chats", "9".repeat(30)]) assert.equal(await from(bad), undefined);

  const second = await ask(db, user, { chat: first.chat, text: "And?", model });
  assert.equal(second.chat, first.chat);
  await run(user, second);
  assert.deepEqual(got.body.messages.map((m) => m.content), ["Hello\nthere", "Hi!", "And?"]);
  assert.equal(got.body.max_tokens, 2048);
  assert.deepEqual(await chatsOf(db, user), [{ id: first.chat, title: "Hello" }]);
});

test("nothing is saved for someone without credit, or for text that is empty or too long", async () => {
  const [poor, rich] = [await person(0), await person(1000)];
  const n = await rows();
  for (const [user, text, status] of [
    [poor, "hi", 402], ["nobody", "hi", 402], [rich, "  ", 400], [rich, undefined, 400], [rich, { a: 1 }, 400],
    [rich, "x".repeat(MAX_CHARS + 1), 400], [rich, "a\0b", 400],
  ]) {
    assert.equal((await ask(db, user, { text, model })).status, status, String(text).slice(0, 10));
  }
  assert.equal(await rows(), n);
});

test("nobody can read, continue, retry or delete someone else's chat", async () => {
  const [owner, other] = [await person(1000), await person(1000)];
  const { chat } = await ask(db, owner, { text: "secret", model });
  const n = await rows();
  assert.equal(await chatOf(db, other, chat), null);
  assert.equal(await chatOf(db, owner, "' OR 1=1"), null);
  assert.deepEqual(await chatsOf(db, other), []);
  for (const q of [{ chat, text: "hi", model }, { chat, model }, { chat: randomUUID(), text: "hi", model }, { chat: "x", text: "hi", model }]) {
    assert.equal((await ask(db, other, q)).status, 404);
  }
  await removeChat(db, other, chat);
  assert.equal(await rows(), n);
  await removeChat(db, owner, chat);
  assert.equal(await rows(), n - 3);
});

test("one answer at a time per chat and three per account, even all at once", async () => {
  const user = await person(1000);
  const all = await Promise.all(Array.from({ length: 8 }, () => ask(db, user, { text: "hi", model })));
  assert.deepEqual(all.map((r) => r.status ?? 200).sort(), [200, 200, 200, 429, 429, 429, 429, 429]);

  const busy = await person(1000);
  const { chat } = await ask(db, busy, { text: "hi", model });
  assert.equal((await ask(db, busy, { chat, text: "again", model })).status, 409);
  assert.equal((await ask(db, busy, { chat, model })).status, 409);
});

test("a failed answer says why, costs nothing, and can be tried again", async () => {
  const user = await person(1000);
  const q = await ask(db, user, { text: "hi", model });
  for (const [status, error, says] of [
    [402, "insufficient credit", /enough credit/], [400, "exceeds the model's context", /too long/],
    [503, "all nodes busy", /are busy/], [503, "too long for the nodes online now: this call needs 9 tokens", /Send less text/], [503, "no node available for this model", /No computer is online/], [502, "nodes unavailable", /weren't charged/], [500, "x", /went wrong/],
  ]) {
    reply = { status, body: { error } };
    await run(user, q);
    const last = (await chatOf(db, user, q.chat)).messages.at(-1);
    assert.equal(last.status, "failed");
    assert.equal(last.charged, null);
    assert.match(last.error, says);
    Object.assign(q, await ask(db, user, { chat: q.chat, model }));
  }
  reply = good;
  await run(user, q);
  const { messages } = await chatOf(db, user, q.chat);
  assert.deepEqual(messages.map((m) => m.content), ["hi", "Hi!"]);
  assert.equal((await ask(db, user, { chat: q.chat, model })).status, 409, "a good answer isn't thrown away");

  await answer(db, { url: "http://127.0.0.1:1", token: "" }, user, { ...(await ask(db, user, { chat: q.chat, text: "more", model })), model, window: 1, patience: 0 });
  assert.match((await chatOf(db, user, q.chat)).messages.at(-1).error, /can't be reached/);
});

test("a question waits its turn while every computer is busy", async () => {
  const user = await person(1000);
  const q = await ask(db, user, { text: "hi", model });
  const busy = { status: 503, body: { error: "all nodes busy" } };
  reply = [busy, busy, good];
  await run(user, q, { patience: 10_000 });
  assert.equal((await chatOf(db, user, q.chat)).messages.at(-1).content, "Hi!");
  assert.equal(reply.length, 0);
});

test("an answer lost in a restart shows as failed and no longer blocks the chat", async () => {
  const user = await person(1000);
  const { chat, answer: id } = await ask(db, user, { text: "hi", model });
  await db.query("UPDATE chat_messages SET created_at = now() - interval '11 minutes' WHERE id = $1", [id]);
  const last = (await chatOf(db, user, chat)).messages.at(-1);
  assert.equal(last.status, "failed");
  assert.match(last.error, /got lost/);
  assert.equal((await ask(db, user, { chat, model })).chat, chat);
});

test("sources, the search fee and a cut-off are kept with the answer, and search can be off", async () => {
  const user = await person(1000);
  const q = await ask(db, user, { text: "what is x402", model });
  const sources = [{ title: "x402", url: "https://x402.org/" }];
  const fields = { charged: "50042", search_fee: "50000", tokens: 42 };
  reply = { status: 200, body: { choices: [{ message: { content: "A standard [1]" }, finish_reason: "length" }], jett_sources: sources, jett_receipt: { fields } } };
  await run(user, q);
  assert.equal(got.body.web_search, true);
  let last = (await chatOf(db, user, q.chat)).messages.at(-1);
  assert.deepEqual([last.sources, last.search_fee, last.cut_off], [sources, "50000", true]);

  reply = good;
  await run(user, await ask(db, user, { chat: q.chat, text: "more", model }), { search: false });
  assert.deepEqual([got.body.web_search, got.body.repeat_penalty], [false, 1.1]);
  last = (await chatOf(db, user, q.chat)).messages.at(-1);
  assert.deepEqual([last.sources, last.search_fee, last.cut_off], [null, null, false]);

  reply = { status: 402, body: { error: 'insufficient credit: ... "web_search": false' } };
  const poor = await ask(db, user, { chat: q.chat, text: "again", model });
  await run(user, poor);
  assert.match((await chatOf(db, user, q.chat)).messages.at(-1).error, /Turn web search off, or add credit/);
});

const m = (role, content, more) => ({ role, content, status: "done", ...more });
/** A message of about `n` tokens, by our estimate. */
const long = (role, n, more) => m(role, "x".repeat((n - 10) * 4), more);

test("what is summarized, and how", () => {
  const qa = (n) => [long("user", n), long("assistant", n)];
  const upTo = (messages, room) => messages.indexOf(summarizeUpTo(messages, room));
  assert.equal(upTo([...qa(100), long("user", 100)], 1000), -1, "it fits");
  assert.equal(upTo([long("user", 2000)], 1000), -1, "nothing before the question");
  assert.equal(upTo([...qa(1000), ...qa(700), long("user", 20)], 3000), 1, "the last answer stays");
  assert.equal(upTo([...qa(1500), ...qa(100), ...qa(100), long("user", 20)], 3000), 1, "and short ones before it");
  assert.equal(upTo([...qa(1000), ...qa(1200), long("user", 20)], 3000), 3, "unless it doesn't fit next to the summary");
  assert.equal(upTo([long("user", 9000), ...qa(20).slice(1), long("user", 20)], 3000), 1, "a pasted text");

  // only the long message is shortened, to what the others leave
  const mixed = [...Array.from({ length: 10 }, () => qa(20)).flat(), long("user", 9000), long("assistant", 20)];
  const all = toSummarize(mixed, mixed.at(-1), 5000);
  assert.ok(all.every((x, i) => i === 20 || x.content === mixed[i].content));
  assert.ok(all[20].content.length > 4500 * 4 && all[20].content.length < 4600 * 4 && all[20].content.endsWith("…"), all[20].content.length);
  // and never an earlier summary
  mixed[1].summary = "S".repeat(3000);
  assert.equal(toSummarize(mixed, mixed.at(-1), 2000)[1].content, mixed[1].summary);

  // the chat goes on from the summary, and roles take turns even if what follows it doesn't fit
  const after = [...qa(50), m("user", "xxx")];
  after[1].summary = "S";
  const began = [{ role: "user", content: `Sum up our chat so far. This is what I wrote:\n- ${"x".repeat(160)}` }, { role: "assistant", content: "S" }];
  assert.deepEqual(history(after, 1000), [...began, { role: "user", content: "xxx" }]);
  assert.deepEqual(history([...after.slice(0, 2), long("user", 290), m("assistant", "xx"), m("user", "x")], 300), [...began, { role: "user", content: "x" }]);
  // in a small window, the newest messages come before the summary
  const newest = [...qa(40), m("user", "x")];
  assert.deepEqual(history([...after.slice(0, 2), ...newest], 100).map((x) => x.content), newest.map((x) => x.content));
});

test("the last answer is never lost between the summary and the newest messages", () => {
  // what the coordinator leaves for the chat in the smallest window with summaries
  const room = 8192 - 2048 - 2000;
  for (let n = 1000; n < 12_000; n += 250) {
    const chat = [...Array.from({ length: 12 }, () => [m("user", "q".repeat(300)), m("assistant", "a".repeat(700))]).flat(), m("user", "Write a report"), m("assistant", "r".repeat(n)), m("user", "continue")];
    const upTo = summarizeUpTo(chat, room);
    if (upTo) upTo.summary = "s".repeat(2300); // 512 tokens
    const sent = history(chat, room);
    assert.ok(upTo === chat.at(-2) || sent.at(-2).content === chat.at(-2).content, `${n}`);
    if (n <= 9000) assert.notEqual(upTo, chat.at(-2), "the longest answer, 2048 tokens, stays word for word");
  }
});

test("a chat that outgrows the window goes on from a summary, paid for once", async () => {
  const user = await person(100_000);
  const say = (content, charged = "42") => ({ status: 200, body: { choices: [{ message: { content } }], jett_receipt: { fields: { charged, tokens: 7 } } } });
  const down = { status: 502, body: { error: "nodes unavailable" } };
  const turn = async (chat, text, replies, window = 8192) => {
    asked.length = 0;
    reply = replies;
    const q = await ask(db, user, { chat, text, model });
    await run(user, q, { window });
    return q.chat;
  };
  const page = (chat) => chatOf(db, user, chat).then((c) => c.messages);
  const big = "y".repeat(9000);

  // too small a window for summaries: one call, without the oldest messages
  const small = await turn(undefined, big, [say("one")], 4096);
  await turn(small, "next", [say("two")], 4096);
  assert.deepEqual(asked.map((b) => [b.summed_up, b.messages.length]), [[false, 2]]);
  // without web search, nothing is kept free for sources
  await turn(small, "n".repeat(8000), [say("three")], 4096);
  reply = [say("four")];
  await run(user, await ask(db, user, { chat: small, text: "more", model }), { window: 4096, search: false });
  assert.deepEqual(got.body.messages.map((m) => m.content.slice(0, 4)), ["one", "next", "two", "nnnn", "thre", "more"]);

  const chat = await turn(undefined, `first ${big}`, [say("1")]);
  await turn(chat, "second", [say("2")]);
  assert.equal(asked.length, 1); // it still fits
  await turn(chat, big, [say("FACTS", "9"), down]);
  assert.deepEqual(asked.map((b) => [b.web_search, b.max_tokens, b.temperature, b.summed_up]), [[false, 768, 0.3, false], [true, 2048, undefined, true]]);
  let all = await page(chat);
  assert.deepEqual(all.map((m) => [m.summary, m.summary_charged]).filter(([s]) => s), [["FACTS", "9"]]);
  assert.equal(all.at(-1).status, "failed");
  assert.match(all.at(-1).error, /Only the summary of this chat was charged/);

  // trying again doesn't pay for it again
  asked.length = 0;
  reply = [say(big)];
  await run(user, await ask(db, user, { chat, model }), { window: 8192 });
  assert.equal(asked.length, 1);
  assert.deepEqual(asked[0].messages.map((m) => m.content.slice(0, 6)).slice(0, 2), ["Sum up", "FACTS"]);
  assert.equal(asked[0].messages.at(-1).content, big);

  // without a summary there's still an answer, and the next summary starts from the last one
  await turn(chat, `third ${big}`, [down, say("3")]);
  assert.equal((await page(chat)).at(-1).content, "3");
  await turn(chat, "fourth", [say("MORE FACTS"), say("4")]);
  assert.equal(asked[0].messages[1].content, "FACTS");
  assert.equal(asked[0].summed_up, true);
  assert.equal(asked[1].messages[1].content, "MORE FACTS");
  // what the person wrote is there word for word, its start at least
  assert.match(asked[1].messages[0].content, /\n- first y+…\n- second\n- y+…/);
  // the page hears of the newest summary, and only of that, when it asks for the newest message
  assert.deepEqual((await chatOf(db, user, chat, (await page(chat)).at(-1).id)).messages.map((m) => m.summary), ["MORE FACTS", null]);
});

test("summaries that are cut off, take too long, or belong to a deleted chat", async () => {
  const user = await person(100_000);
  const say = (content, charged = "42", finish_reason = "stop") => ({ status: 200, body: { choices: [{ message: { content }, finish_reason }], jett_receipt: { fields: { charged, tokens: 7 } } } });
  const big = `${"y".repeat(8000)}, 1.`; // sizes that aren't whole numbers
  /** A chat that needs a summary for its next question. */
  const full = async () => {
    reply = [say(big), say("2")];
    const q = await ask(db, user, { text: big, model });
    await run(user, q, { window: 8192 });
    await run(user, await ask(db, user, { chat: q.chat, text: "second", model }), { window: 1_000_000 });
    asked.length = 0;
    return q.chat;
  };
  const next = async (chat, replies) => {
    asked.length = 0;
    reply = replies;
    await run(user, await ask(db, user, { chat, text: big, model }), { window: 8192 });
    return asked.length;
  };
  const summaries = async (chat) => (await chatOf(db, user, chat)).messages.filter((m) => m.summary).map((m) => [m.summary, m.summary_charged]);

  // one that hit its limit is asked for again, shorter, and both are paid
  let chat = await full();
  assert.equal(await next(chat, [say("half a sent", "9", "length"), say("short", "5"), say("ok")]), 3);
  assert.deepEqual(asked.slice(0, 2).map((b) => b.messages.at(-1).content.match(/\d+ words/)[0]), ["150 words", "50 words"]);
  assert.deepEqual(await summaries(chat), [["short", "14"]]);

  // a computer too slow for it isn't asked for one again at the next question
  chat = await full();
  const slow = { status: 504, body: { error: "timeout" } };
  assert.equal(await next(chat, [slow, say("ok")]), 2);
  for (let i = 0; i < 5; i++) assert.equal(await next(chat, [say("ok")]), 1, `question ${i}`);
  assert.equal(await next(chat, [say("FACTS"), say("ok")]), 2);
  assert.equal((await summaries(chat))[0][0], "FACTS");

  // nobody would see the answer
  chat = await full();
  const q = await ask(db, user, { chat, text: big, model });
  const reads = db.query;
  db.query = async function (sql, args) {
    if (/SET summary/.test(sql)) await removeChat({ query: reads.bind(db) }, user, chat);
    return reads.call(db, sql, args);
  };
  reply = [say("FACTS"), say("unseen")];
  await run(user, q, { window: 8192 }).finally(() => { db.query = reads; });
  assert.equal(asked.length, 1);
});
