import type { ReactNode } from "react";
import { GAP_WORD, gapClass, pct, pts, type GapClass } from "../lib/format";
import type { MarketStatus } from "../lib/useAppData";

export function ExtLink({ href, children, className }: { href: string; children: ReactNode; className?: string }) {
  return (
    <a className={`ext ${className ?? ""}`} href={href} target="_blank" rel="noopener noreferrer">
      {children}
      <svg aria-hidden="true" viewBox="0 0 12 12" width="10" height="10">
        <path d="M4.5 2.5h5v5M9.5 2.5 3 9" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
      </svg>
      <span className="sr-only"> (opens in a new tab)</span>
    </a>
  );
}

export type RailTone = GapClass | "aligning" | "settled";

/**
 * The signature element: a 0–100% rail with Polymarket as a ring and the pool
 * as a solid dot; the line between them is the gap, coloured by size.
 */
export function PriceRail({
  pool,
  pm,
  tone,
  size = "sm",
  label,
}: {
  pool: number;
  pm: number | null;
  tone: RailTone;
  size?: "sm" | "lg";
  label?: string;
}) {
  const p = Math.min(Math.max(pool, 0), 1) * 100;
  const r = pm == null ? null : Math.min(Math.max(pm, 0), 1) * 100;
  const lo = r == null ? p : Math.min(p, r);
  const hi = r == null ? p : Math.max(p, r);
  const aria =
    label ??
    (r == null ? `Pool ${pct(pool)}; Polymarket price unavailable` : `Polymarket ${pct(pm)}, pool ${pct(pool)}`);
  return (
    <div className={`rail rail-${size} tone-${tone}`} role="img" aria-label={aria}>
      <span className="rail-track" />
      {size === "lg" && (
        <>
          <span className="rail-tick" style={{ left: "25%" }} />
          <span className="rail-tick" style={{ left: "50%" }} />
          <span className="rail-tick" style={{ left: "75%" }} />
        </>
      )}
      <span className="rail-tether" style={{ left: `${lo}%`, width: `${hi - lo}%` }} />
      {r != null && <span className="rail-mark rail-pm" style={{ left: `${r}%` }} />}
      <span className="rail-mark rail-pool" style={{ left: `${p}%` }} />
      {size === "lg" && (
        <span className="rail-scale" aria-hidden="true">
          <span>0%</span>
          <span>50%</span>
          <span>100%</span>
        </span>
      )}
    </div>
  );
}

export function railTone(status: MarketStatus, gap: number | null): RailTone {
  if (status === "settled") return "settled";
  // Opening states are in progress, not errors: neutral dashed tether.
  if (status === "aligning" || status === "opening") return "aligning";
  return gapClass(gap);
}

export function RailLegend() {
  return (
    <span className="legend">
      <span className="legend-item">
        <span className="legend-pm" aria-hidden="true" />
        Polymarket
      </span>
      <span className="legend-item">
        <span className="legend-pool" aria-hidden="true" />
        Pool
      </span>
    </span>
  );
}

export function GapValue({ gap, status }: { gap: number | null; status: MarketStatus }) {
  const tone = railTone(status, gap);
  const word =
    status === "aligning" ? "Aligning" : status === "opening" ? "Opening" : tone === "settled" ? "" : GAP_WORD[gapClass(gap)];
  return (
    <span className={`gap gap-${tone}`}>
      <span className="num">{status === "settled" ? "—" : pts(gap)}</span>
      {word && <span className="gap-word">{word}</span>}
    </span>
  );
}

const STATUS_TEXT: Record<MarketStatus, string> = {
  tracking: "Tracking",
  opening: "Opening: setting up",
  aligning: "Opening: aligning to Polymarket",
  waiting: "Waiting for result",
  settled: "Settled",
  manual: "Needs a manual result",
};

const STATUS_HINT: Record<MarketStatus, string> = {
  tracking: "The keeper holds this pool at Polymarket's live price.",
  opening: "The keeper is still creating and funding this market. Prices settle in once it is done.",
  aligning:
    "A new multi-outcome group opens at equal odds (a program rule). The keeper is moving each outcome to Polymarket's price before adding full liquidity.",
  waiting: "Trading has closed. The keeper settles the pool once Polymarket publishes the result.",
  settled: "Settled from Polymarket's result. Winning shares pay 1 mUSDC each.",
  manual: "Polymarket's result was not a clean yes or no (for example a 50/50 split), so a person will settle it.",
};

export function StatusBadge({ status, settledText }: { status: MarketStatus; settledText?: string }) {
  const text = status === "settled" && settledText ? settledText : STATUS_TEXT[status];
  return (
    <span className={`badge badge-${status}`} title={STATUS_HINT[status]}>
      <span className="badge-dot" aria-hidden="true" />
      {text}
    </span>
  );
}

export function statusHint(status: MarketStatus): string {
  return STATUS_HINT[status];
}

export function settledText(m: { winner: "yes" | "no" | null; yesName: string; noName: string }): string | undefined {
  return m.winner ? `Settled: ${m.winner === "yes" ? m.yesName : m.noName}` : undefined;
}

/** The outcome chip next to a title: the label unless the title already says it, else a named YES side (Up). */
export function outcomeChip(m: { name: string; label: string; yesName: string }): string | null {
  if (m.label && !m.name.toLowerCase().includes(m.label.toLowerCase())) return m.label;
  return m.yesName !== "Yes" ? m.yesName : null;
}
