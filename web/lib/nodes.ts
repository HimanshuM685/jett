/** A row of the node_status view (db/migrations/0005_node_sessions.sql). Postgres sends bigint as text. */
export type NodeStatus = {
  id: string;
  /** null until the node has connected once */
  online: boolean | null;
  models: string[] | null;
  country: string | null;
  connected_at: Date | null;
  last_seen: Date | null;
  up_secs: string | null;
  window_secs: string | null;
  jobs: string | null;
  earned: string | null;
};

/** What a computer says about a model it was told to run: ModelState in the coordinator's proto.rs. */
export type ModelState = {
  id: string;
  state: "waiting" | "downloading" | "starting" | "ready" | "failed";
  percent?: number;
  context?: number;
  error?: string;
};

const REGIONS = new Intl.DisplayNames("en", { type: "region", fallback: "none" });

/** "IN" -> "India" */
export function region(country: string | null): string {
  return (country && /^[A-Z]{2}$/.test(country) && REGIONS.of(country)) || "Unknown";
}

/** 93784 -> "1d 2h" */
export function duration(secs: number): string {
  const m = Math.floor(secs / 60);
  if (m < 1) return "under 1m";
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  return h < 24 ? `${h}h ${m % 60}m` : `${Math.floor(h / 24)}d ${h % 24}h`;
}

/** Share of the time up, rounded down so that a node that was ever away never shows 100%. */
export function uptime(up: number, window: number): string {
  const down = window - up;
  return down < 1 ? "100%" : `${(Math.floor((up / window) * 1000) / 10).toFixed(1)}%`;
}
