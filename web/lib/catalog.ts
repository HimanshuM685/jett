import { readFile } from "node:fs/promises";
import path from "node:path";
import { models, type Model } from "./models";

type CatalogEntry = {
  id?: unknown;
  context?: unknown;
  max_output_tokens?: unknown;
  price_per_1k_tokens?: unknown;
};

async function readFallbackCatalog(): Promise<Model[]> {
  const candidates = [
    process.env.JETT_CATALOG,
    path.resolve(process.cwd(), "../models.json"),
    "/jett/models.json",
    path.resolve(process.cwd(), "models.json"),
  ].filter((p): p is string => Boolean(p));

  for (const file of candidates) {
    try {
      const raw = JSON.parse(await readFile(file, "utf8")) as unknown;
      if (!Array.isArray(raw)) continue;
      const list = raw
        .map((entry): Model | null => {
          const item = entry as CatalogEntry;
          if (typeof item?.id !== "string") return null;
          const context_length = Number(item.context);
          const max_output_tokens = Number(item.max_output_tokens);
          const per1k = item.price_per_1k_tokens;
          if (!Number.isFinite(context_length) || !Number.isFinite(max_output_tokens) || per1k === undefined || per1k === null) {
            return null;
          }
          return {
            id: item.id,
            context_length,
            max_output_tokens,
            pricing: { per_1k_tokens: String(per1k) },
            nodes: 0,
          };
        })
        .filter((m): m is Model => m !== null);
      if (list.length > 0) return list;
    } catch {
      // try next candidate
    }
  }
  return [];
}

/**
 * Live catalog from the coordinator when reachable, falling back to models.json
 * so public pages (/ and /models) still display pricing and limits instead of breaking.
 */
export async function catalogModels(): Promise<{ list: Model[]; live: boolean }> {
  const live = await models();
  if (live !== null) return { list: live, live: true };
  return { list: await readFallbackCatalog(), live: false };
}
