"use client";
import Link from "next/link";
import { useState, useSyncExternalStore } from "react";
import { curlFor } from "./call";
import { Code } from "./ui";

function greetingFor(name: string): string {
  const h = new Date().getHours();
  const you = name && `, ${name}`;
  if (h >= 5 && h < 12) return `Good morning${you}`;
  if (h >= 12 && h < 17) return `Good afternoon${you}`;
  if (h >= 17 && h < 22) return `Good evening${you}`;
  return `Still up${you}?`;
}
function everyMinute(tick: () => void) {
  const t = setInterval(tick, 60_000);
  return () => clearInterval(t);
}

/** Uses the visitor's clock, which the server does not know. */
export function Greeting({ name }: { name: string }) {
  return useSyncExternalStore(everyMinute, () => greetingFor(name), () => (name ? `Hello, ${name}` : "Hello"));
}

/** Turns a prompt into the request that runs it. The page has no key to send it with itself. */
export function Composer({ api, models, signedIn }: { api: string; models: string[]; signedIn: boolean }) {
  const [prompt, setPrompt] = useState("");
  const [model, setModel] = useState(models[0] ?? "<model>");
  const [asked, setAsked] = useState("");
  return (
    <>
      <form
        className="composer glass"
        onSubmit={(e) => {
          e.preventDefault();
          setAsked(prompt.trim());
        }}
      >
        <textarea
          rows={1}
          value={prompt}
          placeholder="Write a prompt, get the API call"
          aria-label="Prompt"
          onChange={(e) => setPrompt(e.target.value)}
          onKeyDown={(e) => {
            if (e.key !== "Enter" || e.shiftKey || e.nativeEvent.isComposing) return;
            e.preventDefault();
            if (prompt.trim()) e.currentTarget.form?.requestSubmit();
          }}
        />
        <div className="composer-bar">
          {models.length > 0 ? (
            <select className="field" aria-label="Model" value={model} onChange={(e) => setModel(e.target.value)}>
              {models.map((m) => <option key={m}>{m}</option>)}
            </select>
          ) : (
            <span className="error">The model list is not reachable right now.</span>
          )}
          <button className="send" aria-label="Get the API call" disabled={!prompt.trim()}>
            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M12 19V5M5 12l7-7 7 7" /></svg>
          </button>
        </div>
      </form>
      {asked && (
        <section className="panel flex w-full max-w-[720px] flex-col gap-4" aria-label="Your API call">
          <Code>{curlFor(api, model, asked)}</Code>
          <p className="small muted">
            Run it in a terminal, with your API key in <code>JETT_API_KEY</code>.{" "}
            <Link className="link" href={signedIn ? "/dashboard" : "/signin"}>{signedIn ? "Create a key" : "Sign in to get a key"}</Link>
          </p>
        </section>
      )}
    </>
  );
}
