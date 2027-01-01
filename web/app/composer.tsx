"use client";
import dynamic from "next/dynamic";
import { catchError } from "next/error";
import { useRouter } from "next/navigation";
import { useEffect, useEffectEvent, useState, useSyncExternalStore } from "react";
import type { Model } from "@/lib/models";

// Loaded when it opens: it brings the Stellar SDK.
const TopUpDialog = dynamic(() => import("./topup").then((m) => m.TopUpDialog), {
  ssr: false,
  loading: () => <span role="status" className="muted"> Opening…</span>,
});
/** Its file is gone after an update of the website, until the page is loaded again. */
const TopUpBoundary = catchError(() => (
  <span role="alert">
    {" "}The top-up box couldn&apos;t open. <button type="button" className="link" onClick={() => location.reload()}>Reload the page</button>
  </span>
));

const DRAFT = "jett:draft";
/** A question kept while its writer signs in (`send`: ask it on arrival) or adds credit. */
type Draft = { text: string; model: string; send: boolean };

function takeDraft(): Draft | null {
  try {
    const d = JSON.parse(sessionStorage.getItem(DRAFT) ?? "null");
    sessionStorage.removeItem(DRAFT);
    return d && typeof d.text === "string" ? d : null;
  } catch {
    return null;
  }
}
function keepDraft(d: Draft) {
  try {
    sessionStorage.setItem(DRAFT, JSON.stringify(d));
  } catch {} // storage is off: they type it again
}

const SEARCH = "jett:search";
let searchOff = false; // for browsers without storage
/** Whether to look questions up on the web. Stays as it was left: some people don't want theirs sent on. */
export function searchWanted(): boolean {
  try {
    return localStorage.getItem(SEARCH) !== "off" && !searchOff;
  } catch {
    return !searchOff;
  }
}
function setSearchWanted(on: boolean) {
  searchOff = !on;
  try {
    localStorage.setItem(SEARCH, on ? "on" : "off");
  } catch {}
  window.dispatchEvent(new Event(SEARCH));
}
function onSearchChange(run: () => void) {
  window.addEventListener(SEARCH, run);
  window.addEventListener("storage", run); // another tab
  return () => {
    window.removeEventListener(SEARCH, run);
    window.removeEventListener("storage", run);
  };
}

/** Asks `model`. Says why if it can't; the server decides, whatever the page shows. */
export async function askModel(q: { chat?: string; text?: string; model: string }): Promise<{ status: number; chat?: string; error?: string }> {
  try {
    const r = await fetch("/api/chats", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ ...q, search: searchWanted() }) });
    if (r.status === 413) return { status: 413, error: "That message is too long." }; // from the server in front
    return { status: r.status, ...(await r.json()) };
  } catch {
    return { status: 0, error: "Jett can't be reached right now. Try again in a minute." };
  }
}

export const needsCredit = (error: string) => /credit/i.test(error);

/** A link that opens the top-up box here. `paid` runs once credit is added. */
export function AddCredit({ paid, start = false }: { paid?: () => void; start?: boolean }) {
  const [open, setOpen] = useState(start);
  return (
    <>
      <button type="button" className="link" onClick={() => setOpen(true)}>Add credit</button>
      {open && (
        <TopUpBoundary>
          <TopUpDialog close={() => setOpen(false)} paid={() => { setOpen(false); paid?.(); }} />
        </TopUpBoundary>
      )}
    </>
  );
}

/** The prompt box. Without `chat`, a question starts a new chat. */
export function Composer({ models, signedIn, canSearch, chat, model: last, low, resume, busy, sent }: {
  models: Pick<Model, "id" | "nodes">[];
  signedIn: boolean;
  /** Web search is set up on this server. */
  canSearch: boolean;
  chat?: string;
  /** The model this chat used last. */
  model?: string;
  /** The credit left, when it's nearly gone. */
  low?: string | null;
  /** Pick up a question written before signing in. */
  resume?: boolean;
  /** An answer is on its way. */
  busy?: boolean;
  sent?: () => void;
}) {
  const router = useRouter();
  const [text, setText] = useState("");
  const online = models.filter((m) => m.nodes > 0);
  const [model, setModel] = useState((online.find((m) => m.id === last) ?? online[0] ?? models[0])?.id ?? "");
  const search = useSyncExternalStore(onSearchChange, searchWanted, () => true);
  const [error, setError] = useState("");
  const [sending, setSending] = useState(false);

  async function send(text: string, model: string) {
    const signIn = () => {
      keepDraft({ text, model, send: true });
      router.push("/signin?to=chats");
    };
    if (!signedIn) return signIn();
    setSending(true);
    setError("");
    const r = await askModel({ chat, text, model });
    if (r.status === 401) return signIn();
    if (!r.chat) {
      setError(r.error ?? "Something went wrong. Try again.");
      if (r.status === 402) keepDraft({ text, model, send: false });
      setSending(false);
      return;
    }
    takeDraft(); // kept when credit ran out, and asked now
    if (chat) {
      setText("");
      setSending(false);
      sent?.();
    } else {
      router.push(`/chats/${r.chat}`);
    }
    router.refresh(); // the list of chats
  }

  const pickUp = useEffectEvent(() => {
    const draft = takeDraft();
    if (!draft) return;
    const known = models.some((m) => m.id === draft.model) ? draft.model : model;
    setText(draft.text);
    setModel(known);
    if (draft.send) void send(draft.text, known);
  });
  useEffect(() => {
    if (!resume) return;
    const t = setTimeout(() => pickUp());
    return () => clearTimeout(t);
  }, [resume]);

  return (
    <div className="flex w-full flex-col items-center gap-2">
      <form
        className="composer glass"
        onSubmit={(e) => {
          e.preventDefault();
          if (text.trim() && !sending && !busy) void send(text.trim(), model);
        }}
      >
        <textarea
          rows={1}
          value={text}
          placeholder={chat ? "Reply" : "Ask anything"}
          aria-label="Message"
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            if (e.key !== "Enter" || e.shiftKey || e.nativeEvent.isComposing) return;
            e.preventDefault();
            e.currentTarget.form?.requestSubmit();
          }}
        />
        <div className="composer-bar">
          {models.length > 0 ? (
            <select className="field" aria-label="Model" value={model} onChange={(e) => setModel(e.target.value)}>
              {models.map((m) => (
                <option key={m.id} value={m.id} disabled={m.nodes === 0}>{m.nodes === 0 ? `${m.id} (offline)` : m.id}</option>
              ))}
            </select>
          ) : (
            <span className="error">The model list is not reachable right now.</span>
          )}
          {canSearch && (
            <label className="search-switch" title="Looks your question up on the web, through TinyFish">
              <input type="checkbox" role="switch" checked={search} onChange={(e) => setSearchWanted(e.target.checked)} />
              Web search
            </label>
          )}
          <button className="send" aria-label="Send" disabled={!text.trim() || !model || sending || busy}>
            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M12 19V5M5 12l7-7 7 7" /></svg>
          </button>
        </div>
      </form>
      {error && (
        <p role="alert" className="notice error">
          {error} {needsCredit(error) && <AddCredit start paid={() => void send(text.trim(), model)} />}
        </p>
      )}
      {low && !needsCredit(error) && (
        <p className="small muted">Your credit is low: {low}. <AddCredit paid={() => router.refresh()} /></p>
      )}
    </div>
  );
}
