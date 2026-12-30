import { config } from "./config";

export type Model = {
  id: string;
  context_length: number;
  max_output_tokens: number;
  pricing: { per_1k_tokens: string };
  nodes: number;
};

function normalizeModel(raw: unknown): Model | null {
  if (!raw || typeof raw !== "object") return null;
  const item = raw as Record<string, unknown>;
  const pricing = item.pricing as Record<string, unknown> | undefined;
  const id = typeof item.id === "string" ? item.id : null;
  const context_length = Number(item.context_length ?? item.context);
  const max_output_tokens = Number(item.max_output_tokens);
  const per1k = pricing?.per_1k_tokens ?? item.price_per_1k_tokens;
  if (!id || !Number.isFinite(context_length) || !Number.isFinite(max_output_tokens) || per1k === undefined || per1k === null) {
    return null;
  }
  return {
    id,
    context_length,
    max_output_tokens,
    pricing: { per_1k_tokens: String(per1k) },
    nodes: Number.isFinite(Number(item.nodes)) ? Number(item.nodes) : 0,
  };
}

/** The coordinator's catalog with live node counts, or null if it can't be reached or returns invalid data. */
export async function models(): Promise<Model[] | null> {
  try {
    const r = await fetch(`${config.coordinator()}/v1/models`, {
      cache: "no-store",
      signal: AbortSignal.timeout(3000),
    });
    if (!r.ok) return null;
    const body = (await r.json()) as { data?: unknown };
    if (!Array.isArray(body?.data)) return null;
    const list = body.data.map(normalizeModel).filter((m): m is Model => m !== null);
    return list;
  } catch {
    return null;
  }
}
