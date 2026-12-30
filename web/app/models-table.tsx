import type { CSSProperties } from "react";
import { units } from "@/lib/config";
import type { Model } from "@/lib/models";

function perMillion(per1k: string): string {
  try {
    return units(BigInt(per1k) * BigInt(1000));
  } catch {
    return "–";
  }
}

export function ModelsTable({ list, code, live = true }: { list: Model[] | null; code: string; live?: boolean }) {
  if (!list || list.length === 0) {
    return (
      <p className="notice">
        We can&apos;t reach the coordinator right now, so prices and nodes aren&apos;t shown. Try again in a minute.
      </p>
    );
  }
  return (
    <div className="flex flex-col gap-4">
      {!live && (
        <p className="notice notice-warn">
          Coordinator is offline right now — showing catalog prices and limits from <code>models.json</code>. Live node counts are unavailable.
        </p>
      )}
      <div className="table-wrap">
        <table className="cards">
          <thead>
            <tr>
              <th>Model</th>
              <th className="num">{code} / 1K tokens</th>
              <th className="num">{code} / 1M tokens</th>
              <th className="num">Context</th>
              <th className="num">Max output</th>
              <th className="num">Nodes</th>
            </tr>
          </thead>
          <tbody>
            {list.map((m, i) => (
              <tr key={m.id} className="row-enter" style={{ "--row-i": i } as CSSProperties}>
                <td data-label="Model" className="mono">{m.id}</td>
                <td data-label={`${code} / 1K tokens`} className="num">{units(m.pricing.per_1k_tokens)}</td>
                <td data-label={`${code} / 1M tokens`} className="num">{perMillion(m.pricing.per_1k_tokens)}</td>
                <td data-label="Context" className="num">{m.context_length.toLocaleString("en")}</td>
                <td data-label="Max output" className="num">{m.max_output_tokens.toLocaleString("en")}</td>
                <td data-label="Nodes" className="num">
                  {!live ? (
                    <span className="status">offline</span>
                  ) : m.nodes > 0 ? (
                    <span className="status on">{m.nodes} online</span>
                  ) : (
                    <span className="status">none</span>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}
