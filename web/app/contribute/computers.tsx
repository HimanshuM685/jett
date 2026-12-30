"use client";
import { useRouter } from "next/navigation";
import { useEffect, useRef, useState, useTransition } from "react";
import { gigabytes, thousands, type Model } from "@/lib/models";
import type { ModelState } from "@/lib/nodes";
import type { Result } from "../actions";
import { Code } from "../ui";

export type Offer = Pick<Model, "id" | "context_length" | "download_bytes" | "memory_bytes">;

/** Keeps the page current. `busy`: something is on its way, so look more often. */
export function Live({ busy }: { busy: boolean }) {
  const router = useRouter();
  useEffect(() => {
    const t = setInterval(() => document.hidden || router.refresh(), busy ? 3000 : 30_000);
    return () => clearInterval(t);
  }, [busy, router]);
  return null;
}

/** What a picked model is doing. */
function progress(s: ModelState | undefined, online: boolean): string {
  if (!online) return "Starts when this computer is online";
  switch (s?.state) {
    case undefined: return "Telling the computer";
    case "waiting": return "Next in line";
    case "downloading": return `Downloading ${s.percent ?? 0}%`;
    case "starting": return "Loading";
    case "ready": return `Ready, for calls up to ${thousands(s.context ?? 0)} tokens`;
    case "failed": return s.error ?? "It couldn't start";
  }
}

function ModelRow({ m, on, disabled, state, online, change }: {
  m: Offer; on: boolean; disabled?: boolean; state?: ModelState; online?: boolean; change: (on: boolean) => void;
}) {
  const failed = online && state?.state === "failed";
  return (
    <li className="model-row">
      <label>
        <input type="checkbox" role="switch" className="switch" checked={on} disabled={disabled} onChange={(e) => change(e.target.checked)} />
        <span className="flex min-w-0 flex-col">
          <span className="mono wrap-anywhere">{m.id}</span>
          <span className="small muted">
            {gigabytes(m.download_bytes)} download. The longest calls, {thousands(m.context_length)} tokens, take {gigabytes(m.memory_bytes)} of memory.
          </span>
        </span>
      </label>
      {on && online !== undefined && (
        <span className={`small ${failed ? "error" : state?.state === "ready" && online ? "" : "muted"}`}>
          {progress(state, online)}
          {online && state?.state === "downloading" && <progress max={100} value={state.percent ?? 0} aria-label={`Download of ${m.id}`} />}
        </span>
      )}
    </li>
  );
}

/** The switches of one computer. Each change is saved right away. */
export function ModelSwitches({ offers, picked, report, online, save }: {
  offers: Offer[];
  picked: string[];
  report: ModelState[] | null;
  online: boolean;
  save: (models: string[]) => Promise<Result>;
}) {
  // What was clicked last, until the page has caught up with it.
  const [chosen, setChosen] = useState<string[] | null>(null);
  const [error, setError] = useState("");
  const [saving, start] = useTransition();
  const now = chosen ?? picked;
  const old = online && report === null; // it can't be told: see db/migrations/0007_node_models.sql
  const of = (id: string) => report?.find((r) => r.id === id);

  return (
    <div className="flex flex-col gap-3">
      <ul className="flex flex-col" aria-label="Models">
        {offers.map((m) => (
          <ModelRow
            key={m.id} m={m} on={now.includes(m.id)} disabled={saving || old} state={of(m.id)} online={old ? undefined : online}
            change={(on) => {
              const next = on ? [...now, m.id] : now.filter((id) => id !== m.id);
              setChosen(next);
              setError("");
              start(async () => {
                const r = await save(next).catch((): Result => ({ ok: false, error: "That wasn't saved. Try again." }));
                if (!r.ok) setError(r.error);
                setChosen(null);
              });
            }}
          />
        ))}
      </ul>
      {error && <p role="alert" className="error">{error}</p>}
      {old && (
        <div className="notice flex flex-col gap-3">
          <p>This computer runs an older version. To switch models here, update it in its jett-node folder:</p>
          <Code>git pull && ./start.sh</Code>
        </div>
      )}
      {!old && online && now.length === 0 && <p className="small muted">Pick at least one model to earn.</p>}
    </div>
  );
}

/** Makes a node token, shows the commands that use it once, and waits for the computer to connect. */
export function AddComputer({ create, coordinator, offers, online }: {
  create: (label: string, models: string[]) => Promise<Result>;
  coordinator: string;
  offers: Offer[];
  /** The first characters of each connected computer's token. */
  online: string[];
}) {
  const [label, setLabel] = useState("");
  // The first small one. The best model comes first in the list, but it needs more memory and time.
  const [models, setModels] = useState(() => [offers.find((m) => m.download_bytes < 2e9) ?? offers[0]].flatMap((m) => m?.id ?? []));
  const [r, setR] = useState<Result | null>(null);
  const [pending, start] = useTransition();
  const token = r?.ok ? r.value : undefined;
  const connected = token !== undefined && online.some((prefix) => token.startsWith(prefix));
  // The new computer's card appears above and pushes the commands down.
  const commands = useRef<HTMLDivElement>(null);
  useEffect(() => commands.current?.scrollIntoView({ block: "center" }), [token]);

  if (token) {
    return (
      <div ref={commands} className="flex min-w-0 flex-col gap-4">
        <p>Copy this into a terminal on that computer. It holds a secret token that we only show once.</p>
        <Code>{`git clone https://github.com/HimanshuM685/jett-node && cd jett-node
cat > .env <<'END'
JETT_COORDINATOR=${coordinator}
JETT_NODE_TOKEN=${token}
END
chmod 600 .env
./start.sh`}</Code>
        <p role="status" className="flex flex-wrap items-center gap-x-3 gap-y-1">
          <span className={connected ? "status on" : "status"}>{connected ? "Connected" : "Waiting for it to connect"}</span>
          <span className="small muted">
            {connected ? "It's downloading what you picked. Follow it under Your computers." : "The first start takes a few minutes. You can close this page once you've copied the commands."}
          </span>
        </p>
        <button type="button" className="btn-quiet self-start" onClick={() => setR(null)}>Add another</button>
      </div>
    );
  }
  return (
    <form
      className="flex min-w-0 flex-col gap-4"
      onSubmit={(e) => {
        e.preventDefault();
        start(async () => {
          setR(await create(label, models));
          setLabel("");
        });
      }}
    >
      <input className="field w-64 max-w-full" placeholder="Name it (optional)" aria-label="Name for this computer" value={label} onChange={(e) => setLabel(e.target.value)} />
      <fieldset>
        <legend className="small muted">Models it runs. You can change them any time. With less memory, it takes shorter calls.</legend>
        <ul className="flex flex-col">
          {offers.map((m) => (
            <ModelRow key={m.id} m={m} on={models.includes(m.id)} change={(on) => setModels(on ? [...models, m.id] : models.filter((id) => id !== m.id))} />
          ))}
        </ul>
      </fieldset>
      <button className="btn self-start" disabled={pending}>{pending ? "Adding…" : "Add this computer"}</button>
      {r && !r.ok && <p role="alert" className="error">{r.error}</p>}
    </form>
  );
}
