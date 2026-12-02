import { CONFIG, POLL_MS, explorer } from "../config";
import type { FeedEntry } from "../lib/chain";
import { ago, fullTime, pct } from "../lib/format";
import type { ActionKind } from "../lib/memo";
import type { AppData, MarketView } from "../lib/useAppData";
import { ExtLink } from "./ui";

const ACTION_TEXT: Record<ActionKind | "mirror", string> = {
  create: "Opened market",
  trade: "Rebalanced",
  settle: "Settled",
  claim: "Claimed",
  deposit: "Added liquidity",
  redeem: "Redeemed",
  mirror: "Linked to Polymarket",
};

function marketTitle(m: MarketView | undefined, fallback: string): string {
  if (!m) return fallback;
  return m.group && m.label ? `${m.label}: ${m.name}` : m.name;
}

export function FeedItem({
  e,
  byKey,
  now,
  showMarket = true,
}: {
  e: FeedEntry;
  byKey: Map<string, MarketView>;
  now: number;
  showMarket?: boolean;
}) {
  const a = e.action;
  const kind = a ? a.k : "mirror";
  const marketKey = a?.m ?? e.mirror?.m ?? "";
  const m = byKey.get(marketKey);
  return (
    <li className={`feed-item act-${kind}`}>
      <div className="feed-top">
        <span className="act">{ACTION_TEXT[kind]}</span>
        {e.failed && <span className="act-failed">Failed</span>}
        <time dateTime={e.time ? new Date(e.time * 1000).toISOString() : undefined} title={fullTime(e.time)}>
          {ago(e.time, now)}
        </time>
      </div>
      {showMarket && marketKey && (
        <a className="feed-market" href={`#/m/${marketKey}`}>
          {marketTitle(m, e.mirror?.label || `Market ${marketKey.slice(0, 4)}…${marketKey.slice(-4)}`)}
        </a>
      )}
      {a?.why && <p className="feed-why">{a.why}</p>}
      {a && (a.ref != null || a.pool != null) && (
        <dl className="feed-prices">
          <div>
            <dt>Polymarket</dt>
            <dd className="num">{pct(a.ref)}</dd>
          </div>
          <div>
            <dt>Pool</dt>
            <dd className="num">
              {pct(a.pool)}
              {a.after != null && a.after !== a.pool && (
                <>
                  <span className="arrow" aria-label="to">
                    {" "}
                    ›{" "}
                  </span>
                  {pct(a.after)}
                </>
              )}
            </dd>
          </div>
        </dl>
      )}
      <ExtLink className="feed-tx" href={explorer.tx(e.sig)}>
        Transaction
      </ExtLink>
    </li>
  );
}

export function ActivityFeed({ data }: { data: AppData }) {
  const { feed, feedLoaded, byKey, now, keeper, phase, rateLimited } = data;
  const last = feed[0]?.time ?? null;
  return (
    <section className="panel feed" id="activity" aria-labelledby="feed-h">
      <div className="panel-head">
        <h2 id="feed-h">Keeper activity</h2>
        {keeper && <ExtLink href={explorer.account(keeper.toBase58())}>Keeper wallet</ExtLink>}
      </div>
      <p className="feed-sub">
        {last
          ? `Last action ${ago(last, now)}. `
          : ""}
        Every keeper transaction carries a memo with its reason. Refreshes every {Math.round(POLL_MS / 1000)} s
        {rateLimited ? " (the public devnet RPC is busy, so it is slowing down)" : ""}.
      </p>
      {!CONFIG.keeperWallet || phase === "no-keeper" ? (
        <p className="empty-small">The keeper isn't live yet. Its transactions will appear here as they land.</p>
      ) : !feedLoaded ? (
        <ul className="feed-list" aria-busy="true" aria-label="Loading keeper activity">
          {[0, 1, 2].map((i) => (
            <li className="feed-item skeleton" key={i}>
              <span className="sk sk-title" />
              <span className="sk sk-num" />
            </li>
          ))}
        </ul>
      ) : feed.length === 0 ? (
        <p className="empty-small">No keeper transactions yet. Each one will show up here with its reason.</p>
      ) : (
        <ol className="feed-list">
          {feed.map((e) => (
            <FeedItem key={e.sig} e={e} byKey={byKey} now={now} />
          ))}
        </ol>
      )}
    </section>
  );
}
