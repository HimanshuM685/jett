"use client";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useState } from "react";
import Markdown, { type Components } from "react-markdown";
import remarkGfm from "remark-gfm";
import type { Message } from "@/lib/chats";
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

export function Conversation({ chat, start, models, code }: { chat: string; start: Message[]; models: Model[]; code: string }) {
  const router = useRouter();
  const [messages, setMessages] = useState(start);
  const [error, setError] = useState("");
  const last = messages.at(-1);
  const waiting = last?.status === "pending";

  const load = useCallback(async () => {
    const r = await fetch(`/api/chats/${chat}`).catch(() => null);
    const now: Message[] | null = r?.ok ? (await r.json()).messages : null;
    if (now) setMessages(now);
    // An answer changes the credit shown. Otherwise: signed out, or the chat was deleted elsewhere.
    if (now ? now.at(-1)?.status !== "pending" : r?.status === 401 || r?.status === 404) router.refresh();
  }, [chat, router]);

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
            {m.role === "user" ? m.content
              : m.status === "pending" ? <p className="thinking muted">Waiting for an answer</p>
              : m.status === "failed" ? (
                <p className="error">{m.error} {needsCredit(m.error ?? "") && <Link className="link" href="/dashboard">Add credit</Link>}</p>
              ) : <div className="prose"><Markdown remarkPlugins={[remarkGfm]} components={parts}>{m.content}</Markdown></div>}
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
                {m.charged !== null && <span className="tabular-nums">{units(m.charged)} {code}</span>}
              </div>
            )}
          </li>
        ))}
      </ol>
      <div className="reply">
        {error && <p role="alert" className="notice error">{error}</p>}
        <Composer models={models} signedIn chat={chat} model={last?.model ?? undefined} busy={waiting} sent={load} />
      </div>
    </>
  );
}
