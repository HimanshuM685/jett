import { units } from "@/lib/config";
import type { Model } from "@/lib/models";

export function ModelsTable({ list, code }: { list: Model[] | null; code: string }) {
  if (list === null) return <p className="notice">We can&apos;t reach the coordinator right now, so prices and nodes aren&apos;t shown. Try again in a minute.</p>;
  return (
    <div className="table-wrap">
      <table>
        <thead>
          <tr>
            <th>Model</th>
            <th className="num">{code} per 1,000 tokens</th>
            <th className="num">Context</th>
            <th className="num">Longest answer</th>
            <th className="num">Nodes online</th>
          </tr>
        </thead>
        <tbody>
          {list.map((m) => (
            <tr key={m.id}>
              <td className="mono">{m.id}</td>
              <td className="num">{units(m.pricing.per_1k_tokens)}</td>
              <td className="num">{m.context_length.toLocaleString()}</td>
              <td className="num">{m.max_output_tokens.toLocaleString()}</td>
              <td className="num">
                <span className={m.nodes > 0 ? "text-accent" : "text-muted"}>{m.nodes > 0 ? m.nodes : "none"}</span>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
