import WebSocket from "ws";
import type { Config } from "./config.ts";

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Expected JSON object");
  return value as Record<string, unknown>;
}
function list(value: unknown): unknown[] {
  const a: unknown = typeof value === "string" ? JSON.parse(value) : value;
  if (!Array.isArray(a)) throw new Error("Expected JSON array");
  return a;
}
function str(value: unknown) {
  if (typeof value !== "string" || !value.trim()) throw new Error("Missing market identity");
  return value;
}
export function parseMarket(raw: unknown) {
  const m = object(raw);
  const outcomes = list(m.outcomes).map(str);
  const tokens = list(m.clobTokenIds).map(str);
  const sides = outcomes.map(s => s.toLowerCase());
  const yes = sides.findIndex(s => s === "yes" || s === "up");
  if (yes < 0 || outcomes.length !== 2 || tokens.length !== 2 || tokens[0] === tokens[1] ||
      sides[1-yes] !== (sides[yes] === "up" ? "down" : "no")) throw new Error("Unsupported outcomes");
  const end = Math.floor(Date.parse(str(m.endDate)) / 1000);
  if (!Number.isFinite(end) || typeof m.closed !== "boolean") throw new Error("Invalid market timing/status");
  let prices: unknown[];
  try { prices=list(m.outcomePrices ?? []); } catch { prices=[]; }
  return { slug: str(m.slug), question: str(m.question), cond: str(m.conditionId), end,
    outcomes, tokens, yes, token: tokens[yes], closed: m.closed, prices,
    uma: m.umaResolutionStatus,
    negRisk: m.negRisk === true,
    events: list(m.events ?? []).map(e => str(object(e).slug)),
    label: typeof m.groupItemTitle === "string" && m.groupItemTitle ? m.groupItemTitle : str(m.question) };
}
export type PMMarket = ReturnType<typeof parseMarket>;
export function resolution(m: PMMarket) {
  if (!m.closed || m.uma !== "resolved" || m.prices.length !== 2 ||
      !m.prices.every(p=>typeof p==="string" && /^(?:0(?:\.\d+)?|1(?:\.0+)?)$/.test(p))) return null;
  const [a,b] = m.prices;
  if (!((a === "1" && b === "0") || (a === "0" && b === "1"))) return "manual";
  return m.prices[m.yes] === "1" ? "yes" : "no";
}
export function parseEvent(raw: unknown) {
  const e = object(raw);
  return { slug: str(e.slug), name: str(e.title), markets: list(e.markets).map(parseMarket) };
}
// Gamma /events/slug/ and /markets/slug/, verified 2026-12-02: btc-updown-1d-1796144400 opens at noon ET.
export function dailySlugs(asset: string, now = new Date()) {
  if (!["BTC","ETH","SOL"].includes(asset)) throw new Error("Unsupported daily asset");
  const eastern = new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York",
    year: "numeric", month: "numeric", day: "numeric", hour: "numeric", hourCycle: "h23" });
  const parts = eastern.formatToParts(now);
  const n = (key: string) => Number(parts.find(p => p.type === key)?.value);
  return [0,1].map(offset => {
    const day = n("day") - Number(n("hour") < 12) + offset;
    const noonUtc = Date.UTC(n("year"), n("month")-1, day, 12);
    const easternHour = Number(eastern.formatToParts(noonUtc).find(p => p.type === "hour")?.value);
    const openTs = noonUtc / 1000 + (12 - easternHour) * 3600;
    return asset.toLowerCase() + "-updown-1d-" + openTs;
  });
}

function decimal(v: unknown) {
  if (!(typeof v === "number" || (typeof v === "string" && v.trim()))) throw new Error("Missing CLOB number");
  const n = Number(v);
  if (!Number.isFinite(n)) throw new Error("Invalid CLOB number");
  return n;
}
function bookTime(ts: unknown) {
  const time = decimal(ts);
  if (!Number.isSafeInteger(time) || time <= 0) throw new Error("Invalid CLOB timestamp");
  return time;
}
class OneSidedBook extends Error {}
function top(bid: number, ask: number, ts: unknown) {
  const time = bookTime(ts);
  if (bid <= 0 || ask >= 1) throw new OneSidedBook("Invalid CLOB book");
  if (bid > ask) throw new Error("Invalid CLOB book");
  return { bid, ask, mid: (bid+ask)/2, time, observedAt: Date.now() };
}
export function parseBook(raw: unknown) {
  const b = object(raw);
  function prices(rows: unknown) {
    return list(rows).map(object).filter(l => decimal(l.size) > 0).map(l => decimal(l.price));
  }
  const bids = prices(b.bids), asks = prices(b.asks);
  if (!bids.length || !asks.length) throw new OneSidedBook("CLOB book is one-sided");
  return top(Math.max(...bids), Math.min(...asks), b.timestamp);
}
export type Price = ReturnType<typeof parseBook>;
const clockSkewMs = 5000;
export function quality(p: Price, c: Pick<Config,"staleSecs"|"maxSpread">, now = Date.now()) {
  if (p.time > now+clockSkewMs || now < p.observedAt || now-p.observedAt > c.staleSecs*1000) return "stale or future price";
  if (p.ask - p.bid > c.maxSpread + Number.EPSILON) return "spread too wide";
  return null;
}
// PONG advances observedAt, but cannot postpone the independent REST check.
type Book = (Price | { time: number }) & { checkedAt?: number; rest?:Price; ws?:Price; blocked?:"checking"|"one-sided" };
function conflicts(a:Price,b:Price|undefined) {
  return b!==undefined && a.time===b.time && (a.bid!==b.bid || a.ask!==b.ask || a.mid!==b.mid);
}
export function updateBooks(cache: Map<string,Book>, raw: unknown, subscribed?: Set<string>) {
  for (const event of Array.isArray(raw) ? raw : [raw]) {
    const e = object(event);
    function update(id: unknown, parse: () => Price) {
      const token = str(id);
      if (subscribed && !subscribed.has(token)) return;
      const time = bookTime(e.timestamp);
      const previous = cache.get(token);
      if (time > Date.now()+clockSkewMs || (previous?.time ?? 0) > time) return;
      const rest=previous?.rest?.time===time ? previous.rest : undefined;
      try {
        const p=parse();
        if (previous?.time===time) {
          const baseline=previous.ws ?? rest;
          const replay=previous.blocked==="checking" && baseline?.time===time && !conflicts(p,baseline) && !conflicts(p,rest);
          if (replay || (previous.blocked==="one-sided" && (!rest || conflicts(p,rest)))) {
            // Stage WS evidence on the existing marker so the current REST check can corroborate it.
            previous.ws=p;return;
          }
        }
        if (conflicts(p,rest)) {
          cache.set(token,{time,rest,ws:p,checkedAt:previous?.checkedAt});return;
        }
        const unchanged=previous && "mid" in previous && previous.time===time && previous.bid===p.bid && previous.ask===p.ask;
        cache.set(token,{...p,rest,ws:p,checkedAt:unchanged ? previous.checkedAt ?? p.observedAt : p.observedAt});
      } catch (error) {
        if (error instanceof OneSidedBook) {
          cache.set(token,{time,rest,blocked:"one-sided",checkedAt:previous && !("mid" in previous) ? previous.checkedAt : undefined});return;
        }
        const invalid=previous && !("mid" in previous) ? {...previous,time,blocked:previous.time===time ? previous.blocked : undefined} : {time};
        cache.set(token,rest ? {...invalid,rest,ws:undefined} : invalid);
      }
    }
    if (e.event_type === "book") update(e.asset_id, () => parseBook(e));
    if (e.event_type === "price_change") {
      for (const row of list(e.price_changes).map(object))
        update(row.asset_id, () => top(decimal(row.best_bid), decimal(row.best_ask), e.timestamp));
    }
  }
}

export function heartbeat(ws: WebSocket) {
  let missing = 1;
  ws.send("PING");
  ws.on("message",data=>{if (data.toString()==="PONG") missing=0;});
  return setInterval(()=>{
    if (ws.readyState !== WebSocket.OPEN) return;
    if (missing >= 2) { ws.terminate(); return; }
    missing++; ws.send("PING");
  },5000);
}

export class Polymarket {
  onSource?:(slug:string,market?:PMMarket)=>void;
  private c: Config;
  private socket?: WebSocket;
  private reconnect?: NodeJS.Timeout;
  private ping?: NodeJS.Timeout;
  private backoff = 1000;
  private cache = new Map<string, Book>();
  private tokens = new Set<string>();
  private stopped = false;
  constructor(c: Config) { this.c = c; }
  private async get(url: string) {
    const host=new URL(url).host;
    const r = await fetch(url, {signal: AbortSignal.timeout(Math.ceil(this.c.loopSecs*1000)), redirect: "error"})
      .catch(()=>{throw new Error(host);});
    if (!r.ok) throw new Error(host+" HTTP "+r.status);
    return r.json().catch(()=>{throw new Error(host+" HTTP "+r.status);});
  }
  async market(slug: string) {
    this.onSource?.(slug);
    const raw=await this.get("https://gamma-api.polymarket.com/markets/slug/" + encodeURIComponent(slug));
    let m:PMMarket;
    try { m=parseMarket(raw); } catch (error) {this.onSource?.(slug);throw error;}
    this.onSource?.(slug,m);
    if (m.slug !== slug) throw new Error("Gamma market slug mismatch");
    return m;
  }
  async event(slug: string) {
    const e = parseEvent(await this.get("https://gamma-api.polymarket.com/events/slug/" + encodeURIComponent(slug)));
    for (const m of e.markets) this.onSource?.(m.slug,m);
    if (e.slug !== slug) throw new Error("Gamma event slug mismatch");
    return e;
  }
  private connect() {
    if (this.stopped || !this.tokens.size || this.socket || this.reconnect) return;
    const ws = new WebSocket("wss://ws-subscriptions-clob.polymarket.com/ws/market",{handshakeTimeout:20_000});
    this.socket = ws;
    ws.on("open", () => {
      ws.send(JSON.stringify({type:"market", assets_ids:[...this.tokens]}));
      this.ping = heartbeat(ws);
    });
    ws.on("message", data => {
      if (data.toString() === "PONG") {
        const observedAt=Date.now();
        for (const [token,b] of this.cache) if ("mid" in b && b.checkedAt!==undefined) this.cache.set(token,{...b,observedAt});
        return;
      }
      try { updateBooks(this.cache, JSON.parse(data.toString()),this.tokens); this.backoff = 1000; }
      catch { /* Malformed frames cannot supersede timestamped books. */ }
    });
    ws.on("error", () => ws.terminate());
    ws.on("close", () => {
      clearInterval(this.ping);
      this.socket = undefined;
      for (const [token,b] of this.cache) this.cache.set(token,{time:b.time,rest:b.rest,ws:b.ws,blocked:b.blocked});
      if (this.stopped || !this.tokens.size) return;
      this.reconnect = setTimeout(() => { this.reconnect = undefined; this.connect(); }, this.backoff);
      this.backoff = Math.min(this.c.loopSecs*1000, this.backoff*2);
    });
  }
  subscribe(tokens: string[]) {
    const next = new Set(tokens);
    for (const [operation, ids] of [["subscribe", tokens.filter(t => !this.tokens.has(t))],
      ["unsubscribe", [...this.tokens].filter(t => !next.has(t))]] as const) {
      if (ids.length && this.socket?.readyState === WebSocket.OPEN)
        this.socket.send(JSON.stringify({ operation, assets_ids: ids }));
    }
    for (const token of this.cache.keys()) if (!next.has(token)) this.cache.delete(token);
    this.tokens = next;
    this.connect();
  }
  async price(token: string):Promise<Price> {
    const live = this.cache.get(token);
    const now=Date.now();
    if (live?.checkedAt!==undefined) {
      if (now-live.checkedAt < this.c.staleSecs*500) {
        if ("mid" in live) return live;
        throw new Error("Waiting for next REST book check");
      }
      // Make a quiet book unavailable until REST validates it, including on fetch failure.
      this.cache.set(token,{time:live.time,rest:live.rest,ws:live.ws,blocked:live.blocked ?? "checking",checkedAt:now});
    } else if (live && !live.blocked) this.cache.set(token,{time:live.time,rest:live.rest,ws:live.ws,blocked:"checking"});
    const q = "?token_id=" + encodeURIComponent(token);
    const atRequest=this.cache.get(token);
    const book = await this.get("https://clob.polymarket.com/book"+q);
    if (object(book).asset_id !== token) throw new Error("CLOB asset mismatch");
    const time = bookTime(object(book).timestamp), latest = this.cache.get(token);
    if (time > Date.now()+clockSkewMs) throw new Error("stale or future price");
    const intervening=latest && latest!==atRequest && latest.time===time;
    const interveningQuote=intervening && "mid" in latest ? latest : undefined;
    if (latest && latest.time > time) {
      if ("mid" in latest && latest.checkedAt!==undefined) return latest;
      throw new Error("REST book predates invalidation");
    }
    const subscribed=this.tokens.has(token) || !!(atRequest && latest),checkedAt=latest?.checkedAt;
    const ws=latest?.ws?.time===time ? latest.ws : undefined;
    const blocked=latest?.time===time ? latest.blocked : undefined;
    let p:Price;
    try {p=parseBook(book);} catch (error) {
      if (error instanceof OneSidedBook) {
        if (subscribed) this.cache.set(token,{time,ws,checkedAt,blocked:"one-sided"});
        throw error;
      }
      if (interveningQuote) return interveningQuote;
      if (intervening) throw new Error("REST book predates invalidation");
      if (subscribed) this.cache.set(token,{time,ws,rest:latest?.rest?.time===time ? latest.rest : undefined,checkedAt,blocked});
      throw error;
    }
    if (intervening && !interveningQuote) throw new Error("REST book predates invalidation");
    if (conflicts(p,ws) || (blocked==="one-sided" && !ws)) {
      this.cache.set(token,{time,rest:p,ws,checkedAt,blocked});
      throw new Error("Book awaiting validation");
    }
    if (interveningQuote) {
      if (ws) this.cache.set(token,{...interveningQuote,rest:p});
      return interveningQuote;
    }
    if (subscribed) this.cache.set(token,{...p,rest:p,ws,checkedAt:checkedAt===undefined ? undefined : p.observedAt});
    return p;
  }
  cached(token:string) {
    const b=this.cache.get(token);
    if (!b || !("mid" in b) || (b.checkedAt!==undefined && Date.now()-b.checkedAt>=this.c.staleSecs*500))
      throw new Error("Book awaiting validation");
    const reason=quality(b,this.c);
    if (reason) throw new Error(reason);
    return b;
  }
  async usable(token: string, opening=false) {
    // New opening plans need a REST-backed cache entry before the next subscription sync.
    if (opening && !this.cache.has(token)) this.cache.set(token,{time:0});
    const p = await this.price(token);
    const reason = quality(p, this.c);
    if (reason) throw new Error(reason);
    return p;
  }
  close() {
    this.stopped = true;
    clearTimeout(this.reconnect); clearInterval(this.ping); this.socket?.terminate();
  }
}
