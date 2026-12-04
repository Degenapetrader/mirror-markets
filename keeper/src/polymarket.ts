import WebSocket from "ws";
import type { Config } from "./config.ts";
import { log } from "./chain.ts";

class RequestFailed extends Error {}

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
  const slug=str(m.slug),question=m.question===null ? slug : str(m.question);
  return { slug, question, cond: str(m.conditionId), end,
    outcomes, tokens, yes, token: tokens[yes], closed: m.closed, prices,
    uma: m.umaResolutionStatus,
    negRisk: m.negRisk === true,
    events: list(m.events ?? []).map(e => str(object(e).slug)),
    label: typeof m.groupItemTitle === "string" && m.groupItemTitle ? m.groupItemTitle : question };
}
export type PMMarket = ReturnType<typeof parseMarket>;
function exactSide(m:PMMarket) {
  const [a,b]=m.prices;
  if (m.prices.length!==2 || !((a==="1" && b==="0") || (a==="0" && b==="1"))) return null;
  return m.prices[m.yes]==="1" ? "yes" : "no";
}
export function resolution(m: PMMarket) {
  if (!m.closed || m.uma !== "resolved" || m.prices.length !== 2 ||
      !m.prices.every(p=>typeof p==="string" && /^(?:0(?:\.\d+)?|1(?:\.0+)?)$/.test(p))) return null;
  return exactSide(m) ?? "manual";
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
type Observation = {time:number;bid:number|null;ask:number|null;observedAt:number};
export type Price = {time:number;bid:number;ask:number;mid:number;observedAt:number};

function observation(time:number,bid:number|null,ask:number|null):Observation {
  return {time,bid,ask,observedAt:Date.now()};
}
function level(value:unknown) {
  try {return decimal(value);} catch {return null;}
}
function bookObservation(raw:unknown) {
  const b=object(raw);
  function best(rows:unknown,select:(...prices:number[])=>number) {
    try {
      const prices=list(rows).map(object).filter(l=>decimal(l.size)>0).map(l=>decimal(l.price));
      return prices.length ? select(...prices) : null;
    } catch {return null;}
  }
  return observation(bookTime(b.timestamp),best(b.bids,Math.max),best(b.asks,Math.min));
}
function executable(o:Observation):Price|null {
  const {bid,ask}=o;
  if (bid===null || ask===null || bid<=0 || ask>=1 || bid>=ask) return null;
  return {...o,bid,ask,mid:(bid+ask)/2};
}
export function parseBook(raw:unknown) {
  const quote=executable(bookObservation(raw));
  if (!quote) throw new Error("Invalid CLOB book");
  return quote;
}
const clockSkewMs = 5000;
export function quality(p: Price, c: Pick<Config,"staleSecs"|"maxSpread">, now = Date.now()) {
  if (p.time > now+clockSkewMs || now < p.observedAt || now-p.observedAt > c.staleSecs*1000) return "stale or future price";
  if (p.ask - p.bid > c.maxSpread + Number.EPSILON) return "spread too wide";
  return null;
}
// PONG advances observedAt, but cannot postpone the independent REST check.
type Book = (Price | {time:number}) & {rest?:Observation;ws?:Observation;blockedThrough?:number;restFailed?:boolean;
  pending?:{count:number};checkedAt?:number};
function record(previous:Book|undefined,source:"rest"|"ws",o:Observation):Book {
  const last=previous?.[source];
  if (last && o.time<last.time) return previous!;
  const quote=executable(o),pending=previous?.pending;
  const conflict=[previous?.rest,previous?.ws].some(prior=>prior?.time===o.time && (prior.bid!==o.bid || prior.ask!==o.ask));
  const ambiguous=!quote || conflict || (source==="ws" && !!pending?.count);
  const blockedThrough=Math.max(previous?.blockedThrough ?? 0,ambiguous ? o.time : 0);
  if (previous && o.time<previous.time) return {...previous,[source]:o,blockedThrough};

  const failedReplay=source==="ws" && previous?.restFailed && o.time===previous.time;
  const eligible=quote && o.time>blockedThrough && !failedReplay;
  let checkedAt=previous?.checkedAt;
  if (source==="ws" && !pending?.count) {
    if (!eligible) {
      if (previous && "mid" in previous) checkedAt=undefined;
    } else if (checkedAt===undefined || last?.time!==o.time || last.bid!==o.bid || last.ask!==o.ask) checkedAt=o.observedAt;
  }
  return {...(eligible ? quote : {time:o.time}),rest:previous?.rest,ws:previous?.ws,[source]:o,blockedThrough,restFailed:failedReplay,pending,checkedAt};
}
export function updateBooks(cache: Map<string,Book>, raw: unknown, subscribed?: Set<string>) {
  for (const event of Array.isArray(raw) ? raw : [raw]) {
    try {
      const e=object(event),kind=str(e.event_type);
      if (kind!=="book" && kind!=="price_change") continue;
      const time=bookTime(e.timestamp);
      if (time>Date.now()+clockSkewMs) continue;
      function apply(token:string,o:Observation) {
        if (!subscribed || subscribed.has(token)) cache.set(token,record(cache.get(token),"ws",o));
      }
      if (kind==="book") apply(str(e.asset_id),bookObservation(e));
      else for (const item of list(e.price_changes)) {
        try {
          const row=object(item);
          apply(str(row.asset_id),observation(time,level(row.best_bid),level(row.best_ask)));
        } catch { log("clob_ws_row_skipped",{reason:"Malformed price_change row"}); }
      }
    } catch { log("clob_ws_event_skipped",{reason:"Malformed market event"}); }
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
  private async get(url: string,timeoutMs=Math.ceil(this.c.loopSecs*1000)) {
    const host=new URL(url).host;
    const r = await fetch(url, {signal: AbortSignal.timeout(timeoutMs), redirect: "error"})
      .catch(()=>{throw new RequestFailed(host);});
    if (!r.ok) throw new RequestFailed(host+" HTTP "+r.status);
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
  async finalResult(identity:{slug:string;cond:string;token:string},market?:PMMarket) {
    const {slug,cond,token}=identity;
    if (!market) {
      try { market=await this.market(slug); }
      catch (error) {
        log("settlement_source_error",{slug,source:"Gamma",reason:error instanceof RequestFailed ? error.message : "Invalid Gamma market response"});
        if (!(error instanceof RequestFailed)) return null;
      }
    }
    if (market && (market.slug!==slug || market.cond!==cond || market.token!==token)) {
      log("skip",{slug,reason:"Gamma settlement identity differs from registry"});return null;
    }
    if (market?.uma!=null && market.uma!=="" && market.uma!=="resolved") {
      log("skip",{slug,reason:"Waiting for UMA resolution"});return null;
    }
    const gamma=market ? resolution(market) : null;
    let raw:unknown;
    try { raw=await this.get("https://clob.polymarket.com/markets/"+encodeURIComponent(cond),Math.min(20_000,Math.ceil(this.c.loopSecs*1000))); }
    catch (error) {log("settlement_source_error",{slug,source:"CLOB",reason:String(error)});return gamma;}
    try {
      const clob=object(raw),tokens=list(clob.tokens).map(object);
      if (clob.condition_id!==cond || typeof clob.closed!=="boolean" || tokens.length!==2 ||
          new Set(tokens.map(t=>str(t.token_id))).size!==2 || !tokens.some(t=>t.token_id===token) ||
          !tokens.every(t=>typeof t.winner==="boolean")) throw new Error("Invalid CLOB settlement identity or tokens");
      const winners=tokens.filter(t=>t.winner===true);
      if (winners.length>1) throw new Error("Multiple CLOB winners");
      const side=clob.closed && winners.length===1 ? (winners[0].token_id===token ? "yes" : "no") : null;
      const reported=market?.closed ? exactSide(market) : null;
      if (market && ((clob.closed!==market.closed && (gamma || side)) ||
          (side && (gamma==="manual" || (reported && side!==reported))))) {
        log("skip",{slug,reason:"Gamma and CLOB settlement results disagree"});return null;
      }
      return market?.uma==="resolved" ? gamma : side;
    } catch {log("skip",{slug,reason:"Invalid CLOB settlement data"});return null;}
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
      for (const [token,b] of this.cache) this.cache.set(token,{time:b.time,rest:b.rest,ws:b.ws,blockedThrough:b.blockedThrough,restFailed:b.restFailed,pending:b.pending});
      if (this.stopped || !this.tokens.size) return;
      this.reconnect = setTimeout(() => { this.reconnect = undefined; this.connect(); }, this.backoff);
      this.backoff = Math.min(this.c.loopSecs*1000, this.backoff*2);
    });
  }
  subscribe(tokens: string[], retired: Iterable<string> = this.tokens) {
    const next = new Set(tokens);
    for (const [operation, ids] of [["subscribe", tokens.filter(t => !this.tokens.has(t))],
      ["unsubscribe", [...this.tokens].filter(t => !next.has(t))]] as const) {
      if (ids.length && this.socket?.readyState === WebSocket.OPEN)
        this.socket.send(JSON.stringify({ operation, assets_ids: ids }));
    }
    // Opening plans use REST before joining the subscription set.
    for (const token of retired) if (!next.has(token)) this.cache.delete(token);
    this.tokens = next;
    this.connect();
  }
  async price(token: string):Promise<Price> {
    const live=this.cache.get(token),now=Date.now();
    if (live?.checkedAt!==undefined && now-live.checkedAt<this.c.staleSecs*500) {
      if ("mid" in live && !live.pending?.count) return live;
      throw new Error("Waiting for next REST book check");
    }
    const pending=live?.pending ?? {count:0};
    pending.count++;
    this.cache.set(token,{time:live?.time ?? 0,rest:live?.rest,ws:live?.ws,blockedThrough:live?.blockedThrough,
      pending,checkedAt:live?.checkedAt===undefined ? undefined : now});
    try {
      const raw=await this.get("https://clob.polymarket.com/book?token_id="+encodeURIComponent(token));
      if (object(raw).asset_id!==token) throw new Error("CLOB asset mismatch");
      const o=bookObservation(raw),latest=this.cache.get(token);
      if (o.time>Date.now()+clockSkewMs) throw new Error("stale or future price");
      if (!latest || latest.pending!==pending) throw new Error("Book awaiting validation");
      const result=record(latest,"rest",o);
      this.cache.set(token,result);
      if (o.time<latest.time) throw new Error("REST book predates current observation");
      if (!("mid" in result) || pending.count>1) throw new Error("Book awaiting validation");
      return result;
    } catch (error) {
      const latest=this.cache.get(token);
      if (latest?.pending===pending) this.cache.set(token,{time:latest.time,rest:latest.rest,ws:latest.ws,
        blockedThrough:latest.blockedThrough,restFailed:true,pending,checkedAt:latest.checkedAt});
      throw error;
    } finally {pending.count--;}
  }
  cached(token:string) {
    const b=this.cache.get(token);
    if (!b || !("mid" in b) || b.pending?.count || (b.checkedAt!==undefined && Date.now()-b.checkedAt>=this.c.staleSecs*500))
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
