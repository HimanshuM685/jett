import { config } from "./config";

export type Model = {
  id: string;
  context_length: number;
  max_output_tokens: number;
  pricing: { per_1k_tokens: string };
  nodes: number;
  /** The longest call a computer that is online now takes. */
  context_online: number;
  download_bytes: number;
  /** Memory for one call of `context_length` tokens. Shorter ones need less. */
  memory_bytes: number;
};

/** The most tokens a chat on this website sends and gets back. A longer one costs more with every message. */
const CHAT_WINDOW = 20_480;
/** That, or what the computers online take if it's less. */
export const chatWindow = (m: Model) => Math.min(CHAT_WINDOW, m.context_length, m.context_online || Infinity);

/** 500000 -> "500K", 32768 -> "32K" */
export const thousands = (tokens: number) => `${Math.round(tokens % 1024 === 0 ? tokens / 1024 : tokens / 1000)}K`;
export const gigabytes = (bytes: number) => `${(bytes / 1e9).toFixed(1)} GB`;

/** A model as GET /v1/models or models.json has it. null: something it needs is missing. */
export function normalizeModel(raw: unknown): Model | null {
  if (!raw || typeof raw !== "object") return null;
  const item = raw as Record<string, unknown>;
  const pricing = item.pricing as Record<string, unknown> | undefined;
  const gguf = item.gguf as Record<string, unknown> | undefined;
  const number = (v: unknown) => (Number.isFinite(Number(v)) ? Number(v) : 0);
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
    nodes: number(item.nodes),
    context_online: number(item.context_online),
    download_bytes: number(item.download_bytes ?? gguf?.size),
    memory_bytes: number(item.memory_bytes ?? item.memory),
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
