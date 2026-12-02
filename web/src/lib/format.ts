import { GAP_OK_PTS, GAP_WIDE_PTS } from "../config";

/** 0.6213 -> "62.1%" */
export function pct(p: number | null | undefined, digits = 1): string {
  return p == null || !Number.isFinite(p) ? "–" : `${(p * 100).toFixed(digits)}%`;
}

/** Pool minus Polymarket, in probability points. */
export function gapPts(pool: number | null, ref: number | null): number | null {
  return pool == null || ref == null ? null : (pool - ref) * 100;
}

/** -3.94 -> "−3.9 pts" (true minus sign) */
export function pts(g: number | null): string {
  if (g == null || !Number.isFinite(g)) return "–";
  const v = Math.abs(g) < 0.05 ? 0 : g;
  const sign = v > 0 ? "+" : v < 0 ? "−" : "";
  return `${sign}${Math.abs(v).toFixed(1)} pts`;
}

export type GapClass = "ok" | "drift" | "wide" | "neutral";

export function gapClass(g: number | null): GapClass {
  if (g == null) return "neutral";
  const a = Math.abs(g);
  return a < GAP_OK_PTS ? "ok" : a < GAP_WIDE_PTS ? "drift" : "wide";
}

export const GAP_WORD: Record<GapClass, string> = {
  ok: "In line",
  drift: "Drifting",
  wide: "Wide",
  neutral: "",
};

/** 1234.5 -> "1,234.50" */
export function usd(n: number | null | undefined, digits = 2): string {
  if (n == null || !Number.isFinite(n)) return "–";
  return n.toLocaleString("en-US", { minimumFractionDigits: digits, maximumFractionDigits: digits });
}

/** Raw 6-dp units -> "12.34" */
export function raw6(n: number, digits = 2): string {
  return usd(n / 1e6, digits);
}

export function shortKey(k: string): string {
  return k.length > 10 ? `${k.slice(0, 4)}…${k.slice(-4)}` : k;
}

/** Seconds until `endTs`: "5h 12m", "3d 4h", "12m"; "Ended" once past. */
export function timeLeft(endTs: number, now = Date.now() / 1000): string {
  const s = Math.floor(endTs - now);
  if (s <= 0) return "Ended";
  const d = Math.floor(s / 86400);
  const h = Math.floor((s % 86400) / 3600);
  const m = Math.floor((s % 3600) / 60);
  if (d > 0) return `${d}d ${h}h`;
  if (h > 0) return `${h}h ${m}m`;
  return m > 0 ? `${m}m` : "<1m";
}

/** "just now", "4 min ago", "2 h ago", "3 d ago" */
export function ago(ts: number | null, now = Date.now() / 1000): string {
  if (ts == null) return "pending";
  const s = Math.max(0, Math.floor(now - ts));
  if (s < 45) return "just now";
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  if (s < 86400) return `${Math.round(s / 3600)} h ago`;
  return `${Math.round(s / 86400)} d ago`;
}

export function clock(ts: number | null): string {
  if (ts == null) return "";
  return new Date(ts * 1000).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });
}

export function fullTime(ts: number | null): string {
  return ts == null ? "" : new Date(ts * 1000).toLocaleString();
}
