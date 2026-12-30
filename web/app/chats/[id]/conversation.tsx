"use client";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useState } from "react";
import Markdown, { type Components } from "react-markdown";
import remarkGfm from "remark-gfm";
import type { Message, Source } from "@/lib/chats";
import { units } from "@/lib/config";
import type { Model } from "@/lib/models";
import { askModel, Composer, needsCredit } from "../../composer";
import { CopyButton } from "../../ui";

// Answers come from strangers' computers. HTML in them is shown as text (react-markdown's default), and an
// image would tell its server who is reading, so only its description is shown.
const parts: Components = {
  img: ({ alt }) => <>{alt}</>,
  // react-markdown empties addresses that aren't web or mail ones
  a: ({ href, children }) => (href ? <a href={href} target="_blank" rel="noopener noreferrer nofollow">{children}</a> : <>{children}</>),
  table: ({ children }) => <div className="table-wrap"><table>{children}</table></div>,
};

/** A pasted book shows its beginning. Drawing all of it would make the page slow. */
const SHOWN = 5000;
/** Characters that take a computer more than a minute to read. */
const LONG = 200_000;

function Asked({ text }: { text: string }) {
  const [all, setAll] = useState(false);
  if (text.length <= SHOWN * 1.2) return text;
  return (
    <>
      {all ? text : `${text.slice(0, SHOWN)}…`}{" "}
      <button type="button" className="link small" aria-expanded={all} onClick={() => setAll(!all)}>
        {all ? "Show less" : `Show all ${text.length.toLocaleString("en")} characters`}
      </button>
    </>
  );
}

/** The pages an answer names, or all it was given if it names none. */
function Sources({ of: all, answer }: { of: Source[]; answer: string }) {
  const numbered = all.map((s, i) => ({ ...s, n: i + 1 }));
  // models write [1][2] or [1, 2]
  const used = new Set([...answer.matchAll(/\[(\d+(?:, ?\d+)*)\]/g)].flatMap((m) => m[1].split(",").map(Number)));
  const named = numbered.filter((s) => used.has(s.n));
  return (
    <div className="sources small">
      <h3 className="muted">Sources</h3>
      <ol>
        {(named.length ? named : numbered).map((s) => (
          <li key={s.n} value={s.n}>
            <a className="link" href={s.url} target="_blank" rel="noopener noreferrer nofollow">{s.title || s.url}</a>{" "}
            <span className="muted">{new URL(s.url).hostname.replace(/^www\./, "")}</span>
          </li>
        ))}
      </ol>
    </div>
  );
}

export function Conversation({ chat, start, models, code, canSearch }: {
  chat: string; start: Message[]; models: Model[]; code: string; canSearch: boolean;
}) {
  const router = useRouter();
  const [messages, setMessages] = useState(start);
  const [error, setError] = useState("");
  const last = messages.at(-1);
  const waiting = last?.status === "pending";
  const from = last?.id ?? "0";
  // Every message sends the whole chat again, so a long one costs more each time.
  const tokens = Number(messages.findLast((m) => m.tokens !== null)?.tokens ?? 0);
  const model = models.find((m) => m.id === last?.model);
  const long = messages.reduce((n, m) => n + m.content.length, 0) > LONG;
  const next = model && tokens > 0 ? units(Math.ceil((tokens * Number(model.pricing.per_1k_tokens)) / 1000)) : null;

  const load = useCallback(async () => {
    // Only what can have changed: a long chat is megabytes.
    const r = await fetch(`/api/chats/${chat}?from=${from}`).catch(() => null);
    const now: Message[] | null = r?.ok ? (await r.json()).messages : null;
    if (now) setMessages((all) => [...all.filter((m) => Number(m.id) < Number(from)), ...now]);
    // An answer changes the credit shown. Otherwise: signed out, or the chat was deleted elsewhere.
    if (now ? now.at(-1)?.status !== "pending" : r?.status === 401 || r?.status === 404) router.refresh();
  }, [chat, from, router]);

  useEffect(() => {
    if (!waiting) return;
    const t = setInterval(load, 1000);
    return () => clearInterval(t);
  }, [waiting, load, router]);

  // A new question goes to the bottom of the screen. Its answer grows from there, without moving the reader.
  useEffect(() => {
    window.scrollTo(0, document.body.scrollHeight); // in braces: some browsers return a promise, which React would call
  }, [messages.length]);

  return (
    <>
      <ol className="messages" aria-live="polite">
        {messages.map((m) => (
          <li key={m.id} className={m.role === "user" ? "asked" : "panel answer"}>
            <h2 className="sr-only">{m.role === "user" ? "You" : "Answer"}</h2>
            {m.role === "user" ? <Asked text={m.content} />
              : m.status === "pending" ? <p className="thinking muted">{long ? "Reading a chat this long can take many minutes. You can leave and come back." : "Waiting for an answer"}</p>
              : m.status === "failed" ? (
                <p className="error">{m.error} {needsCredit(m.error ?? "") && <Link className="link" href="/dashboard">Add credit</Link>}</p>
              ) : <div className="prose"><Markdown remarkPlugins={[remarkGfm]} components={parts}>{m.content}</Markdown></div>}
            {m.cut_off && <p className="small muted">This answer was cut off at its length limit. Ask it to continue.</p>}
            {m.sources && <Sources of={m.sources} answer={m.content} />}
            {m.role === "assistant" && m.status !== "pending" && (
              <div className="small muted flex flex-wrap items-center gap-x-4 gap-y-2">
                {m.status === "done" ? <CopyButton text={m.content} /> : m === last && (
                  <button
                    type="button"
                    className="btn-quiet px-2.5 py-1 text-sm"
                    onClick={async () => {
                      const model = models.find((x) => x.id === m.model && x.nodes > 0) ?? models.find((x) => x.nodes > 0);
                      const r = await askModel({ chat, model: model?.id ?? m.model ?? "" });
                      setError(r.error ?? "");
                      await load();
                    }}
                  >
                    Try again
                  </button>
                )}
                <span>{m.model}</span>
                {m.charged !== null && <span className="tabular-nums">{units(m.charged)} {code}{Number(m.search_fee) > 0 && ` (web search ${units(m.search_fee!)})`}</span>}
              </div>
            )}
          </li>
        ))}
      </ol>
      <div className="reply">
        {error && <p role="alert" className="notice error">{error}</p>}
        <Composer models={models} signedIn canSearch={canSearch} chat={chat} model={last?.model ?? undefined} busy={waiting} sent={load} />
        {next && (
          <p className="small muted text-center">
            This chat is {tokens.toLocaleString("en")} tokens long. Your next message costs about {next} {code}.
          </p>
        )}
      </div>
    </>
  );
}
