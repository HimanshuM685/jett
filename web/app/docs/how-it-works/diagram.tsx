"use client";
import { useEffect, useId, useRef, useState } from "react";

type Flow = "all" | "key" | "x402" | "payout";
type Part = "caller" | "server" | "node" | "model" | "postgres" | "stellar";
type Edge = "request" | "job" | "infer" | "record" | "settle";
type Box = { x: number; y: number };
type Line = { path: string; x: number; y: number; rotate?: number };

const parts: { id: Part; badge: string; title: string; lines: string[] }[] = [
  { id: "caller", badge: "Who asks", title: "App or agent", lines: ["Sends a chat request, with", "an API key or a wallet"] },
  { id: "server", badge: "Jett server", title: "Coordinator + web app", lines: ["Prices, picks a node, counts", "tokens, charges, pays out"] },
  { id: "node", badge: "Contributor's computer", title: "jett-node", lines: ["Only dials out: no open", "ports, no wallet key"] },
  { id: "model", badge: "Contributor's computer", title: "Model server", lines: ["llama.cpp with small open", "models, not reachable outside"] },
  { id: "postgres", badge: "Records", title: "Postgres", lines: ["Credit, calls and earnings,", "who was online and when"] },
  { id: "stellar", badge: "Money", title: "Stellar", lines: ["Top-ups, paid calls, payouts:", "USDC anyone can check"] },
];
const edges: { id: Edge; label: string; flows: Flow[] }[] = [
  { id: "request", label: "HTTPS request", flows: ["key", "x402"] },
  { id: "job", label: "jobs", flows: ["key", "x402"] },
  { id: "infer", label: "runs the model", flows: ["key", "x402"] },
  { id: "record", label: "bookkeeping", flows: ["key", "x402", "payout"] },
  { id: "settle", label: "USDC payment", flows: ["x402", "payout"] },
];
const flows: [Flow, string][] = [["all", "Everything"], ["key", "Call with an API key"], ["x402", "Call paid by wallet"], ["payout", "Paying contributors"]];

const W = 236, H = 120;
// Both layouts draw the same parts and connections.
const wide: { size: string; boxes: Record<Part, Box>; lines: Record<Edge, Line> } = {
  size: "0 0 604 536",
  boxes: { caller: { x: 2, y: 2 }, model: { x: 366, y: 2 }, server: { x: 2, y: 208 }, node: { x: 366, y: 208 }, postgres: { x: 2, y: 414 }, stellar: { x: 366, y: 414 } },
  lines: {
    request: { path: "M120 122V206", x: 120, y: 161 },
    job: { path: "M238 255H364", x: 301, y: 255 },
    infer: { path: "M484 208V124", x: 484, y: 169 },
    record: { path: "M120 328V412", x: 120, y: 367 },
    settle: { path: "M238 305C330 320 270 474 364 474", x: 302, y: 392 },
  },
};
const narrow: typeof wide = {
  size: "0 0 300 1106",
  boxes: { caller: { x: 62, y: 2 }, server: { x: 62, y: 198 }, node: { x: 62, y: 394 }, model: { x: 62, y: 590 }, postgres: { x: 62, y: 786 }, stellar: { x: 62, y: 982 } },
  lines: {
    request: { path: "M180 122V196", x: 180, y: 157 },
    job: { path: "M180 318V392", x: 180, y: 353 },
    infer: { path: "M180 514V588", x: 180, y: 549 },
    record: { path: "M62 284H46V846H60", x: 46, y: 640, rotate: -90 },
    settle: { path: "M62 244H15V1042H60", x: 15, y: 420, rotate: -90 },
  },
};

/** The parts of Jett, with buttons that light up what one kind of call or payment touches. */
export function Diagram() {
  const [flow, setFlow] = useState<Flow>("all");
  const [small, setSmall] = useState(false);
  const box = useRef<HTMLElement>(null);
  const id = useId();

  useEffect(() => {
    if (!box.current) return;
    const o = new ResizeObserver(([e]) => setSmall(e.contentRect.width < 480));
    o.observe(box.current);
    return () => o.disconnect();
  }, []);

  const { size, boxes, lines } = small ? narrow : wide;
  return (
    <figure ref={box} className="diagram">
      <div role="group" aria-label="Highlight a flow" className="flex flex-wrap gap-2">
        {flows.map(([f, label]) => (
          <button key={f} type="button" aria-pressed={flow === f} className="btn-quiet px-3 py-1 text-sm" onClick={() => setFlow(f)}>{label}</button>
        ))}
      </div>
      <svg viewBox={size} className={small ? "max-w-sm" : undefined} role="img" aria-labelledby={`${id}t ${id}d`}>
        <title id={`${id}t`}>The parts of Jett and how they connect</title>
        <desc id={`${id}d`}>
          An app or agent sends a request to the Jett server. The server sends it as a job to jett-node on a contributor&apos;s computer, which runs
          it on the model server there. The server keeps its records in Postgres and moves USDC on Stellar.
        </desc>
        <defs>
          <marker id={`${id}a`} markerWidth="8" markerHeight="8" refX="7" refY="4" orient="auto"><path d="M1 1 7 4 1 7" fill="none" stroke="context-stroke" strokeWidth="1.5" /></marker>
        </defs>
        {edges.map((e) => {
          const l = lines[e.id];
          const w = e.label.length * 7.4 + 20;
          const active = flow !== "all" && e.flows.includes(flow);
          return (
            <g key={e.id} className="edge" data-dim={flow !== "all" && !active} data-active={active}>
              <path d={l.path} markerEnd={`url(#${id}a)`} />
              <g transform={`translate(${l.x} ${l.y}) rotate(${l.rotate ?? 0})`}>
                <rect x={-w / 2} y="-13" width={w} height="26" rx="13" />
                <text textAnchor="middle" dominantBaseline="central">{e.label}</text>
              </g>
            </g>
          );
        })}
        {parts.map((p) => (
          <g key={p.id} className="part" transform={`translate(${boxes[p.id].x} ${boxes[p.id].y})`}>
            <rect width={W} height={H} rx="16" />
            <text x="18" y="27" className="badge">{p.badge}</text>
            <text x="18" y="55" className="title">{p.title}</text>
            {p.lines.map((line, i) => <text key={line} x="18" y={81 + i * 21}>{line}</text>)}
          </g>
        ))}
      </svg>
    </figure>
  );
}
