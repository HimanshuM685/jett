"use client";
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useState } from "react";
import Markdown, { type Components } from "react-markdown";
import remarkGfm from "remark-gfm";
import type { Message, Source } from "@/lib/chats";
import { cited } from "@/lib/citations";
import { units } from "@/lib/config";
import { chatWindow, type Model } from "@/lib/models";
import { AddCredit, askModel, Composer, needsCredit } from "../../composer";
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
  const used = cited(answer, all.length);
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

export function Conversation({ chat, start, models, code, canSearch, low }: {
  chat: string; start: Message[]; models: Model[]; code: string; canSearch: boolean; low: string | null;
}) {
  const router = useRouter();
  const [messages, setMessages] = useState(start);
  const [error, setError] = useState("");
  const last = messages.at(-1);
  const waiting = last?.status === "pending";
  const from = last?.id ?? "0";
  const model = models.find((m) => m.id === last?.model);
  // Every message sends the chat again, so a long one costs more each time. But never more than the window:
  // the last answer may be from a model, or a time, with a larger one.
  const tokens = Math.min(Number(messages.findLast((m) => m.tokens !== null)?.tokens ?? 0), model ? chatWindow(model) : Infinity);
  const long = (messages.findLast((m) => m.role === "user")?.content.length ?? 0) > LONG;
  const next = model && tokens > 0 ? units(Math.ceil((tokens * Number(model.pricing.per_1k_tokens)) / 1000)) : null;

  const load = useCallback(async () => {
    // Only what can have changed: a long chat is megabytes.
    const r = await fetch(`/api/chats/${chat}?from=${from}`).catch(() => null);
    const now: Message[] | null = r?.ok ? (await r.json()).messages : null;
    // And what was summarized for this answer, further up.
    if (now) setMessages((all) => [
      ...all.filter((m) => Number(m.id) < Number(from)).map((m) => now.find((n) => n.id === m.id) ?? m),
      ...now.filter((m) => Number(m.id) >= Number(from)),
    ]);
    // An answer changes the credit shown. Otherwise: signed out, or the chat was deleted elsewhere.
    if (now ? now.at(-1)?.status !== "pending" : r?.status === 401 || r?.status === 404) router.refresh();
  }, [chat, from, router]);

  /** Asks the last question again, after a failed answer. */
  async function again() {
    const model = models.find((x) => x.id === last?.model && x.nodes > 0) ?? models.find((x) => x.nodes > 0);
    const r = await askModel({ chat, model: model?.id ?? last?.model ?? "" });
    setError(r.error ?? "");
    await load();
  }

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
              : m.status === "pending" ? <p className="thinking muted">{long ? "Reading a text this long can take many minutes. You can leave and come back." : "Waiting for an answer"}</p>
              : m.status === "failed" ? (
                <p className="error">{m.error} {m === last && needsCredit(m.error ?? "") && <AddCredit paid={again} />}</p>
              ) : <div className="prose"><Markdown remarkPlugins={[remarkGfm]} components={parts}>{m.content}</Markdown></div>}
            {m.cut_off && <p className="small muted">This answer was cut off at its length limit. Ask it to continue.</p>}
            {m.sources && <Sources of={m.sources} answer={m.content} />}
            {m.role === "assistant" && m.status !== "pending" && (
              <div className="small muted flex flex-wrap items-center gap-x-4 gap-y-2">
                {m.status === "done" ? <CopyButton text={m.content} /> : m === last && (
                  <button
                    type="button"
                    className="btn-quiet px-2.5 py-1 text-sm"
                    onClick={again}
                  >
                    Try again
                  </button>
                )}
                <span>{m.model}</span>
                {m.charged !== null && <span className="tabular-nums">{units(m.charged)} {code}{Number(m.search_fee) > 0 && ` (web search ${units(m.search_fee!)})`}</span>}
              </div>
            )}
            {m.summary && (
              <details className="small muted">
                <summary>
                  The model now reads a summary of everything up to here ({units(m.summary_charged ?? 0)} {code})
                </summary>
                <p className="whitespace-pre-wrap">{m.summary}</p>
              </details>
            )}
          </li>
        ))}
      </ol>
      <div className="reply">
        {error && <p role="alert" className="notice error">{error} {needsCredit(error) && <AddCredit paid={again} />}</p>}
        <Composer models={models} signedIn canSearch={canSearch} chat={chat} model={last?.model ?? undefined} low={low} busy={waiting} sent={load} />
        {next && (
          <p className="small muted text-center">
            Context: {tokens.toLocaleString("en")} of {chatWindow(model!).toLocaleString("en")} tokens. Your next message costs about {next} {code}.
          </p>
        )}
      </div>
    </>
  );
}
