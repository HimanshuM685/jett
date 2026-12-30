import { readFile } from "node:fs/promises";
import path from "node:path";
import { models, normalizeModel, type Model } from "./models";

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
      const list = raw.map(normalizeModel).filter((m): m is Model => m !== null);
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
