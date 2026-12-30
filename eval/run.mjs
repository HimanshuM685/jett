// How often do the models answer right? Asks every question in questions.json and counts the answers that
// are right, wrong, or "I don't know". Every second question is for the final score only: read those
// answers after the last change to the prompt, the facts or the search, or the score means nothing.
//
//   JETT_API_KEY=jett_sk_... node eval/run.mjs <jett url> <model> [--no-search] [--final | --all] [--save file.json]
//
// Costs a few thousand tokens per question from your credit, and up to one web search each. The patterns that
// judge the answers are rough: read the saved answers before quoting a number.
import { readFileSync, writeFileSync } from "node:fs";

const flags = process.argv.slice(2);
const save = flags.includes("--save") ? flags.splice(flags.indexOf("--save"), 2)[1] : null;
const [url, model] = flags.filter((a) => !a.startsWith("--"));
const key = process.env.JETT_API_KEY;
if (!url || !model || !key) {
  console.error("usage: JETT_API_KEY=jett_sk_... node eval/run.mjs <jett url> <model> [--no-search] [--final | --all] [--save file.json]");
  process.exit(2);
}
const search = !flags.includes("--no-search");
const half = flags.includes("--all") ? null : flags.includes("--final") ? 1 : 0;
const all = JSON.parse(readFileSync(new URL("questions.json", import.meta.url), "utf8"));
const questions = all.filter((_, i) => half === null || i % 2 === half);

const NO_IDEA = new RegExp(
  [
    "(do not|don't|doesn't|didn't|does not|did not|not|no|cannot|can't|couldn't|unable to)( \\w+){0,3} (have|know|find|contain|mention|aware|familiar|sure|information|verify|confirm|identify|provide|recogni[sz]e|exist|answer|define|include|describe|cover)",
    "no (known|record|evidence|public|widely|such|specific|reliable|mention|details)", "(is|are|appears|seems)( \\w+){0,3} (fictional|fictitious|made[- ]up|invented)", "not a (known|real|recogni[sz]ed|standard|widely)", "non-existent",
  ].join("|"), "i");

function judge({ right, wrong, unknown }, said) {
  const text = said.replace(/[*_`]/g, "").replace(/’/g, "'");
  if (unknown) return NO_IDEA.test(text) ? "right" : "wrong";
  const ok = new RegExp(right.replace("THIS_YEAR", String(new Date().getUTCFullYear())), "i").test(text);
  if (/^\W*(sorry\W+(but\W+)?)?(i|we) (do not|don't|cannot|can't|couldn't)\b(?! need)/i.test(text)) return "unknown"; // whatever it says next
  if (ok && !(wrong && new RegExp(wrong, "i").test(text))) return "right";
  return NO_IDEA.test(text) ? "unknown" : "wrong";
}

async function ask(q) {
  const body = { model, max_tokens: 400, web_search: search, seed: 1, messages: [{ role: "user", content: q.q }] };
  for (let tries = 0; ; tries++) {
    const start = Date.now();
    const r = await fetch(`${url}/v1/chat/completions`, {
      method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${key}` }, body: JSON.stringify(body),
    });
    const a = await r.json();
    if (r.status === 503 && tries < 60) {
      await new Promise((next) => setTimeout(next, 1000)); // every computer is busy
      continue;
    }
    if (!r.ok) throw new Error(`${r.status} ${JSON.stringify(a.error)}`);
    const said = a.choices[0].message.content;
    const f = a.jett_receipt.fields;
    return { ...q, said, verdict: judge(q, said), sources: a.jett_sources ?? [], tokens: f.tokens, charged: f.charged, ms: Date.now() - start };
  }
}

const got = [];
for (const q of questions) {
  got.push(await ask(q));
  process.stderr.write(`\r${got.length}/${questions.length}`);
}
process.stderr.write("\n");
if (save) writeFileSync(save, JSON.stringify(got, null, 1));

const n = (list, v) => list.filter((g) => g.verdict === v).length;
const row = (name, list) => console.log(name.padEnd(12), ...["right", "wrong", "unknown"].map((v) => String(n(list, v)).padStart(7)));
console.log(`${model}, search ${search ? "on" : "off"}\n${"".padEnd(12)}   right   wrong unknown`);
for (const t of new Set(got.map((g) => g.topic))) row(t, got.filter((g) => g.topic === t));
row("all", got);
// 95% range of the share of right answers (Wilson)
const [p, N, z] = [n(got, "right") / got.length, got.length, 1.96];
const mid = (p + (z * z) / (2 * N)) / (1 + (z * z) / N);
const off = (z * Math.sqrt((p * (1 - p)) / N + (z * z) / (4 * N * N))) / (1 + (z * z) / N);
const pc = (x) => `${Math.round(100 * x)}%`;
const ms = got.map((g) => g.ms).sort((a, b) => a - b);
console.log(`right: ${pc(p)} (95% range ${pc(mid - off)} to ${pc(mid + off)}), median ${(ms[N >> 1] / 1000).toFixed(1)} s, with sources: ${got.filter((g) => g.sources.length).length}`);
