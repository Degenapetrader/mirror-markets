/**
 * One polite poll loop for everything the page shows: at most one refresh
 * every POLL_MS, doubled after a 429 (up to POLL_MAX_MS), paused while the tab
 * is hidden. Each source fails on its own, so a Polymarket outage still
 * leaves pool prices on screen.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { PublicKey } from "@solana/web3.js";
import type { MarketAccount } from "@pm-amm/sdk";
import { CONFIG, POLL_MAX_MS, POLL_MS } from "../config";
import {
  checkDevnet,
  fetchGroups,
  fetchKeeperFeed,
  fetchKeeperMarkets,
  fetchMarket,
  fetchMidpoints,
  fetchPolymarketTitles,
  fetchWallet,
  findMirrorOnChain,
  isRateLimited,
  liveStatus,
  liveStatusRev,
  scanKeeperHistory,
  type FeedEntry,
  type GroupRow,
  type MarketRow,
  type PmTitle,
  type WalletSnapshot,
} from "./chain";
import { gapPts } from "./format";
import type { Mirror } from "./memo";
import { marketState } from "./pmMath";
import { knownMirrors, lookupMirror } from "./registry";

export type MarketStatus = "opening" | "aligning" | "tracking" | "waiting" | "settled" | "manual";

export interface MarketView {
  pubkey: string;
  account: MarketAccount;
  name: string;
  label: string;
  mirror: Mirror | null;
  group: string | null;
  endTs: number;
  /** Pool YES price (reserves rescaled to now). */
  pool: number;
  /**
   * The Polymarket price the keeper targets: the YES midpoint; for a group leg,
   * normalized over the group (leg midpoint / sum of the legs' midpoints).
   * Null when unavailable.
   */
  pm: number | null;
  /** Pool minus Polymarket, in points. */
  gap: number | null;
  status: MarketStatus;
  winner: "yes" | "no" | null;
  tradable: boolean;
  /** Polymarket's names for the YES / NO sides (e.g. "Up" / "Down"); "Yes" / "No" by default. */
  yesName: string;
  noName: string;
}

export interface GroupView {
  pubkey: string;
  name: string;
  legs: MarketView[];
  /** Sum of the legs' pool prices; the keeper holds it at 100%. */
  poolSum: number;
  status: MarketStatus;
  endTs: number;
}

export type Phase = "checking" | "blocked" | "no-keeper" | "loading" | "ready";

const RANK: Record<MarketStatus, number> = { tracking: 0, aligning: 0, opening: 0, manual: 1, waiting: 2, settled: 3 };

const TITLES_KEY = "pricekeeper.titles.v2";

function loadTitles(): Map<string, PmTitle> {
  try {
    const raw: unknown = JSON.parse(localStorage.getItem(TITLES_KEY) ?? "[]");
    return new Map(Array.isArray(raw) ? (raw as [string, PmTitle][]) : []);
  } catch {
    return new Map();
  }
}

function view(row: MarketRow, mids: Map<string, number>, titles: Map<string, PmTitle>, now: number): MarketView {
  const mirror = lookupMirror(row.pubkey);
  const st = marketState(row.account, now);
  const endTs = row.account.endTs.toNumber();
  const pm = mirror ? (mids.get(mirror.pm.token) ?? null) : null;
  const t = mirror ? titles.get(mirror.pm.slug) : undefined;
  const yesAt = mirror && t?.outcomes?.length === 2 ? (t.tokens?.indexOf(mirror.pm.token) ?? -1) : -1;
  // Latest status memo from the keeper wins over the build-time registry snapshot;
  // an on-chain resolved market is settled whatever the memos say.
  const keeperStatus = liveStatus(row.pubkey)?.status ?? mirror?.status;
  let status: MarketStatus = "tracking";
  if (row.account.resolved) status = "settled";
  else if (keeperStatus === "manual") status = "manual";
  else if (now >= endTs || keeperStatus === "settled") status = "waiting";
  else if (keeperStatus === "opening") status = "opening";
  else if (keeperStatus === "aligning") status = "aligning";
  return {
    pubkey: row.pubkey,
    account: row.account,
    name: (mirror && titles.get(mirror.pm.slug)?.question) || row.name,
    label: mirror?.label ?? "",
    mirror,
    group: row.group ?? mirror?.g ?? null,
    endTs,
    pool: st.price,
    pm,
    gap: status === "settled" ? null : gapPts(st.price, pm),
    status,
    winner: st.winner,
    tradable: !row.account.resolved && now < endTs,
    yesName: yesAt >= 0 && t?.outcomes ? t.outcomes[yesAt] : "Yes",
    noName: yesAt >= 0 && t?.outcomes ? t.outcomes[1 - yesAt] : "No",
  };
}

/** The Polymarket event title when every leg belongs to the same event. */
function groupTitle(legs: MarketView[], titles: Map<string, PmTitle>): string | null {
  const events = new Set(legs.map((l) => (l.mirror ? titles.get(l.mirror.pm.slug)?.event : null) ?? null));
  const [only] = [...events];
  return events.size === 1 && only ? only : null;
}

function groupStatus(legs: MarketView[], g: GroupRow | undefined): MarketStatus {
  if (g?.account.resolved || (legs.length > 0 && legs.every((l) => l.status === "settled"))) return "settled";
  if (legs.some((l) => l.status === "manual")) return "manual";
  if (legs.some((l) => l.status === "waiting")) return "waiting";
  if (legs.some((l) => l.status === "opening")) return "opening";
  if (legs.some((l) => l.status === "aligning")) return "aligning";
  return "tracking";
}

export function useAppData(owner: PublicKey | null) {
  const keeper = CONFIG.keeperWallet;
  const [phase, setPhase] = useState<Phase>(CONFIG.errors.length ? "blocked" : "checking");
  const [blockedReason, setBlockedReason] = useState<string | null>(CONFIG.errors[0] ?? null);
  const [rows, setRows] = useState<MarketRow[]>([]);
  const [groups, setGroups] = useState<GroupRow[]>([]);
  const [mids, setMids] = useState<Map<string, number>>(new Map());
  const [pmStatus, setPmStatus] = useState<"idle" | "ok" | "unavailable">("idle");
  const [feed, setFeed] = useState<FeedEntry[]>([]);
  const [feedLoaded, setFeedLoaded] = useState(false);
  const [wallet, setWallet] = useState<WalletSnapshot | null>(null);
  const [updatedAt, setUpdatedAt] = useState<number | null>(null);
  const [rateLimited, setRateLimited] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [mirrorTick, setMirrorTick] = useState(0);
  const [statusRev, setStatusRev] = useState(0);
  const historyRead = useRef(false);
  const [titles, setTitles] = useState<Map<string, PmTitle>>(loadTitles);
  const titlesRef = useRef(titles);
  titlesRef.current = titles;
  const titleTried = useRef(new Map<string, number>());
  const [now, setNow] = useState(() => Date.now() / 1000);

  const ownerRef = useRef(owner);
  ownerRef.current = owner;
  const rowsRef = useRef<MarketRow[]>([]);
  rowsRef.current = rows;
  const devnetOk = useRef(false);
  const missTimes = useRef(new Map<string, number>());

  // Re-render the clock-dependent bits (time left, ended) every 30 s.
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now() / 1000), 30_000);
    return () => clearInterval(t);
  }, []);

  const tick = useCallback(async (): Promise<boolean> => {
    let limited = false;
    let lastErr: string | null = null;
    const attempt = async <T,>(fn: () => Promise<T>): Promise<T | undefined> => {
      try {
        return await fn();
      } catch (e) {
        if (isRateLimited(e)) limited = true;
        else lastErr = e instanceof Error ? e.message : String(e);
        return undefined;
      }
    };
    const finish = () => {
      setUpdatedAt(Date.now());
      setNow(Date.now() / 1000);
      setRateLimited(limited);
      setError(lastErr);
      return limited;
    };

    // ---- Polymarket (another host): start at once with every token/slug already known,
    // then again for any learned during this refresh. Never waits on the chain.
    const pmDone: Promise<void>[] = [];
    const tickMids = new Map<string, number>();
    const pmAsked = new Set<string>();
    const askPolymarket = (mirrors: (Mirror | null | undefined)[]) => {
      const tokens = mirrors.map((m) => m?.pm.token).filter((t): t is string => !!t && !pmAsked.has(t));
      tokens.forEach((t) => pmAsked.add(t));
      if (tokens.length)
        pmDone.push(
          fetchMidpoints(tokens).then(
            (m) => {
              m.forEach((v, k) => tickMids.set(k, v));
              setMids(new Map(tickMids));
              setPmStatus("ok");
            },
            () => setPmStatus("unavailable"),
          ),
        );
      // Questions for new slugs: once each (cached), retried after 10 min if missing.
      const slugs = [
        ...new Set(mirrors.map((m) => m?.pm.slug).filter((s): s is string => !!s && !titlesRef.current.has(s))),
      ].filter((s) => Date.now() - (titleTried.current.get(s) ?? 0) > 10 * 60_000);
      slugs.forEach((s) => titleTried.current.set(s, Date.now()));
      if (slugs.length)
        pmDone.push(
          fetchPolymarketTitles(slugs).then(
            (found) => {
              if (!found.size) return;
              setTitles((prev) => {
                const next = new Map([...prev, ...found]);
                try {
                  localStorage.setItem(TITLES_KEY, JSON.stringify([...next].slice(-200)));
                } catch {
                  // storage blocked: memory only
                }
                return next;
              });
            },
            () => undefined,
          ),
        );
    };
    const rowMirrors = (rows: MarketRow[]) => rows.map((r) => lookupMirror(r.pubkey));
    // First refresh: all mirrors known so far (snapshot + chain memos cached in this browser).
    askPolymarket(rowsRef.current.length ? rowMirrors(rowsRef.current) : knownMirrors());

    // ---- Chain reads. The devnet check runs alongside the first reads; nothing is shown until it passes.
    const devnetP = devnetOk.current ? Promise.resolve(true) : attempt(checkDevnet);
    const marketsP = keeper ? attempt(() => fetchKeeperMarkets(keeper)) : Promise.resolve(undefined);
    // Status/mirror memos older than the feed window: one history read per page load.
    const historyP =
      keeper && !historyRead.current
        ? attempt(() => scanKeeperHistory(keeper).then(() => true))
        : Promise.resolve(undefined);
    const feedP = keeper ? attempt(() => fetchKeeperFeed(keeper)) : Promise.resolve(undefined);

    const ok = await devnetP;
    if (ok === false) {
      setPhase("blocked");
      setBlockedReason("Refusing to run: the configured RPC is not Solana devnet.");
      return false;
    }
    if (ok !== true) {
      // Not verified yet (one small call): retry at the normal pace, show nothing meanwhile.
      await Promise.allSettled([marketsP, historyP, feedP, ...pmDone]);
      finish();
      return false;
    }
    devnetOk.current = true;

    if (!keeper) {
      setPhase("no-keeper");
      const o = ownerRef.current;
      if (o) {
        const w = await attempt(() => fetchWallet(o, []));
        if (w) setWallet(w);
      }
      await Promise.allSettled(pmDone);
      return finish();
    }

    const marketRows = await marketsP;
    const current = marketRows ?? rowsRef.current;
    if (marketRows) {
      setRows(marketRows);
      setPhase("ready");
    } else setPhase((p) => (p === "ready" ? p : "loading"));
    askPolymarket(rowMirrors(current));

    // Groups and the wallet need the market list; both run in parallel.
    const groupKeys = [...new Set(current.map((r) => r.group).filter((g): g is string => !!g))];
    const o = ownerRef.current;
    const sideP = Promise.all([
      attempt(() => fetchGroups(groupKeys)).then((g) => g && setGroups(g)),
      o ? attempt(() => fetchWallet(o, current)).then((w) => w && setWallet(w)) : undefined,
    ]);

    // Feed and history land separately; each may carry status memos and map more markets
    // (mirror memos): show and price them as soon as each arrives, not next refresh.
    const learned = () => {
      setStatusRev(liveStatusRev());
      setMirrorTick((n) => n + 1);
      askPolymarket(rowMirrors(current));
    };
    await Promise.all([
      feedP.then((f) => {
        if (!f) return;
        setFeed(f);
        setFeedLoaded(true);
        learned();
      }),
      historyP.then((h) => {
        if (!h) return;
        historyRead.current = true;
        learned();
      }),
    ]);

    // Markets still unmapped (older than the history read): read their mirror memo, 1 per refresh.
    const unmapped = current.filter((r) => {
      if (lookupMirror(r.pubkey)) return false;
      const missAt = missTimes.current.get(r.pubkey);
      return !missAt || Date.now() - missAt > 5 * 60_000;
    });
    for (const r of unmapped.slice(0, 1)) {
      const m = await attempt(() => findMirrorOnChain(r.pubkey));
      if (m) {
        setMirrorTick((n) => n + 1);
        askPolymarket([m]);
      } else if (m === null) missTimes.current.set(r.pubkey, Date.now());
    }

    await sideP;
    await Promise.allSettled(pmDone);
    return finish();
  }, [keeper]);

  // The poll loop.
  useEffect(() => {
    if (CONFIG.errors.length) return;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let running = false;
    let delay = POLL_MS;
    let lastRun = 0;

    const loop = async () => {
      timer = null;
      if (stopped || document.visibilityState === "hidden") return;
      running = true;
      lastRun = Date.now();
      const limited = await tick();
      running = false;
      delay = limited ? Math.min(delay * 2, POLL_MAX_MS) : POLL_MS;
      if (!stopped) timer = setTimeout(loop, delay);
    };
    const onVisible = () => {
      if (document.visibilityState !== "visible" || timer || running || stopped) return;
      timer = setTimeout(loop, Math.max(0, lastRun + delay - Date.now()));
    };
    document.addEventListener("visibilitychange", onVisible);
    loop();
    return () => {
      stopped = true;
      if (timer) clearTimeout(timer);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [tick]);

  /** After a trade: re-read one market and the wallet (user-triggered, 2 calls). */
  const refreshAfterTrade = useCallback(async (pubkey: string) => {
    try {
      const acc = await fetchMarket(pubkey);
      if (acc) setRows((rs) => rs.map((r) => (r.pubkey === pubkey ? { ...r, account: acc } : r)));
      const o = ownerRef.current;
      if (o) setWallet(await fetchWallet(o, rowsRef.current));
      setNow(Date.now() / 1000);
    } catch (e) {
      if (!isRateLimited(e)) setError(e instanceof Error ? e.message : String(e));
    }
  }, []);

  /** Re-read the burner's balances now (e.g. right after it received fee SOL). */
  const refreshWallet = useCallback(async () => {
    const o = ownerRef.current;
    if (!o) return;
    try {
      setWallet(await fetchWallet(o, rowsRef.current));
    } catch (e) {
      if (!isRateLimited(e)) setError(e instanceof Error ? e.message : String(e));
    }
  }, []);

  const derived = useMemo(() => {
    void mirrorTick;
    void statusRev;
    const markets = rows.map((r) => view(r, mids, titles, now));
    const groupByKey = new Map(groups.map((g) => [g.pubkey, g]));
    const grouped = new Map<string, MarketView[]>();
    const singles: MarketView[] = [];
    for (const m of markets) {
      if (m.group) grouped.set(m.group, [...(grouped.get(m.group) ?? []), m]);
      else singles.push(m);
    }
    const groupViews: GroupView[] = [...grouped.entries()].map(([key, legs]) => {
      const g = groupByKey.get(key);
      const order = g ? g.account.legs.map((l) => l.toBase58()) : [];
      legs.sort((a, b) => {
        const ia = order.indexOf(a.pubkey);
        const ib = order.indexOf(b.pubkey);
        return (ia < 0 ? 99 : ia) - (ib < 0 ? 99 : ib);
      });
      // The keeper targets normalized Polymarket prices (leg / sum of legs), so the
      // group sums to exactly 100%; compare each leg with that, not the raw midpoint.
      const rawSum = legs.every((l) => l.pm != null) ? legs.reduce((s, l) => s + (l.pm ?? 0), 0) : 0;
      legs.forEach((l, i) => {
        const pm = rawSum > 0 && l.pm != null ? l.pm / rawSum : null;
        legs[i] = { ...l, pm, gap: l.status === "settled" ? null : gapPts(l.pool, pm) };
      });
      return {
        pubkey: key,
        name: groupTitle(legs, titles) ?? g?.name ?? legs[0]?.name ?? "Group",
        legs,
        poolSum: legs.reduce((s, l) => s + l.pool, 0),
        status: groupStatus(legs, g),
        endTs: g ? g.account.endTs.toNumber() : Math.max(...legs.map((l) => l.endTs)),
      };
    });
    const byRank = (a: { status: MarketStatus; endTs: number }, b: { status: MarketStatus; endTs: number }) =>
      RANK[a.status] - RANK[b.status] || a.endTs - b.endTs;
    singles.sort(byRank);
    groupViews.sort(byRank);
    const all = [...groupViews.flatMap((g) => g.legs), ...singles];
    return { markets: all, byKey: new Map(all.map((m) => [m.pubkey, m])), singles, groups: groupViews };
  }, [rows, groups, mids, titles, now, mirrorTick, statusRev]);

  return {
    phase,
    blockedReason,
    keeper,
    ...derived,
    pmStatus,
    feed,
    feedLoaded,
    wallet,
    updatedAt,
    rateLimited,
    error,
    now,
    refreshAfterTrade,
    refreshWallet,
  };
}

export type AppData = ReturnType<typeof useAppData>;
