import { explorer, polymarketUrl } from "../config";
import { pct, timeLeft } from "../lib/format";
import type { AppData, GroupView, MarketView } from "../lib/useAppData";
import { ExtLink, GapValue, PriceRail, RailLegend, StatusBadge, outcomeChip, railTone, settledText } from "./ui";

function Cells({ m, now }: { m: MarketView; now: number }) {
  return (
    <>
      <div className="mrow-rail">
        <PriceRail pool={m.pool} pm={m.pm} tone={railTone(m.status, m.gap)} />
      </div>
      <div className="cell num-cell c-pm">
        <span className="cell-label">Polymarket</span>
        <span className="num">{pct(m.pm)}</span>
      </div>
      <div className="cell num-cell c-pool">
        <span className="cell-label">Pool</span>
        <span className="num strong">{pct(m.pool)}</span>
      </div>
      <div className="cell num-cell c-gap">
        <span className="cell-label">Gap</span>
        <GapValue gap={m.gap} status={m.status} />
      </div>
      <div className="cell c-ends">
        <span className="cell-label">Ends</span>
        <span className="num">{timeLeft(m.endTs, now)}</span>
      </div>
    </>
  );
}

function Links({ m }: { m: MarketView }) {
  return (
    <span className="row-links">
      {m.mirror && <ExtLink href={polymarketUrl(m.mirror.pm.slug)}>Polymarket</ExtLink>}
      <ExtLink href={explorer.account(m.pubkey)}>Explorer</ExtLink>
    </span>
  );
}

function MarketRow({ m, now }: { m: MarketView; now: number }) {
  return (
    <li className="mrow">
      <div className="mrow-main">
        <a className="mrow-title" href={`#/m/${m.pubkey}`}>
          {m.name}
        </a>
        <div className="mrow-meta">
          {outcomeChip(m) && <span className="outcome">{outcomeChip(m)}</span>}
          <StatusBadge status={m.status} settledText={settledText(m)} />
          <Links m={m} />
        </div>
      </div>
      <Cells m={m} now={now} />
      <div className="mrow-cta">
        <a className="btn btn-small" href={`#/m/${m.pubkey}`}>
          {m.tradable ? "Trade" : "View"}
        </a>
      </div>
    </li>
  );
}

function GroupBlock({ g, now }: { g: GroupView; now: number }) {
  const winner = g.status === "settled" ? g.legs.find((l) => l.winner === "yes") : undefined;
  return (
    <li className="gblock">
      <div className="ghead">
        <div className="ghead-title">
          <h3>{g.name}</h3>
          <div className="mrow-meta">
            <span className="outcome">{g.legs.length} outcomes</span>
            <StatusBadge status={g.status} settledText={winner ? `Settled: ${winner.label || winner.name}` : undefined} />
            <ExtLink href={explorer.account(g.pubkey)}>Explorer</ExtLink>
          </div>
          <p className="gnote">Polymarket prices are scaled so the outcomes add up to 100%.</p>
        </div>
        <dl className="gsum">
          <div>
            <dt>Pool sum</dt>
            <dd className="num strong">{pct(g.poolSum)}</dd>
          </div>
          <div>
            <dt>Target</dt>
            <dd className="num">100.0%</dd>
          </div>
        </dl>
      </div>
      <ul className="glegs">
        {g.legs.map((l) => (
          <li className="mrow leg" key={l.pubkey}>
            <div className="mrow-main">
              <a className="mrow-title" href={`#/m/${l.pubkey}`}>
                {l.label || l.name}
              </a>
              <div className="mrow-meta">
                {l.status !== g.status && <StatusBadge status={l.status} settledText={settledText(l)} />}
                {l.mirror && <ExtLink href={polymarketUrl(l.mirror.pm.slug)}>Polymarket</ExtLink>}
              </div>
            </div>
            <Cells m={l} now={now} />
            <div className="mrow-cta">
              <a className="btn btn-small" href={`#/m/${l.pubkey}`}>
                {l.tradable ? "Trade" : "View"}
              </a>
            </div>
          </li>
        ))}
      </ul>
    </li>
  );
}

export function MarketList({ data }: { data: AppData }) {
  const { phase, singles, groups, now, pmStatus } = data;
  const count = singles.length + groups.reduce((s, g) => s + g.legs.length, 0);
  const empty = phase === "no-keeper" || (phase === "ready" && count === 0);
  return (
    <section className="panel markets" id="markets" aria-labelledby="markets-h">
      <div className="panel-head">
        <h2 id="markets-h">Markets</h2>
        <RailLegend />
      </div>
      {pmStatus === "unavailable" && (
        <p className="notice">Polymarket prices are unavailable right now, so only pool prices are shown.</p>
      )}
      {(phase === "checking" || phase === "loading") && <ListSkeleton />}
      {empty && (
        <div className="empty">
          <h3>The keeper hasn't opened its first markets yet</h3>
          <p>
            Each market the keeper copies from Polymarket shows up here, with Polymarket's price next to the pool's
            price and the gap between them. Your test wallet is already being set up, so you can trade as soon as the
            first one opens.
          </p>
        </div>
      )}
      {count > 0 && (
        <>
          <div className="mrow mrow-head" aria-hidden="true">
            <span>Polymarket vs pool</span>
            <span className="num-cell">Polymarket</span>
            <span className="num-cell">Pool</span>
            <span className="num-cell">Gap</span>
            <span className="num-cell">Ends</span>
            <span />
          </div>
          <ul className="mlist">
            {groups.map((g) => (
              <GroupBlock key={g.pubkey} g={g} now={now} />
            ))}
            {singles.map((m) => (
              <MarketRow key={m.pubkey} m={m} now={now} />
            ))}
          </ul>
        </>
      )}
    </section>
  );
}

function ListSkeleton() {
  return (
    <ul className="mlist" aria-busy="true" aria-label="Loading markets">
      {[0, 1, 2].map((i) => (
        <li className="mrow skeleton" key={i}>
          <span className="sk sk-title" />
          <span className="sk sk-rail" />
          <span className="sk sk-num" />
        </li>
      ))}
    </ul>
  );
}
