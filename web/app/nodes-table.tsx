import type { CSSProperties, ReactNode } from "react";
import { units } from "@/lib/config";
import { duration, region, uptime, type NodeStatus } from "@/lib/nodes";

const ago = (d: Date | null) => (d ? (Date.now() - d.getTime()) / 1000 : 0);

/** One row per node, a card each on a phone. `who` heads the column that says whose or which node it is. */
export function NodesTable<N extends NodeStatus>({ nodes, code, who, name, action }: {
  nodes: N[];
  code: string;
  who: string;
  name: (n: N) => ReactNode;
  action?: (n: N) => ReactNode;
}) {
  return (
    <div className="panel table-wrap">
      <table className="cards">
        <thead>
          <tr>
            <th>Status</th><th>{who}</th><th>Region</th><th>Models</th><th>Running for</th>
            <th className="num">Uptime</th><th className="num">Downtime</th><th className="num">Calls</th><th className="num">Earned ({code})</th>
            {action && <th><span className="sr-only">Actions</span></th>}
          </tr>
        </thead>
        <tbody>
          {nodes.map((n, i) => {
            const up = Number(n.up_secs ?? 0);
            const window = Number(n.window_secs ?? 0);
            const seen = n.connected_at !== null; // a node that never connected has no history to show
            return (
              <tr key={n.id} className="row-enter" style={{ "--row-i": i } as CSSProperties}>
                <td data-label="Status">
                  <span className={n.online ? "status on" : "status"}>{n.online ? "Online" : seen ? "Offline" : "Waiting"}</span>
                </td>
                <td data-label={who}><span className="block max-w-44 wrap-anywhere whitespace-normal">{name(n)}</span></td>
                <td data-label="Region">{seen ? region(n.country) : "–"}</td>
                <td data-label="Models" className="small"><span>{n.models?.map((m) => <span key={m} className="block">{m}</span>) ?? "–"}</span></td>
                <td data-label="Running for">{n.online ? duration(ago(n.connected_at)) : seen ? <span className="muted">stopped {duration(ago(n.last_seen))} ago</span> : "–"}</td>
                <td data-label="Uptime" className="num">{seen ? uptime(up, window) : "–"}</td>
                <td data-label="Downtime" className="num">{!seen ? "–" : window - up < 1 ? "none" : duration(window - up)}</td>
                <td data-label="Calls" className="num">{Number(n.jobs ?? 0).toLocaleString("en")}</td>
                <td data-label="Earned" className="num">{units(n.earned ?? 0)}</td>
                {action && <td className="num">{action(n)}</td>}
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

export function Stats({ items }: { items: [label: string, value: string, unit?: string][] }) {
  return (
    <section className="grid grid-cols-1 gap-3 sm:grid-cols-3 sm:gap-5">
      {items.map(([label, value, unit], i) => (
        <div key={label} className="panel stat-card flex items-baseline justify-between gap-4 sm:block" style={{ "--row-i": i } as CSSProperties}>
          <p className="small muted">{label}</p>
          <p className="text-2xl font-semibold tabular-nums sm:text-3xl">{value} {unit && <span className="text-base text-muted">{unit}</span>}</p>
        </div>
      ))}
    </section>
  );
}
