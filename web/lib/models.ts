import { config } from "./config";

export type Model = {
  id: string;
  context_length: number;
  max_output_tokens: number;
  pricing: { per_1k_tokens: string };
  nodes: number;
};

/** The coordinator's catalog with live node counts, or null if it can't be reached. */
export async function models(): Promise<Model[] | null> {
  try {
    const r = await fetch(`${config.coordinator()}/v1/models`, { cache: "no-store" });
    return r.ok ? (await r.json()).data : null;
  } catch {
    return null;
  }
}
