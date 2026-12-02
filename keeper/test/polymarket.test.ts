import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { heartbeat, dailySlugs, parseEvent, parseMarket, resolution, parseBook, quality, updateBooks, Polymarket, type Price } from "../src/polymarket.ts";
import { EventEmitter } from "node:events";
import WebSocket from "ws";
import https from "node:https";
import { config } from "../src/config.ts";

const fixture = (name:string) => JSON.parse(readFileSync(new URL("./fixtures/"+name+".json",import.meta.url),"utf8"));
const event = fixture("event"), book = fixture("book");
test("Gamma JSON strings and arrays preserve YES token, condition and group label",()=>{
  const e = parseEvent(event);
  assert.equal(e.markets[0].label,"Team A"); assert.deepEqual(e.markets[0].events,[e.slug]);
  assert.equal(e.markets[0].cond,"fixture-cond-a"); assert.equal(e.markets[0].negRisk,true);
  assert.equal(e.markets[1].token,"202"); assert.equal(resolution(e.markets[1]),"yes");
  const up = parseMarket({...event.markets[0],outcomes:["Down","Up"],closed:true,umaResolutionStatus:"resolved",outcomePrices:["1","0"]});
  assert.equal(up.token,"102"); assert.equal(resolution(up),"no");
});
test("only a closed exact string vector with resolved UMA when supplied is final",()=>{
  const m = event.markets[0];
  for (const prices of [undefined,"invalid",{},[],[1,0],["bad","0"],["1","0","0"]])
    assert.equal(resolution(parseMarket({...m,closed:true,umaResolutionStatus:"resolved",outcomePrices:prices})),null);
  for (const prices of [["0.5","0.5"],["1.0","0"],["0","0"]])
    assert.equal(resolution(parseMarket({...m,closed:true,umaResolutionStatus:"resolved",outcomePrices:prices})),"manual");
  for (const uma of ["proposed","disputed","",null]) assert.equal(resolution(parseMarket({...m,closed:true,
    outcomePrices:["1","0"],umaResolutionStatus:uma})),null);
  assert.equal(resolution(parseMarket({...m,outcomePrices:["1","0"]})),null);
  for (const [prices,result] of [[["1","0"],"yes"],[["0","1"],"no"]] as const)
    assert.equal(resolution(parseMarket({...m,closed:true,umaResolutionStatus:"resolved",outcomePrices:JSON.stringify(prices)})),result);
  assert.equal(resolution(parseMarket({...m,closed:true,closedTime:"2020-01-01T00:00:00Z",outcomePrices:["1","0"]})),null);
});
test("two unanswered heartbeats terminate the socket; PONG resets the deadline",t=>{
  t.mock.timers.enable({apis:["setInterval"]});
  let pings=0, terminated=0;
  const ws=Object.assign(new EventEmitter(),{readyState:WebSocket.OPEN,send:()=>pings++,terminate:()=>terminated++});
  const timer=heartbeat(ws as unknown as WebSocket);
  t.mock.timers.tick(5000); assert.equal(pings,2); ws.emit("message","PONG");
  t.mock.timers.tick(5000); t.mock.timers.tick(5000); assert.equal(terminated,0);
  t.mock.timers.tick(5000); assert.equal(terminated,1); clearInterval(timer);
});
test("the WebSocket handshake has a 20 second request timeout",t=>{
  const pm=new Polymarket(config({}));
  let timeout;
  t.mock.method(https,"request",(options:{timeout:number})=>{
    timeout=options.timeout; throw new Error("intercepted handshake");
  });
  assert.throws(()=>pm.subscribe(["101"]),/intercepted handshake/);
  assert.equal(timeout,20_000);
});
test("boundary bid or ask invalidates the book until a fresh two-sided update",()=>{
  const cache=new Map<string,Price>(), time=Number(book.timestamp);
  for (const [bid,ask] of [["0","0.01"],["0.99","1"]]) {
    const invalid={...book,timestamp:time+1,bids:[{price:bid,size:"1"}],asks:[{price:ask,size:"1"}]};
    assert.throws(()=>parseBook(invalid),/Invalid CLOB book/);
    updateBooks(cache,book);
    updateBooks(cache,{event_type:"price_change",timestamp:time+1,price_changes:[{asset_id:"101",best_bid:bid,best_ask:ask}]});
    updateBooks(cache,book); assert.deepEqual(cache.get("101"),{time:time+1});
    updateBooks(cache,{...book,timestamp:time+2}); assert.equal(cache.get("101")?.mid,.59); cache.clear();
  }
});
test("daily slugs use the current and next Eastern noon opening timestamps",()=>{
  const winter = new Date("2026-12-02T12:00:00Z");
  assert.deepEqual(dailySlugs("BTC",winter),["btc-updown-1d-1796144400","btc-updown-1d-1796230800"]);
  assert.deepEqual(dailySlugs("ETH",winter),["eth-updown-1d-1796144400","eth-updown-1d-1796230800"]);
  assert.deepEqual(dailySlugs("SOL",winter),["sol-updown-1d-1796144400","sol-updown-1d-1796230800"]);
  assert.deepEqual(dailySlugs("BTC",new Date("2026-07-01T16:00:00Z")),
    ["btc-updown-1d-1782921600","btc-updown-1d-1783008000"]);
});
test("book and price_change use executable top levels and upstream timestamps",()=>{
  const p = parseBook(book), cache = new Map<string,Price>();
  assert.equal(p.mid,0.59); assert.equal(p.bid,0.58); assert.equal(p.ask,0.60);
  const c = {staleSecs:120,maxSpread:0.06};
  assert.equal(quality(p,c,p.time+120000),null); assert.match(quality(p,c,p.time+120001)!,/stale/);
  assert.match(quality({...p,ask:.65},c,p.time)!,/spread/);
  updateBooks(cache,[book]);
  const change = {event_type:"price_change",timestamp:p.time+1,price_changes:[{asset_id:"101",best_bid:"0.6",best_ask:"0.62"}]};
  updateBooks(cache,change); updateBooks(cache,book);
  assert.equal(cache.get("101")?.mid,.61);
  updateBooks(cache,{...book,timestamp:p.time+2,asks:[]}); updateBooks(cache,book);
  assert.deepEqual(cache.get("101"),{time:p.time+2});
  updateBooks(cache,{...book,timestamp:p.time+3},new Set()); assert.deepEqual(cache.get("101"),{time:p.time+2});
  assert.throws(()=>parseBook({...book,timestamp:undefined}));
});
test("REST uses only the timestamped book midpoint and respects invalidation and unsubscribe",async t=>{
  const pm = new Polymarket(config({})), paths: string[] = [];
  let timestamp = String(Date.now());
  t.mock.method(globalThis,"fetch",async (input:string, init:RequestInit)=>{
    const url = new URL(input); paths.push(url.pathname);
    assert.equal(init.method ?? "GET","GET"); assert.equal(url.searchParams.get("token_id"),"101");
    return Response.json({...book,timestamp});
  });
  assert.equal((await pm.usable("101")).mid,.59); assert.deepEqual(paths,["/book"]);
  timestamp=String(Date.now()-121000);
  await assert.rejects(pm.usable("101"),/stale/);
  pm.close(); // Exercise subscriptions without opening a network connection.
  pm.subscribe(["101"]);
  timestamp=String(Date.now()); await pm.usable("101");
  timestamp=String(Number(timestamp)-1); await assert.rejects(pm.usable("101"),/predates/);
  pm.subscribe([]); assert.equal((await pm.usable("101")).mid,.59);
});
