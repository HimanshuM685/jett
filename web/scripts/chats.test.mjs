// Chats against a real database: who may read and ask, the limits, and what is saved when a call fails.
// Needs JETT_TEST_DATABASE_URL (default postgres://postgres@127.0.0.1:54329/postgres).
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { createServer } from "node:http";
import { after, before, test } from "node:test";
import pg from "pg";
import { answer, ask, chatOf, chatsOf, fromOurPage, history, MAX_CHARS, removeChat, summarizeUpTo, summaryRequest } from "../lib/chats.ts";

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
    const { status, body } = Array.isArray(reply) ? reply.shift() : reply;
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
    history([m("user", "a"), m("assistant", "", "failed"), m("user", "b"), m("assistant", "c"), m("user", "d"), m("assistant", "", "pending")], 100),
    [{ role: "user", content: "a" }, { role: "assistant", content: "(no answer)" }, { role: "user", content: "b" }, { role: "assistant", content: "c" }, { role: "user", content: "d" }],
  );
  assert.deepEqual(history([m("user", "xxxx"), m("assistant", "y"), m("user", "zz")], 3).map((x) => x.content), ["y", "zz"]);
  const answered = { ...m("assistant", "Yes [1]."), sources: [{ title: "", url: "" }] };
  assert.deepEqual(history([m("user", "x"), answered, m("user", "y [1]")], 100).map((x) => x.content), ["x", "Yes.", "y [1]"]);
  assert.equal(history([m("user", "too long by itself")], 3).length, 1);
  assert.equal(history([m("user", "x"), m("assistant", "y"), m("user", "नमस्ते")], 18).length, 1, "bytes count, not letters");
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

test("what is summarized, and how", () => {
  const m = (role, n, more) => ({ role, content: "x".repeat(n), status: "done", ...more });
  const qa = (n) => [m("user", n), m("assistant", n)];
  const upTo = (messages, room) => messages.indexOf(summarizeUpTo(messages, room));
  assert.equal(upTo([...qa(10), m("user", 10)], 100), -1, "it fits");
  assert.equal(upTo([m("user", 200)], 100), -1, "nothing before the question");
  assert.equal(upTo([...qa(40), ...qa(20), m("user", 10)], 100), 1, "the last answer stays");
  assert.equal(upTo([...qa(40), ...qa(4), ...qa(4), m("user", 4)], 90), 1, "and short ones before it");
  assert.equal(upTo([...qa(30), ...qa(50), m("user", 10)], 100), 3, "unless it takes most of the room");
  assert.equal(upTo([m("user", 500), m("assistant", 5), m("user", 5)], 100), 1, "a pasted text");

  const long = [m("user", 500), m("assistant", 5), m("user", 5)];
  const request = summaryRequest(long, long[1], 100);
  assert.deepEqual(request.map((x) => x.role), ["user", "assistant", "user"]);
  assert.equal(request[0].content, `${"x".repeat(50)}…`);

  // the chat goes on from the summary, and roles take turns even if what follows it doesn't fit
  const after = [...qa(50), m("user", 3)];
  after[1].summary = "S";
  const began = [{ role: "user", content: `Sum up our chat so far. This is what I wrote:\n- ${"x".repeat(50)}` }, { role: "assistant", content: "S" }];
  assert.deepEqual(history(after, 1000), [...began, { role: "user", content: "xxx" }]);
  assert.deepEqual(history([...after.slice(0, 2), m("user", 90), m("assistant", 2), m("user", 1)], 110), [...began, { role: "user", content: "x" }]);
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
  const big = "y".repeat(5000);

  // too small a window for summaries: one call, without the oldest messages
  const small = await turn(undefined, big, [say("one")], 4096);
  await turn(small, "next", [say("two")], 4096);
  assert.deepEqual(asked.map((b) => b.messages.length), [2]);

  const chat = await turn(undefined, `first ${big}`, [say(big)]);
  await turn(chat, "second", [say("2")]);
  assert.equal(asked.length, 1); // 10 KB still fit
  await turn(chat, big, [say("FACTS", "9"), down]);
  assert.deepEqual(asked.map((b) => [b.web_search, b.max_tokens]), [[false, 512], [true, 2048]]);
  let all = await page(chat);
  assert.deepEqual(all.map((m) => [m.summary, m.summary_charged]).filter(([s]) => s), [["FACTS", "9"]]);
  assert.equal(all[1].summary, "FACTS");
  assert.equal(all.at(-1).status, "failed");

  // trying again doesn't pay for it again
  asked.length = 0;
  reply = [say(big)];
  await run(user, await ask(db, user, { chat, model }), { window: 8192 });
  assert.equal(asked.length, 1);
  assert.deepEqual(asked[0].messages.map((m) => m.content.slice(0, 6)), ["Sum up", "FACTS", "second", "2", "yyyyyy"]);
  // the page hears of it when it asks for the newest message only
  assert.deepEqual((await chatOf(db, user, chat, (await page(chat)).at(-1).id)).messages.map((m) => m.summary), ["FACTS", null]);

  // without a summary there's still an answer, and the next summary starts from the last one
  await turn(chat, `third ${big}`, [down, say("3")]);
  assert.equal((await page(chat)).at(-1).content, "3");
  await turn(chat, "fourth", [say("MORE FACTS"), say("4")]);
  assert.equal(asked[0].messages[1].content, "FACTS");
  assert.equal(asked[1].messages[1].content, "MORE FACTS");
  // what the person wrote is there word for word, its start at least
  assert.match(asked[1].messages[0].content, /\n- first y{294}…\n- second\n- y{300}…$/);
});
