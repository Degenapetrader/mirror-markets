import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { heartbeat, dailySlugs, parseEvent, parseMarket, parseBook, quality, updateBooks, Polymarket, type Price } from "../src/polymarket.ts";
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
  assert.equal(e.markets[1].token,"202");
  const up = parseMarket({...event.markets[0],outcomes:["Down","Up"],closed:true,umaResolutionStatus:"resolved",outcomePrices:["1","0"]});
  assert.equal(up.token,"102");
});
test("a CLOB winner requires a matching closed Gamma identity and an exact pair of price strings",async t=>{
  const raw={...event.markets[0],closed:true,outcomes:["Down","Up"],outcomePrices:["0","1"]};
  const pm=new Polymarket(config({})),identity=parseMarket(raw);
  let response=raw;
  pm.market=async()=>parseMarket(response);
  t.mock.method(globalThis,"fetch",async()=>Response.json({closed:true,condition_id:identity.cond,
    tokens:[{token_id:"101",winner:false},{token_id:"102",winner:true}]}));
  assert.equal(await pm.finalResult(identity),"yes");
  for (const prices of [undefined,"invalid",{},[],[0,1],["0",1],["0"],["0","1","0"],["0","1.0"],["0.5","0.5"],["0","0"]]) {
    response={...raw,outcomePrices:prices};assert.equal(await pm.finalResult(identity),null);
  }
  for (const change of [{closed:false},{slug:"other"},{conditionId:"other"},{clobTokenIds:["101","other"]}]) {
    response={...raw,...change};assert.equal(await pm.finalResult(identity),null);
  }
});
test("Dec 3 daily settles Down only when Gamma and CLOB agree in the same check",async t=>{
  const pm=new Polymarket(config({})),slug="btc-updown-1d-1796230800";
  const raw={...event.markets[0],slug,closed:true,outcomes:["Up","Down"],clobTokenIds:["up-token","down-token"],
    outcomePrices:["0","1"],umaResolutionStatus:undefined,umaResolutionStatuses:"[]"};
  const gamma=parseMarket(raw);
  const identity={slug,cond:gamma.cond,token:gamma.token};
  let noClob=false,noGamma=false,upWins=false,downToken="down-token";
  t.mock.method(globalThis,"fetch",async(url:string,init:RequestInit)=>{
    if (url.includes("gamma-api.")) return noGamma ? new Response(null,{status:503}) : Response.json({...raw,umaResolutionStatus:gamma.uma});
    assert.equal(url,"https://clob.polymarket.com/markets/"+gamma.cond);
    assert.equal(init.method ?? "GET","GET");assert.ok(init.signal);
    return noClob ? new Response(null,{status:503}) : Response.json({closed:true,condition_id:gamma.cond,
      tokens:[{token_id:downToken,outcome:"Down",winner:!upWins},{token_id:"up-token",outcome:"Up",winner:upWins}]});
  });
  const logs:string[]=[];t.mock.method(console,"log",(s:string)=>logs.push(s));
  assert.equal(await pm.finalResult(identity),"no");
  downToken="different-down-token";assert.equal(await pm.finalResult(identity),null);
  downToken="down-token";
  noGamma=true;assert.equal(await pm.finalResult(identity),null);
  noGamma=false;upWins=true;assert.equal(await pm.finalResult(identity),null);
  gamma.uma="resolved";assert.equal(await pm.finalResult(identity),null);
  assert.ok(logs.some(line=>JSON.parse(line).reason==="Gamma and CLOB settlement results disagree"));
  noClob=true;assert.equal(await pm.finalResult(identity),null);
  upWins=false;assert.equal(await pm.finalResult(identity),null);
  noClob=false;assert.equal(await pm.finalResult(identity),"no");
});
test("a CLOB winner cannot override a supplied non-resolved UMA status",async t=>{
  const pm=new Polymarket(config({})),m=parseMarket({...event.markets[0],closed:true,outcomePrices:["1","0"]});
  pm.market=async()=>m;
  t.mock.method(globalThis,"fetch",async()=>Response.json({closed:true,condition_id:m.cond,
    tokens:m.tokens.map(token_id=>({token_id,winner:token_id===m.token}))}));
  for (const uma of ["proposed","disputed","unexpected",false,null,""]) {
    m.uma=uma;assert.equal(await pm.finalResult(m),null);
  }
  for (const uma of [undefined,"resolved"]) {
    m.uma=uma;assert.equal(await pm.finalResult(m),"yes");
  }
  m.uma="resolved";m.prices=[];assert.equal(await pm.finalResult(m),null);
});
test("failed and malformed Gamma responses wait, and a null question uses the slug",async t=>{
  const pm=new Polymarket(config({})),raw={...event.markets[0],closed:true,question:null,groupItemTitle:null,
    umaResolutionStatus:undefined,outcomePrices:["1","0"]},identity={slug:raw.slug,token:"101",cond:raw.conditionId};
  let response:Response|null=null,calls=0;
  t.mock.method(globalThis,"fetch",async(url:string)=>{
    if (url.includes("gamma-api.")) {if (!response) throw new Error("connection lost");return response;}
    calls++;return Response.json({condition_id:identity.cond,closed:true,
      tokens:[{token_id:"101",winner:true},{token_id:"102",winner:false}]});
  });
  assert.equal(await pm.finalResult(identity),null);assert.equal(calls,0);
  for (response of [new Response("{"),Response.json({...raw,clobTokenIds:[]}),Response.json({...raw,closed:"yes"})]) {
    assert.equal(await pm.finalResult(identity),null);assert.equal(calls,0);
  }
  response=Response.json(raw);
  assert.equal((await pm.market(raw.slug)).label,raw.slug);
  response=Response.json(raw);assert.equal(await pm.finalResult(identity),"yes");assert.equal(calls,1);
});
test("resolved Gamma prices wait unless the matching closed CLOB condition has exactly one winner",async t=>{
  const pm=new Polymarket(config({})),m=parseMarket({...event.markets[0],closed:true,outcomePrices:'["1","0"]',umaResolutionStatus:"resolved"});
  pm.market=async()=>m;
  const yes={token_id:m.token,winner:true},no={token_id:"102",winner:false};
  const valid={closed:true,condition_id:m.cond,tokens:[yes,no]};
  let clob:unknown=valid;
  t.mock.method(globalThis,"fetch",async()=>Response.json(clob));
  const logs:string[]=[];t.mock.method(console,"log",(line:string)=>logs.push(line));
  for (const change of [{closed:false},{condition_id:"other"},{tokens:[yes]},{tokens:[yes,yes]},
    {tokens:[no,{token_id:"other",winner:true}]},{tokens:[yes,{...no,winner:"false"}]},
    {tokens:[yes,{...no,winner:true}]},{tokens:[{...yes,winner:false},no]}]) {
    clob={...valid,...change};logs.length=0;assert.equal(await pm.finalResult(m),null);
    assert.ok(logs.some(line=>JSON.parse(line).reason));
  }
  clob=valid;assert.equal(await pm.finalResult(m),"yes");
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
test("boundary bid or ask invalidates the book until a fresh two-sided update",t=>{
  const cache=new Map<string,Price>(), time=Number(book.timestamp);
  t.mock.timers.enable({apis:["Date"],now:time});
  for (const [bid,ask] of [["0","0.01"],["0.99","1"]]) {
    const invalid={...book,timestamp:time+1,bids:[{price:bid,size:"1"}],asks:[{price:ask,size:"1"}]};
    assert.throws(()=>parseBook(invalid),/Invalid CLOB book/);
    updateBooks(cache,book);
    updateBooks(cache,{event_type:"price_change",timestamp:time+1,price_changes:[{asset_id:"101",best_bid:bid,best_ask:ask}]});
    updateBooks(cache,book); assert.equal(cache.get("101")?.time,time+1);assert.equal(cache.get("101")?.mid,undefined);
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
test("book and price_change use executable top levels and upstream timestamps",t=>{
  t.mock.timers.enable({apis:["Date"],now:Number(book.timestamp)});
  const p = parseBook(book), cache = new Map<string,Price>();
  assert.equal(p.mid,0.59); assert.equal(p.bid,0.58); assert.equal(p.ask,0.60);
  const c = {staleSecs:120,maxSpread:0.06};
  assert.equal(quality(p,c,p.time+120000),null); assert.match(quality(p,c,p.time+120001)!,/stale/);
  assert.match(quality({...p,ask:.65},c,p.time)!,/spread/);
  updateBooks(cache,[book]);
  const change = {event_type:"price_change",timestamp:p.time+1,price_changes:[{asset_id:"101",best_bid:"0.6",best_ask:"0.62"}]};
  t.mock.timers.tick(100); updateBooks(cache,change); t.mock.timers.tick(100); updateBooks(cache,book);
  assert.equal(cache.get("101")?.mid,.61);
  assert.equal(cache.get("101")?.observedAt,p.observedAt+100);
  updateBooks(cache,{...change,timestamp:Date.now()+5001});
  assert.equal(cache.get("101")?.time,p.time+1);
  updateBooks(cache,{...book,timestamp:p.time+2,asks:[]}); updateBooks(cache,book);
  assert.equal(cache.get("101")?.time,p.time+2);assert.equal(cache.get("101")?.mid,undefined);
  updateBooks(cache,{...book,timestamp:p.time+3},new Set()); assert.equal(cache.get("101")?.time,p.time+2);
  assert.throws(()=>parseBook({...book,timestamp:undefined}));
});
test("REST observes a quiet 1,037-second-old book now and respects ordering, skew and unsubscribe",async t=>{
  const pm = new Polymarket(config({})), paths: string[] = [];
  t.mock.timers.enable({apis:["Date"],now:Number(book.timestamp)+1_037_000});
  let timestamp = book.timestamp;
  t.mock.method(globalThis,"fetch",async (input:string, init:RequestInit)=>{
    const url = new URL(input); paths.push(url.pathname);
    assert.equal(init.method ?? "GET","GET"); assert.equal(url.searchParams.get("token_id"),"101");
    return Response.json({...book,timestamp});
  });
  const fetched=await pm.usable("101");
  assert.equal(fetched.mid,.59); assert.equal(fetched.observedAt-fetched.time,1_037_000); assert.deepEqual(paths,["/book"]);
  t.mock.timers.tick(120001); assert.match(quality(fetched,config({}))!,/stale/);
  assert.equal((await pm.usable("101")).observedAt,Date.now());
  timestamp=String(Date.now()+5000); assert.equal((await pm.usable("101")).mid,.59);
  timestamp=String(Date.now()+5001); await assert.rejects(pm.usable("101"),/future/);
  pm.close(); // Exercise subscriptions without opening a network connection.
  pm.subscribe(["101"]);
  t.mock.timers.tick(5001);
  timestamp=String(Date.now()); await pm.usable("101");
  timestamp=String(Number(timestamp)-1); await assert.rejects(pm.usable("101"),/predates/);
  pm.subscribe([]); assert.equal((await pm.usable("101")).mid,.59);
});
test("PONG observes quiet WS books but cannot postpone or repeat the half-window REST check",async t=>{
  const now=Number(book.timestamp)+1_037_000, pm=new Polymarket(config({}));
  t.mock.timers.enable({apis:["Date"],now});
  t.mock.method(https,"request",()=>Object.assign(new EventEmitter(),{end(){}}));
  let reads=0, fail=false;
  t.mock.method(globalThis,"fetch",async()=>{
    reads++;
    if (fail) throw new Error("REST unavailable");
    return Response.json({...book,timestamp:now,asks:[{price:".62",size:"1"}]});
  });
  pm.subscribe(["101","102"]);
  const ws=pm["socket"]!;
  const frame=(event:unknown)=>ws.emit("message",Buffer.from(JSON.stringify(event)),false);
  frame(book);
  t.mock.timers.tick(30000); frame({...book,asset_id:"102"}); ws.emit("message",Buffer.from("PONG"),false);
  assert.equal((await pm.usable("101")).observedAt,now+30000);
  t.mock.timers.tick(29999); frame(book); assert.equal((await pm.usable("101")).mid,.59); assert.equal(reads,0);
  t.mock.timers.tick(1); ws.emit("message",Buffer.from("PONG"),false);
  assert.equal((await pm.usable("101")).mid,.60); assert.equal((await pm.usable("101")).mid,.60);
  assert.equal((await pm.usable("102")).mid,.59); assert.equal(reads,1);
  t.mock.timers.tick(60000); fail=true; await assert.rejects(pm.usable("101"),{message:"clob.polymarket.com"});
  ws.emit("message",Buffer.from("PONG"),false); t.mock.timers.tick(59999);
  await assert.rejects(pm.usable("101"),/next REST book check/); assert.equal(reads,2);
  t.mock.timers.tick(1); fail=false; assert.equal((await pm.usable("101")).mid,.60); assert.equal(reads,3);
});
test("subscription sync preserves REST observations and blocked timestamps for an opening token",async t=>{
  const pm=new Polymarket(config({})),time=Number(book.timestamp);
  t.mock.timers.enable({apis:["Date"],now:time});
  pm.close();
  let response=book;
  t.mock.method(globalThis,"fetch",async()=>Response.json(response));
  assert.equal((await pm.usable("101",true)).mid,.59);
  pm.subscribe(["102"],[]);
  assert.equal(pm.cached("101").mid,.59);assert.equal(pm["tokens"].has("101"),false);
  response={...book,asks:[{price:".62",size:"1"}]};
  await assert.rejects(pm.usable("101",true),/awaiting validation/);
  pm.subscribe(["103"],["102"]);
  await assert.rejects(pm.usable("101",true),/awaiting validation/);
  response={...response,timestamp:time+1};
  assert.equal((await pm.usable("101",true)).mid,.60);
  pm.subscribe(["103"],["101"]); // Opening went manual before it ever subscribed.
  assert.throws(()=>pm.cached("101"),/awaiting validation/);
});
test("a malformed WebSocket batch event is logged and skipped before applying later events",t=>{
  const pm=new Polymarket(config({})),time=Number(book.timestamp);
  t.mock.timers.enable({apis:["Date"],now:time});
  t.mock.method(https,"request",()=>Object.assign(new EventEmitter(),{end(){}}));
  const logs:string[]=[];t.mock.method(console,"log",(line:string)=>logs.push(line));
  pm.subscribe(["101","102"]);
  pm["socket"]!.emit("message",Buffer.from(JSON.stringify([book,
    {event_type:"price_change",timestamp:time+1,price_changes:null},
    {...book,asset_id:"102",timestamp:time+2}])),false);
  assert.equal(pm.cached("101").time,time);assert.equal(pm.cached("102").time,time+2);
  assert.deepEqual(logs.map(line=>JSON.parse(line).event),["clob_ws_event_skipped"]);
});
test("price_change applies identifiable rows on both sides of a malformed row",t=>{
  const pm=new Polymarket(config({})),time=Number(book.timestamp);
  t.mock.timers.enable({apis:["Date"],now:time});
  const logs:string[]=[];t.mock.method(console,"log",(line:string)=>logs.push(line));
  updateBooks(pm["cache"],book);
  updateBooks(pm["cache"],{event_type:"price_change",timestamp:time+1,price_changes:[
    {asset_id:"101",best_bid:"0",best_ask:".51"},{best_bid:".20",best_ask:".21"},
    {asset_id:"102",best_bid:".49",best_ask:".51"}]});
  assert.throws(()=>pm.cached("101"),/awaiting validation/);
  assert.equal(pm.cached("102").mid,.5);
  assert.deepEqual(logs.map(line=>JSON.parse(line).event),["clob_ws_row_skipped"]);
});
test("failed REST-only revalidation hides the quote and a racing WS frame needs a newer observation",async t=>{
  const pm=new Polymarket(config({}));pm.close();pm.subscribe(["101"]);
  const timestamp=Date.now();
  let response=Response.json({...book,timestamp});
  t.mock.method(globalThis,"fetch",async()=>response);
  for (const bad of [new Response(null,{status:404}),Response.json(null)]) {
    response=Response.json({...book,timestamp});await pm.usable("101");assert.equal(pm.cached("101").mid,.59);
    response=bad;await assert.rejects(pm.usable("101"));assert.throws(()=>pm.cached("101"),/validation/);
  }
  response=Response.json({...book,timestamp});await pm.usable("101");
  let reply!:(value:Response)=>void;
  t.mock.method(globalThis,"fetch",()=>new Promise<Response>(resolve=>{reply=resolve;}));
  const validating=pm.usable("101");
  assert.throws(()=>pm.cached("101"),/awaiting validation/);
  reply(Response.json({...book,timestamp}));await validating;
  assert.equal(pm.cached("101").mid,.59);
  const checking=pm.usable("101");
  assert.throws(()=>pm.cached("101"),/awaiting validation/);
  updateBooks(pm["cache"],{...book,timestamp:timestamp+1,asks:[{price:".62",size:"1"}]});
  assert.throws(()=>pm.cached("101"),/awaiting validation/);
  reply(new Response(null,{status:503}));await assert.rejects(checking);
  updateBooks(pm["cache"],{...book,timestamp:timestamp+1,asks:[{price:".62",size:"1"}]});
  assert.throws(()=>pm.cached("101"),/awaiting validation/);
  updateBooks(pm["cache"],{...book,timestamp:timestamp+2,asks:[{price:".62",size:"1"}]});
  assert.equal(pm.cached("101").mid,.60);
});
test("a REST request predating a WS frame cannot validate the frame at its timestamp",async t=>{
  const pm=new Polymarket(config({})), timestamp=Date.now();pm.close();pm.subscribe(["101"]);
  let complete!:(response:Response)=>void;
  t.mock.method(globalThis,"fetch",()=>new Promise<Response>(resolve=>{complete=resolve;}));
  for (const invalid of [true,false]) {
    const pending=pm.usable("101");
    updateBooks(pm["cache"],{...book,timestamp,asks:invalid ? [] : book.asks});
    complete(Response.json({...book,timestamp}));
    await assert.rejects(pending);assert.throws(()=>pm.cached("101"),/awaiting validation/);
  }
  updateBooks(pm["cache"],{...book,timestamp:timestamp+1});assert.equal(pm.cached("101").mid,.59);
});
test("same-timestamp REST and WS conflicts hide the quote in either arrival order",async t=>{
  t.mock.timers.enable({apis:["Date"],now:Number(book.timestamp)});
  let reply!:(response:Response)=>void;
  t.mock.method(globalThis,"fetch",()=>new Promise<Response>(resolve=>{reply=resolve;}));
  for (const order of ["REST first","WS during REST revalidation","WS during REST","quiet WS before REST"]) {
    const c=config({}),pm=new Polymarket(c);pm.close();pm.subscribe(["101"]);
    const timestamp=Date.now(),rest={...book,timestamp};
    // Different executable levels, even though both midpoints are 0.59.
    const ws={...rest,bids:[{price:".57",size:"1"}],asks:[{price:".61",size:"1"}]};
    if (order==="REST first" || order==="WS during REST revalidation") {
      const first=pm.usable("101");reply(Response.json(rest));await first;
      const rechecking=order==="WS during REST revalidation" ? pm.usable("101") : undefined;
      updateBooks(pm["cache"],ws);
      assert.throws(()=>pm.cached("101"),/awaiting validation/);
      if (rechecking) {reply(Response.json(rest));await assert.rejects(rechecking);}
    } else {
      if (order==="quiet WS before REST") {
        updateBooks(pm["cache"],ws);t.mock.timers.tick(c.staleSecs*500);
      }
      const pending=pm.usable("101");
      if (order==="WS during REST") updateBooks(pm["cache"],ws);
      reply(Response.json(rest));await assert.rejects(pending);
    }
    assert.throws(()=>pm.cached("101"),/awaiting validation/);
    updateBooks(pm["cache"],ws);assert.throws(()=>pm.cached("101"),/awaiting validation/);
    if (order==="REST first") {
      const corroborated=pm.usable("101");reply(Response.json(ws));await assert.rejects(corroborated);
    }
    updateBooks(pm["cache"],ws);assert.throws(()=>pm.cached("101"),/awaiting validation/);
    updateBooks(pm["cache"],{...ws,timestamp:timestamp+1});
    assert.equal(pm.cached("101").ask,.61);
  }
});
test("conflicting levels from the same source block the timestamp even after a matching replay",async t=>{
  const time=Number(book.timestamp),changed={...book,bids:[{price:".57",size:"1"}],asks:[{price:".61",size:"1"}]};
  t.mock.timers.enable({apis:["Date"],now:time});
  let response=book;
  t.mock.method(globalThis,"fetch",async()=>Response.json(response));
  for (const source of ["ws","rest"]) {
    const pm=new Polymarket(config({}));pm.close();pm.subscribe(["101"]);
    if (source==="ws") {
      updateBooks(pm["cache"],book);assert.equal(pm.cached("101").bid,.58);
      updateBooks(pm["cache"],changed);
    } else {
      response=book;assert.equal((await pm.usable("101")).bid,.58);
      response=changed;await assert.rejects(pm.usable("101"));
    }
    assert.throws(()=>pm.cached("101"),/awaiting validation/);
    updateBooks(pm["cache"],changed);response=changed;await assert.rejects(pm.usable("101"));
    assert.throws(()=>pm.cached("101"),/awaiting validation/);
    response={...changed,timestamp:time+1};assert.equal((await pm.usable("101")).bid,.57);
  }
});
test("a WS replay after failed REST validation stays hidden until REST validates or WS advances",async t=>{
  const c=config({}),time=Number(book.timestamp);
  t.mock.timers.enable({apis:["Date"],now:time});
  let fail=false;
  t.mock.method(globalThis,"fetch",async()=>fail ? new Response(null,{status:503}) : Response.json(book));
  for (const initial of ["rest","ws"]) for (const recovery of ["rest","ws"]) {
    const pm=new Polymarket(c);pm.close();pm.subscribe(["101"]);fail=false;
    if (initial==="rest") await pm.usable("101");
    else {updateBooks(pm["cache"],book);t.mock.timers.tick(c.staleSecs*500);}
    fail=true;await assert.rejects(pm.usable("101"),/503/);
    updateBooks(pm["cache"],book);assert.throws(()=>pm.cached("101"),/awaiting validation/);
    if (recovery==="ws") updateBooks(pm["cache"],{...book,timestamp:time+1});
    else {t.mock.timers.tick(c.staleSecs*500);fail=false;await pm.usable("101");}
    assert.equal(pm.cached("101").time,recovery==="ws" ? time+1 : time);
  }
});
test("a late failed REST check cannot expose an overlapping response through a tied WS replay",async t=>{
  const pm=new Polymarket(config({})),current={...book,timestamp:Date.now()};
  pm.close();pm.subscribe(["101"]);
  let reply!:(r:Response)=>void;
  t.mock.method(globalThis,"fetch",()=>new Promise<Response>(resolve=>{reply=resolve;}));
  const first=pm.usable("101"),completeFirst=reply,second=pm.usable("101");
  reply(Response.json(current));await assert.rejects(second,/awaiting validation/);
  completeFirst(new Response(null,{status:503}));await assert.rejects(first,/503/);
  assert.throws(()=>pm.cached("101"),/awaiting validation/);
  updateBooks(pm["cache"],current);assert.throws(()=>pm.cached("101"),/awaiting validation/);
  const valid=pm.usable("101");reply(Response.json(current));assert.equal((await valid).mid,.59);
});
test("an identical WS replay cannot validate a book during its REST check",async t=>{
  const c=config({}),timestamp=Number(book.timestamp);
  t.mock.timers.enable({apis:["Date"],now:timestamp});
  let reply!:(response:Response)=>void;
  t.mock.method(globalThis,"fetch",()=>new Promise<Response>(resolve=>{reply=resolve;}));
  for (const first of ["WS","REST"]) {
    const pm=new Polymarket(c);pm.close();pm.subscribe(["101"]);
    if (first==="WS") {updateBooks(pm["cache"],book);t.mock.timers.tick(c.staleSecs*500);}
    else {const initial=pm.usable("101");reply(Response.json(book));await initial;}
    const pending=pm.usable("101");
    updateBooks(pm["cache"],book);assert.throws(()=>pm.cached("101"),/awaiting validation/);
    reply(Response.json(book));await assert.rejects(pending);assert.throws(()=>pm.cached("101"),/awaiting validation/);
    updateBooks(pm["cache"],{...book,timestamp:timestamp+1});assert.equal(pm.cached("101").mid,.59);
  }
});
test("one-sided evidence at a tied timestamp blocks even two agreeing feeds until a newer valid book",async t=>{
  const c=config({}),time=Number(book.timestamp);
  t.mock.timers.enable({apis:["Date"],now:time});
  let reply!:(response:Response)=>void;
  t.mock.method(globalThis,"fetch",()=>new Promise<Response>(resolve=>{reply=resolve;}));
  for (const invalidSource of ["REST","WS"]) {
    const pm=new Polymarket(c);pm.close();pm.subscribe(["101"]);
    const pending=pm.usable("101");
    updateBooks(pm["cache"],invalidSource==="WS" ? {...book,asks:[]} : book);
    reply(Response.json(invalidSource==="REST" ? {...book,bids:[]} : book));
    await assert.rejects(pending);assert.throws(()=>pm.cached("101"),/awaiting validation/);
    updateBooks(pm["cache"],{...book,timestamp:time-1});
    assert.equal(pm["cache"].get("101")!.time,time);
    if (invalidSource==="REST") updateBooks(pm["cache"],book);
    else {const rest=pm.usable("101");reply(Response.json(book));await assert.rejects(rest);}
    assert.throws(()=>pm.cached("101"),/awaiting validation/);
    if (invalidSource==="WS") updateBooks(pm["cache"],book);
    else {
      t.mock.timers.tick(c.staleSecs*500);
      const rest=pm.usable("101");reply(Response.json(book));await assert.rejects(rest);
    }
    assert.throws(()=>pm.cached("101"),/awaiting validation/);
    updateBooks(pm["cache"],{...book,timestamp:time+1,asks:[]});
    updateBooks(pm["cache"],{...book,timestamp:time+1});
    assert.throws(()=>pm.cached("101"),/awaiting validation/);
    updateBooks(pm["cache"],{...book,timestamp:time+2});assert.equal(pm.cached("101").mid,.59);
  }
  const pm=new Polymarket(c);pm.close();pm.subscribe(["101"]);
  const older=pm.usable("101"),finishOlder=reply,newer=pm.usable("101");
  updateBooks(pm["cache"],book);reply(Response.json({...book,asks:[]}));
  await assert.rejects(newer);
  finishOlder(Response.json(book));await assert.rejects(older);
  assert.throws(()=>pm.cached("101"),/awaiting validation/);
});
test("locked and crossed books from either feed block tied replays, including late REST replies",async t=>{
  const c=config({}),time=Number(book.timestamp);
  t.mock.timers.enable({apis:["Date"],now:time});
  let reply!:(r:Response)=>void;
  t.mock.method(globalThis,"fetch",()=>new Promise<Response>(resolve=>{reply=resolve;}));
  for (const feed of ["WS","REST"]) for (const bid of [".60",".61"]) {
    const pm=new Polymarket(c);pm.close();pm.subscribe(["101"]);
    const crossed={...book,bids:[{price:bid,size:"1"}]};
    assert.throws(()=>parseBook(crossed));
    const pending=pm.usable("101");
    updateBooks(pm["cache"],feed==="WS" ? crossed : book);
    reply(Response.json(feed==="REST" ? crossed : book));await assert.rejects(pending);
    updateBooks(pm["cache"],book);assert.throws(()=>pm.cached("101"),/awaiting validation/);
    t.mock.timers.tick(c.staleSecs*500);
    const retry=pm.usable("101");reply(Response.json(book));await assert.rejects(retry);
    const fresh=pm.usable("101");reply(Response.json({...book,timestamp:time+1}));assert.equal((await fresh).mid,.59);
  }
});
test("a one-sided or crossed observation poisons its timestamp without an in-flight REST request",async t=>{
  const time=Number(book.timestamp);
  t.mock.timers.enable({apis:["Date"],now:time});
  let response=book;
  t.mock.method(globalThis,"fetch",async()=>Response.json(response));
  for (const feed of ["rest","ws"] as const) for (const [bid,ask] of [[null,.60],[.60,.60],[.61,.60]]) {
    const pm=new Polymarket(config({}));pm.close();pm.subscribe(["101"]);
    const bad={...book,bids:bid===null ? [] : [{price:bid,size:1}]};
    if (feed==="rest") {response=bad;await assert.rejects(pm.usable("101"));}
    else updateBooks(pm["cache"],bad);
    const observed=pm["cache"].get("101")![feed]!;
    assert.deepEqual([observed.time,observed.bid,observed.ask],[time,bid,ask]);
    updateBooks(pm["cache"],book);response=book;await assert.rejects(pm.usable("101"));
    assert.throws(()=>pm.cached("101"),/awaiting validation/);
    response={...book,timestamp:time+1};await pm.usable("101");
    assert.equal(pm.cached("101").time,time+1);
    assert.equal(pm["cache"].get("101")!.ws!.time,time);
  }
});
