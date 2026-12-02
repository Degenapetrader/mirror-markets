import { useEffect, useState } from "react";
import { explorer, polymarketUrl } from "../config";
import { ago, clock, pct, timeLeft } from "../lib/format";
import type { AppData, MarketView } from "../lib/useAppData";
import type { BurnerWallet } from "../lib/useBurnerWallet";
import { FeedItem } from "./Feed";
import { TradePanel, type TradeResult } from "./TradePanel";
import {
  ExtLink,
  GapValue,
  PriceRail,
  RailLegend,
  StatusBadge,
  railTone,
  outcomeChip,
  settledText,
  statusHint,
} from "./ui";

function Watch({ trade, m, data }: { trade: TradeResult; m: MarketView; data: AppData }) {
  const response = data.feed
    .filter((e) => e.action?.m === m.pubkey && e.action.k === "trade" && (e.time ?? 0) >= trade.at - 5)
    .at(-1);
  const gapNow = m.gap;
  const since = data.updatedAt ? Math.max(0, Math.round((Date.now() - data.updatedAt) / 1000)) : null;
  return (
    <section className="watch" aria-live="polite" aria-labelledby="watch-h">
      <h3 id="watch-h">Watch the keeper</h3>
      <p>
        Your trade moved the pool from <span className="num">{pct(trade.poolBefore)}</span> to{" "}
        <span className="num">{pct(trade.poolAfter)}</span>
        {m.pm != null && (
          <>
            {" "}
            while Polymarket is at <span className="num">{pct(m.pm)}</span>
          </>
        )}
        . The keeper trades the pool back toward Polymarket when the gap is worth more than the 2% fee.
      </p>
      <div className="watch-now">
        <PriceRail pool={m.pool} pm={m.pm} tone={railTone(m.status, gapNow)} size="lg" />
        <p>
          Gap now <GapValue gap={gapNow} status={m.status} />
          <span className="muted"> {since != null ? `(checked ${since} s ago)` : ""}</span>
        </p>
      </div>
      {response ? (
        <p className="watch-done">
          The keeper rebalanced at {clock(response.time)}: pool {pct(response.action?.pool)} to{" "}
          {pct(response.action?.after ?? null)}.{" "}
          <ExtLink href={explorer.tx(response.sig)}>Keeper transaction</ExtLink>
        </p>
      ) : (
        <p className="muted">Watching for a keeper transaction on this market…</p>
      )}
    </section>
  );
}

function GroupContext({ m, data }: { m: MarketView; data: AppData }) {
  const g = data.groups.find((x) => x.pubkey === m.group);
  if (!g) return null;
  return (
    <section className="panel group-ctx" aria-labelledby="group-h">
      <div className="panel-head">
        <h2 id="group-h">All outcomes in “{g.name}”</h2>
      </div>
      <p className="gnote">
        The keeper scales Polymarket's prices so the outcomes add up to exactly 100%, then holds each pool at its
        scaled price.
      </p>
      <table className="legs-table">
        <thead>
          <tr>
            <th scope="col">Outcome</th>
            <th scope="col" className="num-cell">
              Polymarket (scaled)
            </th>
            <th scope="col" className="num-cell">
              Pool
            </th>
            <th scope="col" className="num-cell">
              Gap
            </th>
          </tr>
        </thead>
        <tbody>
          {g.legs.map((l) => (
            <tr key={l.pubkey} className={l.pubkey === m.pubkey ? "current" : undefined}>
              <th scope="row">
                <a href={`#/m/${l.pubkey}`}>{l.label || l.name}</a>
              </th>
              <td className="num-cell num">{pct(l.pm)}</td>
              <td className="num-cell num">{pct(l.pool)}</td>
              <td className="num-cell">
                <GapValue gap={l.gap} status={l.status} />
              </td>
            </tr>
          ))}
        </tbody>
        <tfoot>
          <tr>
            <th scope="row">Sum (target 100%)</th>
            <td className="num-cell num">{g.legs.every((l) => l.pm != null) ? "100.0%" : pct(null)}</td>
            <td className="num-cell num">{pct(g.poolSum)}</td>
            <td />
          </tr>
        </tfoot>
      </table>
    </section>
  );
}

export function MarketPage({ pubkey, data, burner }: { pubkey: string; data: AppData; burner: BurnerWallet }) {
  const m = data.byKey.get(pubkey);
  const [trade, setTrade] = useState<TradeResult | null>(null);
  useEffect(() => setTrade(null), [pubkey]);

  if (!m) {
    const loading = data.phase === "checking" || data.phase === "loading";
    return (
      <div className="page">
        <a className="back" href="#/">
          All markets
        </a>
        <div className="panel empty">
          <h1>{loading ? "Loading market…" : "Market not found"}</h1>
          {!loading && <p>This address isn't one of the keeper's markets. Pick one from the list instead.</p>}
        </div>
      </div>
    );
  }

  const actions = data.feed.filter(
    (e) => e.action?.m === m.pubkey || e.mirror?.m === m.pubkey || e.statuses.some((st) => st.m === m.pubkey),
  );
  const title = m.group && m.label ? m.label : m.name;
  const group = m.group ? data.groups.find((g) => g.pubkey === m.group) : undefined;

  return (
    <div className="page">
      <a className="back" href="#/">
        All markets
      </a>
      <div className="detail">
        <div className="detail-main">
          <header className="detail-head">
            {group && <p className="detail-group">{group.name}</p>}
            <h1>{title}</h1>
            <div className="mrow-meta">
              {!m.group && outcomeChip(m) && <span className="outcome">Prices for: {outcomeChip(m)}</span>}
              <StatusBadge status={m.status} settledText={settledText(m)} />
              <span className="muted num">
                {m.status === "settled" || m.endTs * 1000 < Date.now() ? "Ended" : `Ends in ${timeLeft(m.endTs, data.now)}`}
              </span>
            </div>
            <p className="muted detail-hint">{statusHint(m.status)}</p>
          </header>

          <section className="panel price-panel" aria-label="Prices">
            <div className="price-figs">
              <div>
                <span className="fig-label">Polymarket</span>
                <span className="fig num">{pct(m.pm)}</span>
              </div>
              <div>
                <span className="fig-label">Pool</span>
                <span className="fig num strong">{pct(m.pool)}</span>
              </div>
              <div>
                <span className="fig-label">Gap</span>
                <span className="fig">
                  <GapValue gap={m.gap} status={m.status} />
                </span>
              </div>
            </div>
            <PriceRail pool={m.pool} pm={m.pm} tone={railTone(m.status, m.gap)} size="lg" />
            <div className="price-foot">
              <RailLegend />
              <span className="row-links">
                {m.mirror && <ExtLink href={polymarketUrl(m.mirror.pm.slug)}>Polymarket market</ExtLink>}
                <ExtLink href={explorer.account(m.pubkey)}>Pool on Solana explorer</ExtLink>
              </span>
            </div>
            {data.pmStatus === "unavailable" && (
              <p className="notice">Polymarket prices are unavailable right now; the pool price is still live.</p>
            )}
            {!m.mirror && (
              <p className="notice">Looking up this market's Polymarket link from the chain…</p>
            )}
          </section>

          {trade && <Watch trade={trade} m={m} data={data} />}

          {group && <GroupContext m={m} data={data} />}

          <section className="panel" aria-labelledby="mk-feed-h">
            <div className="panel-head">
              <h2 id="mk-feed-h">Keeper actions on this market</h2>
            </div>
            {actions.length ? (
              <ol className="feed-list">
                {actions.map((e) => (
                  <FeedItem key={e.sig} e={e} byKey={data.byKey} now={data.now} only={m.pubkey} />
                ))}
              </ol>
            ) : (
              <p className="empty-small">
                No keeper actions on this market in its latest transactions
                {data.feed[0]?.time ? ` (last keeper action ${ago(data.feed[0].time, data.now)})` : ""}.
              </p>
            )}
          </section>
        </div>

        <aside className="detail-side">
          <TradePanel
            market={m}
            burner={burner}
            wallet={data.wallet}
            onTraded={(r) => {
              setTrade(r);
              void data.refreshAfterTrade(m.pubkey);
            }}
          />
        </aside>
      </div>
    </div>
  );
}
