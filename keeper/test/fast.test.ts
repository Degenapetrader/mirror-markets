import test from "node:test";
import assert from "node:assert/strict";
import https from "node:https";
import { EventEmitter } from "node:events";
import { mkdtemp,readFile,rm,writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createRequire } from "node:module";
import { setTimeout as sleep } from "node:timers/promises";
import { Connection,Keypair,PublicKey,Transaction } from "@solana/web3.js";
import WebSocket from "ws";
import { Chain,log } from "../src/chain.ts";
import { config,root } from "../src/config.ts";
import { FastPath } from "../src/fast.ts";
import { Polymarket,updateBooks,parseMarket } from "../src/polymarket.ts";
import { Registry } from "../src/registry.ts";
import { track } from "../src/main.ts";
import { topUp } from "../src/cash.ts";
import { action } from "../src/memo.ts";
import { sizeTrade } from "../src/sizing.ts";
const {bn}:typeof import("@pm-amm/sdk")=createRequire(import.meta.url)("@pm-amm/sdk");
async function until(ok:()=>boolean) {
  const limit=Date.now()+3000;
  while (!ok() && Date.now()<limit) await sleep(5);
  assert.ok(ok(),"timed out waiting for keeper event");
}
test("WS endpoint follows verified devnet host rules and URL queries are redacted",t=>{
  const rpc="https://devnet.example.net/rpc?api-key=privateTestValue";
  assert.equal(config({RPC_URL:rpc}).ws,rpc.replace("https:","wss:"));
  assert.equal(config({}).fast,true);assert.equal(config({FAST_PATH:"false"}).fast,false);
  assert.equal(config({RPC_URL:rpc,WS_URL:"wss://api.devnet.solana.com"}).wsAllowed,true);
  for (const WS_URL of ["wss://other-devnet.example.net/ws","wss://mainnet.example.net/devnet","wss://api.devnet.solana.com.evil.example"])
    assert.equal(config({RPC_URL:rpc,WS_URL}).wsAllowed,false);
  for (const WS_URL of ["https://devnet.example.net","ws://devnet.example.net","wss://name:pass@devnet.example.net"])
    assert.throws(()=>config({RPC_URL:rpc,WS_URL}),/WS_URL/);
  assert.throws(()=>config({FAST_PATH:"yes"}),/FAST_PATH/);
  const rows:string[]=[];
  t.mock.method(console,"log",(s:string)=>rows.push(s));
  log("fast_skip",{m:"test",reason:"RPC "+rpc+" WS "+rpc.replace("https:","wss:")});
  assert.doesNotMatch(rows[0],/api-key|privateTestValue/);
  log("fast_skip",{m:"test",reason:"HTTP 403 /secret/private?api-key=privateTestValue echoed api-key=privateTestValue"});
  assert.equal(JSON.parse(rows.at(-1)!).reason,"HTTP 403");
  const denied=config({RPC_URL:rpc,WS_URL:"wss://other-devnet.example.net/ws"});
  const off=new FastPath(new Chain(denied,Keypair.generate()),new Polymarket(denied),new Registry("",true));
  off.start();assert.equal(off["socket"],undefined);assert.equal(JSON.parse(rows.at(-1)!).event,"fast_disabled");
  const c=config({}),ch=new Chain(c,Keypair.generate());
  assert.throws(()=>new FastPath(ch,new Polymarket(c),new Registry("",true)).start(),/genesis/);
});
for (const outcome of ["confirmed","expired"] as const) test("confirmed push, shared lock, "+outcome+" reconciliation and independent slow decisions",async t=>{
  const dir=await mkdtemp(join(root,"keeper","test-push-")),file=join(dir,"journal.json");
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const c=config({}),ch=new Chain(c,Keypair.generate(),file),pm=new Polymarket(c),r=new Registry("",true);
  const key=ch.client.marketPda(11),m=key.toBase58(), token="101", now=Math.floor(Date.now()/1000);
  const g=outcome==="expired" ? ch.client.groupPda(12).toBase58() : null, sibling=ch.client.marketPda(13).toBase58();
  r.entries=[{v:1,k:"mirror",m,g,label:"Push fixture",pm:{slug:"fixture",cond:"cond",token},status:"tracking"}];
  if (g) r.entries.push({...r.entries[0],m:sibling,pm:{slug:"other",cond:"other",token:"103"}});
  await writeFile(file,JSON.stringify({wallet:ch.signer.toBase58(),program:c.program,accounts:{[m]:{exposure:0,alignedSpend:0}}}));
  t.mock.method(Connection.prototype,"getGenesisHash",async()=>"fixture-devnet");
  await ch.load(true);
  const rows:Record<string,any>[]=[];
  t.mock.method(console,"log",(v:string)=>rows.push(JSON.parse(v)));
  t.mock.method(https,"request",()=>Object.assign(new EventEmitter(),{end(){}}));
  const subscriptions:Record<string,any>[]=[];
  t.mock.method(WebSocket.prototype,"send",(data:string)=>subscriptions.push(JSON.parse(data)));
  t.mock.method(WebSocket.prototype,"terminate",function(this:WebSocket){this.emit("close");});
  let blockhash=Keypair.generate().publicKey.toBase58(), finished=false, balanceReads=0;
  let expiry=200;
  ch.rpc.getLatestBlockhashAndContext=async()=>({context:{slot:90},value:{blockhash,lastValidBlockHeight:expiry}});
  ch.rpc.getBalanceAndContext=async()=>({context:{slot:1000},value:1e9});
  ch.rpc.getBlockHeight=async()=>100;
  ch.rpc.getSignatureStatuses=async()=>({context:{slot:200},value:[finished && outcome==="confirmed" ?
    {confirmationStatus:"confirmed",slot:(ch.account(m).pending?.fast?.triggerSlot ?? 100)+1,confirmations:1,err:null} : null]});
  ch.rpc.getEpochInfo=async()=>({absoluteSlot:190,blockHeight:finished ? expiry+1 : 100,epoch:0,slotIndex:0,slotsInEpoch:300});
  ch.rpc.getFirstAvailableBlock=async()=>0;
  ch.balances=async(k,s=ch.confirmationSlot(m))=>{
    balanceReads++;
    const b={yes:0,no:0,usdc:25e6};ch.onBalances?.(k.toBase58(),b,s);return b;
  };
  const fixed=(n:number)=>bn(BigInt(Math.round(n*2**48)));
  const pool={authority:ch.signer,collateralMint:ch.client.collateralMint,group:g ? new PublicKey(g) : PublicKey.default,marketId:bn(11),
    yesMint:ch.client.yesMint(key),noMint:ch.client.noMint(key),vault:key,startTs:bn(now),endTs:bn(now+10000),
    lZero:fixed(20e6/100),reserveYes:fixed(20e6/Math.sqrt(2*Math.PI)),reserveNo:fixed(20e6/Math.sqrt(2*Math.PI)),
    lastAccrualTs:bn(now),cumYesPerShare:bn(0),cumNoPerShare:bn(0),totalYesDistributed:bn(0),totalNoDistributed:bn(0),
    totalLpShares:bn(1),resolved:false,winningSide:0,bump:0,name:Array(64).fill(0),initialPriceBps:5000,
    unclaimedExcessYes:bn(0),unclaimedExcessNo:bn(0)};
  const coder=ch.client.program.coder.accounts;
  const data=(await coder.encode("market",pool)).toString("base64");
  const feed=new FastPath(ch,pm,r);
  t.after(()=>{ch.stopping=true;feed.close();});
  feed.start();
  let socket=feed["socket"]!;
  Object.defineProperty(socket,"readyState",{value:WebSocket.OPEN});
  socket.emit("open");assert.deepEqual(subscriptions,r.entries.map((e,i)=>({jsonrpc:"2.0",method:"accountSubscribe",id:i+1,
    params:[e.m,{commitment:"confirmed",encoding:"base64"}]})));
  const frame=(v:unknown)=>socket.emit("message",Buffer.from(JSON.stringify(v)),false);
  frame({id:1,result:42});
  if (g) frame({id:2,result:43});
  const notice=(slot:number,bytes=data,subscription=42)=>frame({method:"accountNotification",params:{subscription,result:{
    context:{slot},value:{owner:c.program,data:[bytes,"base64"]}}}});
  const book=(mid:number,id=token)=>updateBooks(pm["cache"],{event_type:"price_change",timestamp:Date.now(),
    price_changes:[{asset_id:id,best_bid:mid-.01,best_ask:mid+.01}]});
  const otherData=(await coder.encode("market",{...pool,reserveNo:fixed(20e6)})).toString("base64");
  const httpPool=(id:string,p:typeof pool,slot:number)=>{ch.observePool(id,p,slot);ch.onMarket!(id,p,slot);};
  if (g) {
    book(.4,"103");feed.source(sibling,true);
    ch.rpc.getAccountInfoAndContext=async()=>({context:{slot:99},value:{owner:ch.client.programId,data:Buffer.from(data,"base64"),lamports:1,executable:false}});
    await ch.market(new PublicKey(sibling));notice(97,otherData,43);
    httpPool(sibling,{...pool,reserveNo:fixed(20e6)},96);
  }
  book(.62);feed.source(m,true);await ch.balances(key);await ch.refreshSol();
  ch.onBalances!(m,{yes:0,no:0,usdc:25e6},10);ch.onBalances!(m,{yes:1,no:1,usdc:0},9);
  assert.equal(feed["tracked"].get(m)!.inventory!.yes,0);assert.equal(feed["cash"]!.usdc,25e6);
  const sends:Transaction[]=[];
  if (!g) {
    const longPool={...pool,endTs:bn(now+86400)};
    const reads=[t.mock.method(ch,"freeCash",async()=>c.reserve+c.topupChunk),t.mock.method(ch,"market",async()=>longPool),
      t.mock.method(ch,"lp",async()=>null),t.mock.method(ch,"fundingSnapshot",async()=>({markets:[longPool],lp:null}))];
    let closed=true;
    const fetch=t.mock.method(globalThis,"fetch",async()=>Response.json({slug:"fixture",question:"Fixture?",
      conditionId:closed?"cond":"wrong",outcomes:["Yes","No"],clobTokenIds:[token,"102"],closed,endDate:new Date((now+86400)*1000)}));
    for (closed of [true,false]) {
      feed.source(m,true);await topUp(ch,pm,r);
      assert.equal(feed["tracked"].get(m)!.openAt,undefined);
    }
    fetch.mock.restore();feed.source(m,true);book(.5);
    const source=t.mock.method(pm,"market",async()=>({closed:false,token,cond:"cond"}));
    const usable=t.mock.method(pm,"usable",async()=>pm.cached(token));
    const snapshot=t.mock.method(ch,"fundingSnapshot",async()=>{
      ch.observePool(m,longPool,40);return {markets:[longPool],lp:null};
    });
    let simulations=0;
    ch.rpc.simulateTransaction=async()=>{
      simulations++;notice(41);return {context:{slot:41},value:{err:null,logs:[]}};
    };
    ch.rpc.sendRawTransaction=async()=>assert.fail("stale top-up broadcast");
    await topUp(ch,pm,r);
    assert.equal(simulations,1);assert.equal(ch.reservedCash(),0);assert.equal(ch.account(m).exposure,0);
    assert.ok(rows.some(l=>l.event==="topup_skip" && /current snapshot/.test(l.reason)));
    source.mock.restore();usable.mock.restore();snapshot.mock.restore();book(.62);
    for (const read of reads) read.mock.restore();feed.source(m,true);
  }
  let release!:()=>void;
  const submitted=new Promise<void>(resolve=>{release=resolve;});
  ch.rpc.sendRawTransaction=async(bytes,options)=>{
    const tx=Transaction.from(bytes);assert.ok(tx.verifySignatures());
    const pending=JSON.parse(await readFile(file,"utf8")).accounts[m].pending;
    assert.ok(pending.cost>0 && pending.signature);
    assert.deepEqual(options,{skipPreflight:true,maxRetries:2});sends.push(tx);
    if (sends.length===1) {
      await submitted;
      if (outcome==="expired") throw new Error("429 at https://devnet.example/rpc?api-key=privateTestValue");
    }
    return pending.signature;
  };
  if (g) {
    notice(99,data,43);
    const getInfo=ch.rpc.getAccountInfoAndContext.bind(ch.rpc);
    let complete!:()=>void;
    ch.rpc.getAccountInfoAndContext=async(...args)=>{await new Promise<void>(r=>{complete=r;});return getInfo(...args);};
    const prior=ch.market(new PublicKey(sibling));
    feed["disconnect"]();feed["connect"]();socket=feed["socket"]!;
    Object.defineProperty(socket,"readyState",{value:WebSocket.OPEN});
    socket.emit("open");frame({id:1,result:42});frame({id:2,result:43});
    complete();await prior;ch.rpc.getAccountInfoAndContext=getInfo;
    notice(93);await sleep(5);assert.equal(sends.length,0);assert.equal(feed["tracked"].get(sibling)?.slowPool,undefined);
    const idleReplay=t.mock.method(feed as any,"decide");
    notice(99,data,43);assert.equal(feed["tracked"].get(sibling)?.latest?.slot,99);
    assert.equal(idleReplay.mock.callCount(),0);idleReplay.mock.restore();
    const send=ch.send.bind(ch);
    let checked=0;
    let change=()=>httpPool(sibling,pool,100); // A newer slot alone invalidates the signed decision.
    ch.send=(memo,ixs,opts)=>send(memo,ixs,{...opts,beforeSubmit:async()=>{
      assert.ok(ch.account(m).pending);checked++;change();await opts?.beforeSubmit?.();
    }});
    notice(94);await until(()=>!ch.sending.has(m));assert.equal(sends.length,0);
    httpPool(sibling,pool,101);
    change=()=>book(.45,"103");notice(95);await until(()=>!ch.sending.has(m));
    assert.equal(checked,2);assert.equal(sends.length,0);assert.equal(ch.account(m).pending,undefined);assert.equal(feed["tracked"].get(m)!.queued,true);
    ch.send=send;book(.4,"103");
  }
  if (!g) {
    const send=ch.send.bind(ch);
    ch.rpc.getAccountInfoAndContext=async()=>({context:{slot:96},value:{owner:ch.client.programId,
      data:Buffer.from(otherData,"base64"),lamports:1,executable:false}});
    let rechecked=false;
    ch.send=(memo,ixs,opts)=>send(memo,ixs,{...opts,beforeSubmit:async()=>{
      assert.ok(ch.account(m).pending);await ch.market(key);rechecked=true;
    }});
    notice(96);await until(()=>!ch.sending.has(m));
    assert.ok(rechecked);assert.equal(sends.length,0);assert.equal(ch.account(m).pending,undefined);
    ch.send=send;
  }
  notice(98);notice(98,otherData);notice(98);
  await until(()=>!ch.sending.has(m));assert.equal(sends.length,0);
  if (g) {
    const confirmation=ch.confirmationSlot.bind(ch);
    ch.confirmationSlot=(...markets)=>markets.includes(sibling)?102:confirmation(...markets);
    notice(99);await sleep(5);assert.equal(sends.length,0);
    httpPool(sibling,pool,102);
  }
  const walletSlot=ch.walletSlot.bind(ch);
  if (!g) {
    const tracked=feed["tracked"].get(m)!;
    feed["hash"]!.at-=4001;notice(99);assert.equal(tracked.queued,true);
    feed["disconnect"]();feed["connect"]();socket=feed["socket"]!;
    Object.defineProperty(socket,"readyState",{value:WebSocket.OPEN});socket.emit("open");frame({id:1,result:42});
    await feed["refresh"]();notice(99,otherData);assert.equal(tracked.queued,false);assert.equal(tracked.latest,undefined);
    const decisions=t.mock.method(feed as any,"decide");
    tracked.inventory!.at-=c.staleSecs*1000+1;
    notice(100);assert.equal(tracked.queued,true);assert.equal(sends.length,0);
    feed["hash"]!.at-=4001;ch.onBalances!(m,{yes:0,no:0,usdc:25e6},10);
    assert.equal(decisions.mock.callCount(),2);assert.equal(tracked.queued,true);
    feed["disconnect"]();feed["connect"]();socket=feed["socket"]!;
    Object.defineProperty(socket,"readyState",{value:WebSocket.OPEN});socket.emit("open");frame({id:1,result:42});
    ch.onBalances!(m,{yes:0,no:0,usdc:25e6},10);await feed["refresh"]();
    notice(99);assert.equal(decisions.mock.callCount(),2);assert.equal(tracked.latest,undefined);assert.equal(sends.length,0);
    feed["hash"]!.at-=4001;
    notice(100);assert.equal(decisions.mock.callCount(),3);assert.equal(tracked.queued,true);decisions.mock.restore();
  }
  notice(100);notice(100);notice(99);
  if (!g) {
    assert.equal(feed["tracked"].get(m)!.queued,true);assert.equal(sends.length,0);
    ch.walletSlot=()=>11;ch.solSlot=11;await feed["refresh"]();
    ch.solSlot=10;ch.onBalances!(sibling,{yes:0,no:0,usdc:25e6},11);await feed["refresh"]();
    assert.equal(feed["tracked"].get(m)!.queued,true);assert.equal(sends.length,0);
    ch.freeCash=async()=>25e6;
    let releaseCash!:()=>void;
    const held=assert.rejects(ch.send({...action("create",sibling,"fixture",.5,.5,.5)},[],{cost:25e6,beforeSubmit:async()=>{
      await new Promise<void>(resolve=>{releaseCash=resolve;});throw new Error("fixture release");
    }}),/fixture release/);
    await until(()=>!!releaseCash);
    ch.onBalances!(sibling,{yes:0,no:0,usdc:25e6},11);ch.walletSlot=walletSlot;
    assert.equal(ch.reservedCash(),25e6);assert.equal(feed["tracked"].get(m)!.queued,true);assert.equal(sends.length,0);
    clearInterval(feed["timer"]); // Only the release callback can wake this notice.
    releaseCash();await held;
  }
  await until(()=>sends.length===1);
  await assert.rejects(ch.send(action("claim",m,"claim",null,.5,null),[]),/in flight/);
  release();
  await until(()=>sends.length===1 && !ch.sending.has(m));
  assert.equal(balanceReads,1);
  const tx=sends[0], memo=JSON.parse(tx.instructions.at(-1)!.data.toString());
  assert.equal(memo.ref,.62);assert.equal(memo.k,"trade");
  const target=g ? .62/1.02 : .62;
  if (g) assert.match(memo.why,/group sum 1.0000 .*raw ref sum 1.0200, normalized sum 1.0000, normalized target 0.6078/);
  const timing=ch.account(m).pending!.fast!;
  const floor=Number(tx.instructions.at(-2)!.data.readBigUInt64LE(tx.instructions.at(-2)!.data.length-8));
  assert.ok([timing.receivedAt,timing.decidedAt].some(at=>sizeTrade(pool,target,{yes:0,no:0,usdc:25e6,exposure:0},
    c,Math.floor(at/1000)).trade?.minOutput===floor));
  assert.equal(rows.filter(l=>l.event==="fast_skip" && l.m===m).length,1);
  await assert.rejects(ch.send(action("claim",m,"claim",null,.5,null),[]),/pending/);
  book(.72);notice(102);notice(102);assert.equal(sends.length,1);
  finished=true;blockhash=Keypair.generate().publicKey.toBase58();
  let refreshed!:()=>void;
  if (!g) {
    const balances=ch.balances, gate=new Promise<void>(resolve=>{refreshed=resolve;});
    ch.balances=async(k,s)=>{await gate;return balances(k,s);};
  }
  await ch.ready(m);finished=false;
  if (outcome==="expired") {
    expiry=300;await feed["refresh"]();
    notice(190);notice(102);await sleep(5);assert.equal(sends.length,1);
    notice(191);
  } else {
    notice(103);assert.equal(feed["tracked"].get(m)!.queued,true);assert.equal(sends.length,1);
    refreshed();
  }
  await until(()=>sends.length===2 && !ch.sending.has(m));
  assert.equal(ch.account(m).pending?.fast?.triggerSlot,g?191:103);
  assert.equal(JSON.parse(sends[1].instructions.at(-1)!.data.toString()).ref,.72);
  const record=rows.find(l=>l.event==="fast_trade")!;
  assert.equal(record.triggerSlot,100);assert.equal(record.landingSlot,outcome==="confirmed"?101:null);
  assert.equal(record.slotsToLand,outcome==="confirmed"?1:null);
  assert.ok(record.receivedAt<=record.decidedAt && record.decidedAt<=record.sentAt);
  finished=true;await ch.ready(m);
  if (g) {
    await r.status([sibling],"manual","fixture status change");
    const next=feed["socket"]!;
    assert.notEqual(next,socket); next.emit("open");
    assert.equal(subscriptions.length,5);assert.equal(subscriptions[4].params[0],m);
    return;
  }
  let httpSlot=105;
  ch.rpc.getAccountInfoAndContext=async()=>({context:{slot:httpSlot},value:{owner:ch.client.programId,data:Buffer.from(data,"base64"),lamports:1,executable:false}});
  ch.lp=async()=>null;
  pm.market=async()=>parseMarket({slug:"fixture",question:"Fixture?",conditionId:"cond",outcomes:["Yes","No"],
    clobTokenIds:[token,"102"],closed:false,endDate:new Date((now+10000)*1000).toISOString()});
  pm.usable=async()=>pm.cached(token);
  const slow:Transaction[]=[];
  ch.rpc.sendRawTransaction=async bytes=>{slow.push(Transaction.from(bytes));return ch.account(m).pending!.signature;};
  let reservations=0;
  ch.freeCash=async()=>{if (++reservations===1) book(.76);return 25e6;};
  const exposure=ch.account(m).exposure,started=Math.floor(Date.now()/1000);
  book(.74);await track(ch,pm,r,feed);assert.equal(slow.length,1);assert.equal(reservations,2);
  assert.equal(JSON.parse(slow[0].instructions.at(-1)!.data.toString()).ref,.76);
  const encoded=slow[0].instructions.at(-2)!.data,amount=Number(encoded.readBigUInt64LE(encoded.length-16));
  const minimum=Number(encoded.readBigUInt64LE(encoded.length-8));
  assert.ok(Array.from({length:Math.floor(Date.now()/1000)-started+1},(_,i)=>
    sizeTrade(pool,.76,{yes:0,no:0,usdc:25e6,exposure},c,started+i).trade).some(q=>q?.amountIn===amount && q.minOutput===minimum));
  ch.freeCash=async()=>{notice(httpSlot,otherData);return 25e6;};
  await track(ch,pm,r,feed);assert.equal(slow.length,1);assert.equal(ch.account(m).pending,undefined);
  httpSlot++;
  ch.freeCash=async()=>{notice(110);feed.source(m,false);return 25e6;};
  await track(ch,pm,r,feed);assert.equal(slow.length,1);assert.equal(ch.account(m).pending,undefined);
  socket.emit("close");httpSlot=111;ch.freeCash=async()=>25e6;book(.77);
  await track(ch,pm,r,feed);assert.equal(slow.length,2);
  await until(()=>!!feed["socket"] && feed["socket"]!==socket);
  feed["socket"]!.emit("open");assert.equal(subscriptions.length,4);
});
test("terminal subscription rejection admits a fresh HTTP group quote and disables push for that leg",async t=>{
  const c=config({}),ch=new Chain(c,Keypair.generate()),r=new Registry("",true),pm=new Polymarket(c);
  const keys=[ch.client.marketPda(1),ch.client.marketPda(2)],g=ch.client.groupPda(1).toBase58();
  r.entries=keys.map((k,i)=>({v:1,k:"mirror",status:"tracking",m:k.toBase58(),g,label:"group",pm:{slug:"leg"+i,cond:"leg"+i,token:String(i)}}));
  ch.devnetVerified=true;
  ch.rpc.getLatestBlockhashAndContext=async()=>({context:{slot:6},value:{blockhash:PublicKey.default.toBase58(),lastValidBlockHeight:100}});
  ch.rpc.getAccountInfoAndContext=async()=>({context:{slot:6},value:{lamports:1,executable:false,owner:ch.client.programId,data:Buffer.from([1])}});
  t.mock.method(ch.client.program.coder.accounts,"decode",()=>({authority:ch.signer,collateralMint:ch.client.collateralMint}));
  t.mock.method(https,"request",()=>Object.assign(new EventEmitter(),{end(){}}));
  const requests:string[]=[];t.mock.method(WebSocket.prototype,"send",(data:string)=>requests.push(JSON.parse(data).params[0]));
  t.mock.method(WebSocket.prototype,"terminate",function(this:WebSocket){this.emit("close");});
  const feed=new FastPath(ch,pm,r);t.after(()=>{ch.stopping=true;feed.close();});feed.start();
  const socket=feed["socket"]!;Object.defineProperty(socket,"readyState",{value:WebSocket.OPEN});socket.emit("open");
  const frame=(v:unknown)=>socket.emit("message",Buffer.from(JSON.stringify(v)),false);
  frame({id:1,result:41});
  const quote=async()=>ch.quoteCheck(pm,r.entries,null,(await Promise.all(keys.map(k=>ch.market(k)))).map(p=>p!));
  const waiting=await quote();assert.throws(waiting,/current snapshot/);
  frame({id:2,error:{code:-32602}});assert.throws(waiting,/current snapshot/);
  assert.doesNotThrow(await quote());assert.equal(ch.awaitingSubscription!(r.entries[1].m),false);
  feed["disconnect"]();feed["connect"]();feed["socket"]!.emit("open");
  assert.deepEqual(requests,[r.entries[0].m,r.entries[1].m,r.entries[0].m]);
});
test("invalid tracking entries and individual subscription errors leave healthy subscriptions active",t=>{
  t.mock.timers.enable({apis:["setTimeout","setInterval"]});
  const c=config({}),ch=new Chain(c,Keypair.generate()),r=new Registry("",true),pm=new Polymarket(c);
  ch.devnetVerified=true;
  ch.rpc.getLatestBlockhashAndContext=async()=>({context:{slot:1},value:{blockhash:PublicKey.default.toBase58(),lastValidBlockHeight:100}});
  const keys=[1,2,3].map(i=>ch.client.marketPda(i).toBase58());
  const entry=(m:string)=>({v:1,k:"mirror",status:"tracking",g:null,m,label:"test",pm:{slug:"test",cond:"test",token:"1"}} as const);
  r.entries=[entry("bad!"),entry(keys[0]),entry(keys[1])];
  t.mock.method(https,"request",()=>Object.assign(new EventEmitter(),{end(){}}));
  const requests:{id:number;params:[string,unknown]}[]=[];
  t.mock.method(WebSocket.prototype,"send",(data:string)=>{requests.push(JSON.parse(data));});
  t.mock.method(WebSocket.prototype,"terminate",function(this:WebSocket){this.emit("close");});
  const rows:string[]=[];t.mock.method(console,"log",(l:string)=>rows.push(l));
  const feed=new FastPath(ch,pm,r);t.after(()=>{ch.stopping=true;feed.close();});feed.start();
  const socket=feed["socket"]!;socket.emit("open");
  const frame=(v:unknown)=>socket.emit("message",Buffer.from(JSON.stringify(v)),false);
  frame({id:1,error:{code:-32603,message:"/private?api-key=secret"}});frame({id:2,result:100});
  const events:string[]=[];t.mock.method(feed as any,"notice",(m:string)=>events.push(m));
  frame({method:"accountNotification",params:{subscription:100,result:{}}});
  assert.deepEqual(events,[keys[1]]);
  t.mock.timers.tick(999);assert.equal(requests.length,2);t.mock.timers.tick(1);
  assert.equal(requests[2].params[0],keys[0]);frame({id:requests[2].id,error:{code:429}});
  t.mock.timers.tick(1999);assert.equal(requests.length,3);t.mock.timers.tick(1);
  assert.equal(requests[3].params[0],keys[0]);frame({id:requests[3].id,result:101});
  frame({method:"accountNotification",params:{subscription:101,result:{}}});
  frame({method:"accountNotification",params:{subscription:100,result:{}}});
  assert.deepEqual(events,[keys[1],keys[0],keys[1]]);
  ch.atas=()=>{throw new Error("unavailable ATA");};r.entries.push(entry(keys[2]));r.onChange!();
  assert.equal(feed["socket"],socket);assert.equal(feed["tracked"].size,2);
  assert.ok(rows.some(l=>l.includes("bad!")));assert.ok(rows.some(l=>l.includes(keys[2])));
  assert.ok(rows.some(l=>l.includes("RPC -32603")));assert.doesNotMatch(rows.join(""),/private|secret/);
});
for (const ack of [true,false]) test(ack ? "two missed pongs reconnect after an answered ping" : "missing subscription ack terminates at ten seconds",t=>{
  t.mock.timers.enable({apis:["setTimeout","setInterval"]});
  const c=config({}),ch=new Chain(c,Keypair.generate()),r=new Registry("",true);
  r.entries=[{v:1,k:"mirror",status:"tracking",m:ch.client.marketPda(1).toBase58(),g:null,label:"test",pm:{slug:"test",cond:"test",token:"1"}}];
  ch.devnetVerified=true;
  ch.rpc.getLatestBlockhashAndContext=async()=>({context:{slot:1},value:{blockhash:PublicKey.default.toBase58(),lastValidBlockHeight:100}});
  t.mock.method(https,"request",()=>Object.assign(new EventEmitter(),{end(){}}));
  t.mock.method(WebSocket.prototype,"send",()=>{});t.mock.method(WebSocket.prototype,"ping",()=>{});
  let terminated=0;
  t.mock.method(WebSocket.prototype,"terminate",function(this:WebSocket){terminated++;this.emit("close");});
  const feed=new FastPath(ch,new Polymarket(c),r);t.after(()=>{ch.stopping=true;feed.close();});
  feed.start();const socket=feed["socket"]!;socket.emit("open");
  if (ack) {
    socket.emit("message",Buffer.from(JSON.stringify({id:1,result:41})),false);
    t.mock.timers.tick(5000);socket.emit("pong");t.mock.timers.tick(5000);t.mock.timers.tick(5000);
    assert.equal(terminated,0);t.mock.timers.tick(5000);
  } else {t.mock.timers.tick(9999);assert.equal(terminated,0);t.mock.timers.tick(1);}
  assert.equal(terminated,1);t.mock.timers.tick(1000);assert.ok(feed["socket"] && feed["socket"]!==socket);
});
