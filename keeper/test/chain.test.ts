import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createRequire } from "node:module";
import { Connection, Keypair, PublicKey, SendTransactionError, Transaction } from "@solana/web3.js";
import { AccountLayout, TOKEN_PROGRAM_ID, getAssociatedTokenAddressSync } from "@solana/spl-token";
import type { LpPositionAccount } from "@pm-amm/sdk";
import { Chain } from "../src/chain.ts";
import { action } from "../src/memo.ts";
import { config, root } from "../src/config.ts";
import { Polymarket } from "../src/polymarket.ts";
async function setup(t: import("node:test").TestContext,dry = false) {
  const dir = await mkdtemp(join(root,"keeper","test-send-"));
  t.after(async()=>{ await rm(dir,{recursive:true,force:true}); });
  const key = Keypair.generate(), file = join(dir,"state.json"), c = config({DRY_RUN:String(dry)});
  const ch = new Chain(c,key,file), m = ch.client.marketPda(1);
  const send=ch.send.bind(ch);
  // These transport fixtures sign fixed inputs. Integration fixtures supply live quote checks.
  ch.send=(memo,ixs,opts)=>send(memo,ixs,{finalCheck:()=>{},...opts});
  if (!dry) {
    await writeFile(file,JSON.stringify({wallet:key.publicKey.toBase58(),program:c.program,
      accounts:{[m.toBase58()]:{exposure:0,alignedSpend:0}}}));
    await ch.load();
  }
  const buy = action("trade",m.toBase58(),"align group leg to Polymarket at open",.6,.5,.595);
  const ixs = [...ch.atas(m,true),await ch.client.ix.swap({signer:key.publicKey,creatorAuthority:key.publicKey,market:m,
    direction:"usdcToYes",amountIn:100,minOutput:150})];
  ch.rpc.getBalanceAndContext=async()=>({context:{slot:1000},value:1e9});
  ch.freeCash=async()=>1e9-ch.reservedCash();
  ch.rpc.getBlockHeight=async()=>1;
  let height = 1;
  ch.rpc.getLatestBlockhashAndContext = async()=>({context:{slot:height},value:{
    blockhash:ch.client.marketPda(++height).toBase58(),lastValidBlockHeight:100}});
  return {ch,key,c,dir,file,m,buy,ixs};
}
test("push copies use identical signed bytes, drop wrong-genesis endpoints and isolate extra send failures",{timeout:5000},async t=>{
  const {ch,c,m,buy,ixs}=await setup(t);
  const valid="https://relay.example/rpc?api-key=privateFixture", wrong="https://wrong.example/rpc?api-key=privateFixture";
  assert.deepEqual(c.sendUrls,[]);
  assert.deepEqual(config({RPC_URL:"https://devnet.example"}).sendUrls,[c.rpc]);
  assert.deepEqual(config({RPC_URL:"https://devnet.example",SEND_URLS:""}).sendUrls,[]);
  c.sendUrls=config({SEND_URLS:valid+", "+wrong}).sendUrls;
  const logs:string[]=[], checked:string[]=[], copies:Buffer[]=[];
  t.mock.method(console,"log",(line:string)=>logs.push(line));
  t.mock.method(Connection.prototype,"getGenesisHash",async function(this:Connection){
    checked.push(this.rpcEndpoint);return this.rpcEndpoint===wrong ? "other cluster" : "fixture devnet";
  });
  await ch.load(true);
  assert.ok(checked.includes(valid) && checked.includes(wrong));
  assert.ok(logs.some(l=>l.includes("send_endpoint_dropped") && l.includes("wrong.example")));
  let releasePrimary!:()=>void, failCopy!:(error:Error)=>void, started!:()=>void;
  const primaryGate=new Promise<void>(resolve=>{releasePrimary=resolve;});
  const copyStarted=new Promise<void>(resolve=>{started=resolve;});
  const copyResult=new Promise<string>((_,reject)=>{failCopy=reject;});
  const extras:string[]=[];
  t.mock.method(Connection.prototype,"sendRawTransaction",function(this:Connection,bytes:Uint8Array,options:unknown){
    extras.push(this.rpcEndpoint);copies.push(Buffer.from(bytes));assert.deepEqual(options,{skipPreflight:true,maxRetries:2});
    started();return copyResult;
  });
  let primary:Buffer|undefined;
  ch.rpc.sendRawTransaction=async bytes=>{primary=Buffer.from(bytes);await primaryGate;return ch.account(buy.m).pending!.signature;};
  const hash=await ch.rpc.getLatestBlockhashAndContext("confirmed");
  await ch.refreshSol();
  const send=ch.send(buy,ixs,{cost:100,fast:{hash,timing:{triggerSlot:1,receivedAt:Date.now(),decidedAt:Date.now()},availableCash:()=>100}});
  await copyStarted;
  assert.deepEqual(extras,[valid]);assert.deepEqual(copies[0],primary);assert.ok(Transaction.from(copies[0]).verifySignatures());
  releasePrimary();await send;
  const signature=ch.account(buy.m).pending!.signature;
  failCopy(new Error("429 from "+valid));await new Promise<void>(resolve=>setImmediate(resolve));
  assert.ok(logs.some(l=>l.includes("extra_send_error") && l.includes(signature)));
  assert.doesNotMatch(logs.join("\n"),/privateFixture|api-key/);
  ch.rpc.getSignatureStatuses=async signatures=>{
    assert.equal(signatures.length,1);return {context:{slot:3},value:[{slot:3,confirmationStatus:"confirmed",confirmations:1,err:null}]};
  };
  await ch.ready(m.toBase58());assert.equal(ch.account(buy.m).exposure,100);
  await ch.send(buy,ixs,{cost:100});assert.deepEqual(extras,[valid]);
});
test("buy, claim, identical buy stays deduplicated across paths and restart even if pruning stalls or fails",{timeout:5000},async t=>{
  for (const firstFast of [true,false]) {
    const {ch,buy,ixs}=await setup(t),hash=await ch.rpc.getLatestBlockhashAndContext("confirmed");
    let reads:unknown, sends=0,height=hash.value.lastValidBlockHeight;
    ch.rpc.getBlockHeight=async()=>height;
    ch.rpc.getLatestBlockhashAndContext=async opts=>{reads=opts;return {...hash,context:{slot:40}};};
    ch.rpc.sendRawTransaction=async()=>{sends++;return "signature";};
    ch.rpc.getSignatureStatuses=async()=>({context:{slot:40},value:[{slot:40,confirmationStatus:"confirmed",confirmations:1,err:null}]});
    const fast={hash,timing:{triggerSlot:1,receivedAt:1,decidedAt:1},availableCash:()=>100};
    await ch.refreshSol();
    await ch.send(buy,ixs,{cost:100,fast:firstFast?fast:undefined});await ch.ready(buy.m);
    const first=Object.keys(ch.account(buy.m).landedSignatures!)[0];
    let failHeight!:(error:Error)=>void;
    ch.rpc.getBlockHeight=()=>new Promise((_,reject)=>{failHeight=reject;});
    await ch.send({...buy,k:"claim"},[],{cost:-1});
    assert.equal(ch.account(buy.m).exposure,99);assert.equal(ch.account(buy.m).pending,undefined);assert.equal(ch.account(buy.m).confirmedSlot,40);
    failHeight(new Error("finalized height unavailable"));await ch.load();
    assert.equal(Object.keys(ch.account(buy.m).landedSignatures!).length,2);
    await assert.rejects(ch.send(buy,ixs,{cost:100,fast:firstFast?undefined:fast}),/fresh signing blockhash/);
    if (firstFast) assert.deepEqual(reads,{commitment:"confirmed",minContextSlot:40});
    assert.equal(sends,2);assert.equal(ch.account(buy.m).exposure,99);assert.equal(ch.account(buy.m).pending,undefined);
    height++;hash.value={blockhash:Keypair.generate().publicKey.toBase58(),lastValidBlockHeight:height+100};
    ch.rpc.getBlockHeight=async()=>height;
    await ch.send(buy,ixs,{cost:100});await ch.drain();assert.equal(ch.account(buy.m).landedSignatures![first],undefined);
    assert.equal(Object.keys(ch.account(buy.m).landedSignatures!).length,1);
  }
});
test("pruning during preparation leaves the journal object intact and the next reservation removes expired signatures",async t=>{
  const {ch,buy,ixs,file}=await setup(t);
  ch.rpc.sendRawTransaction=async()=>"sent";
  ch.rpc.getSignatureStatuses=async()=>({context:{slot:5},value:[{slot:5,confirmationStatus:"confirmed",confirmations:1,err:null}]});
  await ch.send(buy,ixs,{cost:1});
  let height!:(n:number)=>void;
  ch.rpc.getBlockHeight=()=>new Promise(resolve=>{height=resolve;});
  await ch.send({...buy,k:"claim"},[]);
  const original=ch.account(buy.m);
  ch.rpc.getBlockHeight=async()=>101;
  ch.rpc.getLatestBlockhashAndContext=async()=>{
    height(101);await new Promise<void>(r=>setImmediate(r));
    assert.equal(ch.account(buy.m),original);
    return {context:{slot:6},value:{blockhash:Keypair.generate().publicKey.toBase58(),lastValidBlockHeight:201}};
  };
  ch.rpc.sendRawTransaction=async()=>{
    const disk=JSON.parse(await readFile(file,"utf8"));
    assert.deepEqual(disk.accounts[buy.m].landedSignatures,{});assert.equal(disk.finalizedHeight,101);
    return "sent";
  };
  await ch.send(buy,ixs,{cost:1});await ch.drain();
  assert.deepEqual(Object.values(ch.account(buy.m).landedSignatures!),[201]);
});
test("a confirmed signature omitted at a later finalized height cannot be charged again after restart",async t=>{
  const {ch,buy,ixs,key,file,c}=await setup(t),hash=await ch.rpc.getLatestBlockhashAndContext("confirmed");
  const fast={hash,timing:{triggerSlot:1,receivedAt:1,decidedAt:1},availableCash:()=>100};
  await ch.refreshSol();
  let sends=0;
  ch.rpc.sendRawTransaction=async()=>{sends++;return "sent";};
  ch.rpc.getSignatureStatuses=async()=>({context:{slot:5},value:[{slot:5,confirmations:1,confirmationStatus:"confirmed",err:null}]});
  await ch.send(buy,ixs,{cost:1,fast});
  ch["finalizedHeight"]=hash.value.lastValidBlockHeight+1;
  await ch.ready(buy.m);
  const restored=new Chain(c,key,file);await restored.load();restored.rpc=ch.rpc;await restored.refreshSol();
  assert.deepEqual(restored.account(buy.m).landedSignatures,{});
  await assert.rejects(restored.send(buy,ixs,{cost:1,fast,finalCheck:()=>{}}),/fresh signing blockhash/);
  assert.equal(sends,1);assert.equal(restored.account(buy.m).exposure,1);assert.equal(restored.reservedCash(),0);
});
test("signing windows advance across restart even without finalized heights and both paths reject older windows",async t=>{
  const {ch,buy,ixs,key,file,c}=await setup(t);
  let expiry=100,sends=0;
  ch.rpc.getLatestBlockhashAndContext=async()=>({context:{slot:5},value:{blockhash:Keypair.generate().publicKey.toBase58(),lastValidBlockHeight:expiry}});
  ch.rpc.getBlockHeight=async()=>{throw new Error("height unavailable");};
  ch.rpc.sendRawTransaction=async()=>{sends++;return "sent";};
  ch.rpc.getSignatureStatuses=async()=>({context:{slot:5},value:[{slot:5,confirmationStatus:"confirmed",confirmations:1,err:null}]});
  for (;expiry<=103;expiry++) {
    await ch.send(buy,ixs,{cost:1});
    assert.deepEqual(Object.values(ch.account(buy.m).landedSignatures!),[expiry]);
  }
  await ch.drain();
  const resumed=new Chain(c,key,file);await resumed.load();resumed.rpc=ch.rpc;resumed.freeCash=ch.freeCash;
  expiry=102;const hash=await ch.rpc.getLatestBlockhashAndContext("confirmed");
  for (const fast of [undefined,{hash,timing:{triggerSlot:5,receivedAt:1,decidedAt:1},availableCash:()=>10}])
    await assert.rejects(resumed.send(buy,ixs,{cost:1,fast}),/fresh signing blockhash/);
  assert.equal(sends,4);assert.equal(resumed.account(buy.m).signingExpiry,103);assert.equal(resumed.reservedCash(),0);
});
test("final gate releases a funded reservation on lost SOL eligibility and cannot release a replacement reservation",async t=>{
  const {ch,buy,ixs}=await setup(t);
  let discarded=0,sends=0;
  ch.onDiscard=()=>{discarded++;};ch.rpc.sendRawTransaction=async()=>{sends++;return "sent";};
  await assert.rejects(ch.send(buy,ixs,{cost:1,beforeSubmit:async()=>{
    assert.equal(ch.reservedCash(),1);queueMicrotask(()=>{ch.canSpend=false;});
  }}),/SOL balance/);
  assert.equal(ch.account(buy.m).pending,undefined);
  await ch.refreshSol();
  await assert.rejects(ch.send(buy,ixs,{cost:2,finalCheck:undefined}),/Missing signed quote inputs/);
  assert.equal(ch.reservedCash(),0);
  await assert.rejects(ch.send(buy,ixs,{cost:2,beforeSubmit:async()=>{
    const a=ch.account(buy.m);a.pending={...a.pending!};
  }}),/reservation no longer active/);
  assert.equal(ch.account(buy.m).pending?.cost,2);assert.equal(sends,0);assert.equal(discarded,3);
});
test("expiry after reservation discards a slow or fast send before broadcast",async t=>{
  for (const fastPath of [false,true]) for (const persisted of [false,true]) {
    const {ch,buy,ixs}=await setup(t),hash=await ch.rpc.getLatestBlockhashAndContext("confirmed");
    const fast=fastPath ? {hash,timing:{triggerSlot:1,receivedAt:1,decidedAt:1},availableCash:()=>100} : undefined;
    await ch.refreshSol();
    let discarded=0,sends=0;ch.onDiscard=()=>{discarded++;};
    ch.rpc.sendRawTransaction=async()=>{sends++;throw new Error("expired packet broadcast");};
    await assert.rejects(ch.send(buy,ixs,{cost:1,fast,beforeSubmit:async()=>{
      assert.equal(ch.reservedCash(),1);
      const end=ch.account(buy.m).pending!.lastValidBlockHeight;
      if (persisted) await ch["update"](s=>({...s,expiredThrough:end}));
      else ch["finalizedHeight"]=end+1;
    }}),/fresh signing blockhash/);
    assert.equal(sends,0);assert.equal(discarded,1);assert.equal(ch.reservedCash(),0);
    assert.equal(ch.account(buy.m).pending,undefined);assert.equal(ch.account(buy.m).exposure,0);
  }
});
test("a rejected push send holds the market lock until its journal timing write settles",async t=>{
  const {ch,buy,ixs}=await setup(t),hash=await ch.rpc.getLatestBlockhashAndContext("confirmed");
  await ch.refreshSol();
  let release!:()=>void,started!:()=>void,unlocks=0;
  const gate=new Promise<void>(resolve=>{release=resolve;});
  const writing=new Promise<void>(resolve=>{started=resolve;});
  ch.onUnlock=()=>{unlocks++;};
  ch.rpc.sendRawTransaction=async()=>{
    void ch["update"](async s=>{started();await gate;return s;}); // Hold the timing write in the journal queue.
    throw new Error("primary send rejected");
  };
  const send=assert.rejects(ch.send(buy,ixs,{cost:1,fast:{
    hash,timing:{triggerSlot:1,receivedAt:1,decidedAt:1},availableCash:()=>100}}),/primary send rejected/);
  await writing;await new Promise<void>(r=>setImmediate(r));
  try {
    assert.equal(ch.sending.has(buy.m),true);assert.equal(unlocks,0);
    await assert.rejects(ch.ready(buy.m),/in flight/);
  } finally {release();await send;await ch["writes"];}
  assert.equal(ch.sending.has(buy.m),false);assert.equal(unlocks,1);
  assert.ok(ch.account(buy.m).pending?.fast?.sentAt);assert.equal(ch.reservedCash(),1);
});
test("concurrent positive-cost reservations enforce wallet cash and the top-up reserve",async t=>{
  const {ch,buy,ixs}=await setup(t);
  ch.freeCash=async()=>150-ch.reservedCash();
  ch.rpc.sendRawTransaction=async()=>{throw new Error("ambiguous");};
  const outcomes=await Promise.allSettled([ch.send(buy,ixs,{cost:100}),
    ch.send({...buy,k:"create",m:ch.client.marketPda(2).toBase58()},[],{cost:100})]);
  assert.deepEqual(outcomes.map(o=>o.status==="rejected" && o.reason.message).sort(),["Wallet cash exhausted","ambiguous"]);
  const third={...buy,k:"create" as const,m:ch.client.marketPda(3).toBase58()};
  await assert.rejects(ch.send(third,[],{cost:50,keepCash:1}),/cash exhausted/);
  assert.equal(ch.reservedCash(),100);
});
test("shutdown drains pending reconciliation, submission and journal writes before releasing ownership",async t=>{
  const {ch,buy,ixs,key,c,file}=await setup(t);
  ch.rpc.sendRawTransaction=async()=>{throw new Error("unknown");};
  await assert.rejects(ch.send(buy,ixs,{cost:1}),/unknown/);
  let status!:()=>void, sent!:()=>void, entered!:()=>void;
  const arrived=new Promise<void>(r=>{entered=r;});
  ch.rpc.getSignatureStatuses=async()=>{await new Promise<void>(r=>{status=r;});
    return {context:{slot:40},value:[{slot:40,confirmationStatus:"confirmed",confirmations:1,err:null}]};};
  const reconciliation=ch.ready(buy.m);
  ch.rpc.sendRawTransaction=async()=>{entered();await new Promise<void>(r=>{sent=r;});throw new Error("unknown");};
  const other=ch.client.marketPda(2).toBase58();
  const submit=assert.rejects(ch.send({...buy,k:"create",m:other},[],{cost:1}),/unknown/);
  await arrived;let drained=false;const drain=ch.drain().then(()=>{drained=true;});
  status();await reconciliation;assert.equal(drained,false);
  sent();await submit;await drain;
  const disk=new Chain(c,key,file);await disk.load();
  assert.equal(disk.account(buy.m).exposure,1);assert.equal(disk.account(other).pending?.cost,1);
  await assert.rejects(ch.ready(other),/stopping/);
});
test("SOL refresh retains verified eligibility during reads and ignores stale responses and failures",async t=>{
  const {ch}=await setup(t);
  let resolve!:(v:{context:{slot:number};value:number})=>void, reject!:(e:Error)=>void;
  await ch.refreshSol();
  ch.rpc.getBalanceAndContext=()=>new Promise((ok,fail)=>{resolve=ok;reject=fail;});
  const old=ch.refreshSol(),failOld=reject;
  const fresh=ch.refreshSol();assert.equal(ch.canSpend,true);
  resolve({context:{slot:1010},value:1e9});await fresh;
  failOld(new Error("old failure"));await assert.rejects(old);assert.equal(ch.canSpend,true);
  const late=ch.refreshSol();resolve({context:{slot:1005},value:0});await late;
  assert.equal(ch.solSlot,1010);assert.equal(ch.canSpend,true);
  const failed=ch.refreshSol();reject(new Error("latest failure"));await assert.rejects(failed);assert.equal(ch.canSpend,false);
});
test("verification and submission reject redirects and keep provider response bodies and paths out of logs",async t=>{
  const {ch,buy,ixs,c}=await setup(t),extra="https://extra.example/private?key=secret",rows:string[]=[];
  c.sendUrls=[extra];
  t.mock.method(console,"log",(line:string)=>rows.push(line));
  t.mock.method(globalThis,"fetch",async(input:string,init:RequestInit)=>{
    assert.equal(init.redirect,"error");
    const req=JSON.parse(String(init.body));
    if (input===extra || req.method==="sendTransaction")
      return new Response("provider echoed /private?key=secret and api-key=secret",{status:403});
    return Response.json({jsonrpc:"2.0",id:req.id,result:"devnet"});
  });
  await ch.load(true);
  assert.ok(rows.some(l=>l.includes("extra.example HTTP 403")));
  await assert.rejects(ch.send(buy,ixs,{cost:1}),{message:"api.devnet.solana.com HTTP 403"});
  assert.doesNotMatch(rows.join(""),/private|secret|api-key/);
});
test("ambiguous send reserves the spend across restart until confirmed, without resubmission",async t=>{
  const {ch,key,c,file,m,buy,ixs} = await setup(t);
  let sends = 0;
  ch.rpc.sendRawTransaction = async raw=>{
    sends++; const tx = Transaction.from(raw); assert.ok(tx.verifySignatures());
    assert.deepEqual(JSON.parse(tx.instructions.at(-1)!.data.toString()),buy);
    throw new Error("connection lost");
  };
  await assert.rejects(ch.send(buy,ixs,{cost:100,align:100}),/connection lost/);
  const restored = new Chain(c,key,file); await restored.load();
  let confirmed=false,height=9;
  restored.rpc.getEpochInfo = async()=>({absoluteSlot:height,blockHeight:height,epoch:0,slotIndex:height,slotsInEpoch:200});
  restored.rpc.getSignatureStatuses = async(_,opts)=>{
    if (opts?.searchTransactionHistory) throw Object.assign(new Error("Transaction history is not available"),{code:-32011});
    assert.equal(opts?.searchTransactionHistory,false);
    return {context:{slot:2},value:[confirmed ? {slot:2,confirmations:1,confirmationStatus:"confirmed",err:null} : null]};
  };
  await assert.rejects(restored.ready(m.toBase58()),/pending/);
  await assert.rejects(restored.send(buy,ixs,{cost:100,align:100}),/pending/);
  height=restored.account(buy.m).pending!.lastValidBlockHeight+1;
  confirmed=true;
  await restored.ready(m.toBase58()); await restored.ready(m.toBase58());
  assert.deepEqual(restored.account(m.toBase58()),{exposure:100,alignedSpend:100,confirmedSlot:2,signingExpiry:100,landedSignatures:{[ch.account(m.toBase58()).pending!.signature]:100}}); assert.equal(sends,1);
});
test("explicit history unavailability after finalized expiry consumes the reservation conservatively",async t=>{
  const {ch,buy,ixs}=await setup(t);
  t.mock.timers.enable({apis:["Date"],now:Date.now()});
  ch.rpc.sendRawTransaction=async()=>{throw new Error("submission timeout");};
  let height=100,code=-32011,detail="Transaction history is not available from this node";
  ch.rpc.getEpochInfo=async commitment=>{
    assert.equal(commitment,"finalized");
    return {absoluteSlot:120,blockHeight:height,epoch:0,slotIndex:120,slotsInEpoch:200};
  };
  let historyCalls=0;
  t.mock.method(globalThis,"fetch",async (_:unknown,init:RequestInit)=>{
    const req=JSON.parse(init.body as string);assert.equal(req.method,"getSignatureStatuses");
    if (!req.params[1].searchTransactionHistory)
      return Response.json({jsonrpc:"2.0",id:req.id,result:{context:{slot:120},value:[null]}});
    historyCalls++;
    return Response.json({jsonrpc:"2.0",id:req.id,error:{code,message:detail}});
  });
  await assert.rejects(ch.send(buy,ixs,{cost:100,align:100}),/timeout/);
  await assert.rejects(ch.ready(buy.m),/pending/);assert.equal(historyCalls,0);
  height++;code=429;detail="rate limited";
  await assert.rejects(ch.ready(buy.m),/429/);assert.equal(ch.reservedCash(),100);
  code=-32011;detail="unavailable";
  t.mock.timers.tick(ch.c.loopSecs*1000);
  await ch.ready(buy.m);await ch.ready(buy.m);
  assert.equal(ch.reservedCash(),0);assert.equal(ch.account(buy.m).pending,undefined);
  assert.equal(ch.account(buy.m).exposure,100);assert.equal(ch.account(buy.m).alignedSpend,100);
  code=-32602;detail="Transaction history is not available on this node";
  ch.rpc.getLatestBlockhashAndContext=async()=>({context:{slot:120},value:{blockhash:ch.client.marketPda(3).toBase58(),lastValidBlockHeight:height+1}});
  await assert.rejects(ch.send({...buy,k:"redeem"},ixs,{cost:-50}),/timeout/);
  height=ch.account(buy.m).pending!.lastValidBlockHeight+1;
  await ch.ready(buy.m);assert.equal(ch.account(buy.m).exposure,100);assert.equal(ch.account(buy.m).pending,undefined);
});
test("fast and slow callers share each pending signature lookup and its result",async t=>{
  const {ch,buy,ixs}=await setup(t),hash=await ch.rpc.getLatestBlockhashAndContext("confirmed");
  ch.rpc.sendRawTransaction=async()=>"sent";
  await ch.refreshSol();
  await ch.send(buy,ixs,{cost:100,fast:{hash,timing:{triggerSlot:1,receivedAt:1,decidedAt:1},availableCash:()=>100}});
  const signature=ch.account(buy.m).pending!.signature;
  for (const fail of [true,false]) {
    let release!:()=>void,calls=0;
    const gate=new Promise<void>(resolve=>{release=resolve;});
    const error=new Error("status unavailable");
    ch.rpc.getSignatureStatuses=async signatures=>{
      assert.deepEqual(signatures,[signature]);calls++;await gate;
      if (fail) throw error;
      return {context:{slot:5},value:[{slot:5,confirmations:1,confirmationStatus:"confirmed",err:null}]};
    };
    const both=Promise.allSettled([ch.ready(buy.m),ch.ready(buy.m,true)]);
    await new Promise<void>(resolve=>setImmediate(resolve));
    assert.equal(ch.reservedCash(),100);release();
    const results=await both;
    assert.deepEqual(results,fail ? Array(2).fill({status:"rejected",reason:error}) : Array(2).fill({status:"fulfilled",value:undefined}));
    assert.equal(calls,1);assert.equal(ch.account(buy.m).exposure,fail ? 0 : 100);
  }
});
test("restart rejects both signing paths through the finalized height that proved expiry",async t=>{
  for (const found of [false,true]) {
    const {ch,buy,ixs,key,file,c}=await setup(t);
    ch.rpc.sendRawTransaction=async()=>{throw new Error("submission timeout");};
    await assert.rejects(ch.send(buy,ixs,{cost:1}),/timeout/);
    const height=ch.account(buy.m).pending!.lastValidBlockHeight+10;
    ch.rpc.getEpochInfo=async()=>({absoluteSlot:120,blockHeight:height,epoch:0,slotIndex:120,slotsInEpoch:200});
    ch.rpc.getSignatureStatuses=async(_,opts)=>({context:{slot:120},value:[found && opts?.searchTransactionHistory ?
      {slot:90,confirmations:null,confirmationStatus:"finalized",err:null} : null]});
    await ch.ready(buy.m);
    const resumed=new Chain(c,key,file);await resumed.load();resumed.rpc=ch.rpc;
    assert.equal(resumed.account(buy.m).signingExpiry,height);
    let sends=0,expiry=height-1;
    resumed.rpc.sendRawTransaction=async()=>{sends++;return "sent";};
    resumed.rpc.getLatestBlockhashAndContext=async()=>({context:{slot:120},value:{blockhash:key.publicKey.toBase58(),lastValidBlockHeight:expiry}});
    resumed.rpc.getSignatureStatuses=async()=>({context:{slot:120},value:[{slot:120,confirmations:1,confirmationStatus:"confirmed",err:null}]});
    for (;expiry<=height;expiry++) {
      const hash=await resumed.rpc.getLatestBlockhashAndContext("confirmed");
      for (const fast of [undefined,{hash,timing:{triggerSlot:120,receivedAt:1,decidedAt:1},availableCash:()=>0}])
        await assert.rejects(resumed.send({...buy,k:"claim"},[],{finalCheck:()=>{},fast}),/fresh signing blockhash/);
      await assert.rejects(resumed.send({...buy,k:"create",m:ch.client.marketPda(2).toBase58()},[]),/fresh signing blockhash/);
    }
    assert.equal(sends,0);assert.equal(resumed.account(buy.m).pending,undefined);
    await resumed.send({...buy,k:"claim"},[],{finalCheck:()=>{}});
    assert.equal(sends,1);
  }
});
test("swap signing and its persisted reservation use the final prepared amount and output floor",async t=>{
  const {ch,key,c,file,m,buy,ixs}=await setup(t);
  let prepared=0;
  const final=action("trade",buy.m,"buy underpriced outcome with mUSDC",.65,.53,.645);
  ch.rpc.sendRawTransaction=async bytes=>{
    const tx=Transaction.from(bytes), ix=tx.instructions.at(-2)!;
    assert.ok(tx.verifySignatures()); assert.equal(prepared,1);
    assert.deepEqual(JSON.parse(tx.instructions.at(-1)!.data.toString()),final);
    assert.equal(ix.data.readBigUInt64LE(ix.data.length-16),73n);
    assert.equal(ix.data.readBigUInt64LE(ix.data.length-8),91n);
    const disk=new Chain(c,key,file); await disk.load();
    const pending=disk.account(buy.m).pending!;
    const {utils}=createRequire(import.meta.url)("@anchor-lang/core");
    assert.equal(pending.signature,utils.bytes.bs58.encode(tx.signature)); assert.equal(pending.cost,73);
    throw new Error("ambiguous send");
  };
  await assert.rejects(ch.send(buy,ixs,{cost:100,prepareSwap:async()=>{
    prepared++;
    const swap=await ch.client.ix.swap({signer:key.publicKey,creatorAuthority:key.publicKey,market:m,
      direction:"usdcToYes",amountIn:73,minOutput:91});
    return {memo:final,ixs:[swap],cost:73,align:0,validUntil:Date.now()+1000};
  }}),/ambiguous send/);
});
test("follow-up deposit simulates the signed packet, persists compute failure once, and retries on band re-entry",async t=>{
  const {ch,m,file,key,c}=await setup(t), market=m.toBase58();
  const ix=await ch.client.ix.depositLiquidity({market:m,signer:ch.signer,amount:1000});
  const memo=action("deposit",market,"top up liquidity",.105,.105,.105);
  let price=.105, simulations=0, submissions=0, simulated:Uint8Array|undefined;
  const opts={cost:1000,followupPrice:()=>price,expectedDeposit:2000};
  const rows:string[]=[];t.mock.method(console,"log",(line:string)=>rows.push(JSON.parse(line).event));
  ch.rpc.simulateTransaction=async(tx,config)=>{
    simulations++;assert.ok("signatures" in tx);simulated=tx.serialize();
    assert.ok(config && "sigVerify" in config && config.sigVerify);
    const packet=Transaction.from(simulated);
    assert.ok(packet.verifySignatures());assert.equal(packet.instructions[0].data.readUInt32LE(1),1_400_000);
    assert.deepEqual(packet.instructions[1].data,ix.data);
    return {context:{slot:4},value:{err:{InstructionError:[1,"ProgramFailedToComplete"]},logs:null,accounts:null,unitsConsumed:1400000}};
  };
  ch.rpc.sendRawTransaction=async()=>{submissions++;return "sig";};
  await ch.send(memo,[ix],opts);await ch.send(memo,[ix],opts);
  assert.equal(simulations,1);assert.equal(submissions,0);assert.equal(ch.account(market).exposure,0);
  assert.equal(ch.account(market).pending,undefined);assert.deepEqual(ch.account(market).deposit_infeasible,{price:.105,outside:true});
  const resumed=new Chain(c,key,file);await resumed.load();
  assert.equal(await resumed.depositBlocked(market,.1),true);
  price=.15;ch.rpc.simulateTransaction=async()=>{
    simulations++;return {context:{slot:5},value:{err:{InstructionError:[1,"Other"]},logs:["Program failed: exceeded CUs meter"]}};
  };
  await ch.send(memo,[ix],opts);await ch.send(memo,[ix],opts);
  assert.equal(simulations,2);assert.deepEqual(ch.account(market).deposit_infeasible,{price:.15,outside:false});
  assert.equal(rows.filter(e=>e==="deposit_infeasible").length,1);
  assert.equal(await ch.depositBlocked(market,.86),true);
  price=.85;
  ch.rpc.simulateTransaction=async tx=>{simulations++;simulated=tx.serialize();return {context:{slot:6},value:{err:null,logs:[]}};};
  ch.rpc.sendRawTransaction=async bytes=>{submissions++;assert.deepEqual(Buffer.from(bytes),Buffer.from(simulated!));return "sig";};
  ch.rpc.getSignatureStatuses=async()=>({context:{slot:7},value:[{slot:7,err:null,confirmationStatus:"confirmed",confirmations:1}]});
  await ch.send(memo,[ix],opts);assert.equal(submissions,1);assert.equal(simulations,3);
  assert.equal(ch.account(market).exposure,1000);assert.equal(ch.account(market).deposit_infeasible,undefined);
  ch.rpc.simulateTransaction=async()=>({context:{slot:8},value:{err:{InstructionError:[1,{Custom:6001}]},logs:[]}});
  await assert.rejects(ch.send(memo,[ix],opts),/simulation failed/);
  assert.equal(submissions,1);assert.equal(ch.account(market).deposit_infeasible,undefined);assert.equal(ch.account(market).pending,undefined);
});
test("a definite simulation failure gets at most one newly signed retry",async t=>{
  const {ch,m,buy,ixs} = await setup(t);
  const hashes: (string|undefined)[] = [];
  ch.rpc.sendRawTransaction = async raw=>{
    hashes.push(Transaction.from(raw).recentBlockhash);
    throw new SendTransactionError({action:"simulate",signature:"",transactionMessage:"slippage",logs:["Program failed"]});
  };
  await assert.rejects(ch.send(buy,ixs,{cost:100,align:100}),/Simulation failed/);
  assert.equal(hashes.length,2); assert.notEqual(hashes[0],hashes[1]);
  assert.deepEqual(ch.account(m.toBase58()),{exposure:0,alignedSpend:0,signingExpiry:100});
});
test("only RPC -32002 or simulation logs authorize a fresh signature",async t=>{
  const {ch,m,buy,ixs}=await setup(t);
  let code=-32002, sends=0;
  t.mock.method(globalThis,"fetch",async (_:unknown,init:RequestInit)=>{
    const request=JSON.parse(init.body as string);
    assert.equal(init.redirect,"error");
    assert.equal(request.method,"sendTransaction"); sends++;
    return Response.json({id:request.id,jsonrpc:"2.0",error:{code,message:"/rpc/path?api-key=fixture-key echoed api-key=fixture-key"}});
  });
  await assert.rejects(ch.send(buy,ixs,{cost:100}),{message:"api.devnet.solana.com RPC -32002"});
  assert.equal(sends,2); assert.equal(ch.account(m.toBase58()).pending,undefined);
  code=429; await assert.rejects(ch.send(buy,ixs,{cost:100}),{message:"api.devnet.solana.com RPC 429"});
  assert.equal(sends,3); assert.equal(ch.account(m.toBase58()).pending?.cost,100);
});
test("submission abort deadline is 20 seconds and the reservation survives the timeout",async t=>{
  const {ch,buy,ixs}=await setup(t), controller=new AbortController();
  t.mock.method(AbortSignal,"timeout",(ms:number)=>{assert.equal(ms,20_000); return controller.signal;});
  t.mock.method(globalThis,"fetch",async (_:unknown,init:RequestInit)=>{
    assert.equal(init.signal,controller.signal); controller.abort(new Error("submission timeout")); throw init.signal!.reason;
  });
  await assert.rejects(ch.send(buy,ixs,{cost:100}),{message:"api.devnet.solana.com"});
  assert.ok(ch.account(buy.m).pending?.signature);
});
test("absent seed signatures debit the reservation even with covered history or a missing LP deposit",async t=>{
  for (const previous of [0,5000]) {
    const {ch,m,buy,ixs}=await setup(t);
    ch.rpc.sendRawTransaction=async()=>{throw new Error("timeout");};
    await assert.rejects(ch.send({...buy,k:"deposit"},ixs,{cost:2000,expectedDeposit:previous+2000}),/timeout/);
    ch.rpc.getEpochInfo=async()=>({absoluteSlot:120,blockHeight:110,epoch:0,slotIndex:120,slotsInEpoch:200});
    ch.rpc.getSignatureStatuses=async(_,opts)=>{
      if (previous && opts?.searchTransactionHistory) throw Object.assign(new Error("history unavailable"),{code:-32011});
      return {context:{slot:120},value:[null]};
    };
    ch.rpc.getFirstAvailableBlock=async()=>0;
    ch.rpc.getMinimumLedgerSlot=async()=>0;
    ch.lp=async()=>null;
    await ch.ready(m.toBase58());await ch.ready(m.toBase58());
    assert.equal(ch.account(buy.m).exposure,2000);assert.equal(ch.account(buy.m).pending,undefined);
  }
});
test("expired ambiguous buys debit once the absence lookup covers the finalized context",async t=>{
  const {ch,m,buy,ixs} = await setup(t);
  ch.rpc.sendRawTransaction = async()=>{throw new Error("connection lost");};
  await assert.rejects(ch.send(buy,ixs,{cost:100,align:100}),/connection lost/);
  ch.rpc.getSignatureStatuses = async()=>({context:{slot:110},value:[null]});
  ch.rpc.getEpochInfo = async()=>({absoluteSlot:120,blockHeight:110,epoch:0,slotIndex:120,slotsInEpoch:200});
  ch.rpc.getFirstAvailableBlock = async()=>0;
  ch.rpc.getMinimumLedgerSlot = async()=>ch.account(buy.m).pending!.slot+1;
  await assert.rejects(ch.ready(m.toBase58()),/pending/); assert.ok(ch.account(m.toBase58()).pending);
  ch.rpc.getSignatureStatuses = async()=>({context:{slot:120},value:[null]});
  await ch.ready(m.toBase58());
  assert.deepEqual(ch.account(m.toBase58()),{exposure:100,alignedSpend:100,confirmedSlot:120,signingExpiry:110});
});
test("processed failure during reconciliation and a legacy failedSignature cannot waive the debit after restart",async t=>{
  const {ch,key,c,file,buy,ixs}=await setup(t);
  ch.rpc.sendRawTransaction=async()=>{throw new Error("connection lost");};
  await assert.rejects(ch.send(buy,ixs,{cost:100,align:100}),/connection lost/);
  const exact=ch.account(buy.m).pending!.signature;
  ch.rpc.getSignatureStatuses=async signatures=>{
    assert.deepEqual(signatures,[exact]);
    return {context:{slot:80},value:[{slot:80,err:{InstructionError:[0,{Custom:1}]},confirmationStatus:"processed",confirmations:0}]};
  };
  ch.rpc.getEpochInfo=async()=>({absoluteSlot:80,blockHeight:80,epoch:0,slotIndex:80,slotsInEpoch:200});
  await assert.rejects(ch.ready(buy.m),/pending/);assert.equal(ch.reservedCash(),100);
  const legacy=JSON.parse(await readFile(file,"utf8"));
  assert.equal(legacy.accounts[buy.m].failedSignature,undefined);
  legacy.accounts[buy.m].failedSignature=exact;await writeFile(file,JSON.stringify(legacy));
  const restored=new Chain(c,key,file);await restored.load();
  restored.rpc.getSignatureStatuses=async()=>({context:{slot:120},value:[null]});
  restored.rpc.getEpochInfo=async()=>({absoluteSlot:120,blockHeight:110,epoch:0,slotIndex:120,slotsInEpoch:200});
  await restored.ready(buy.m);await restored.ready(buy.m);assert.equal(restored.reservedCash(),0);
  assert.equal(restored.account(buy.m).exposure,100);assert.equal(restored.account(buy.m).alignedSpend,100);
});
test("a processed failure seen by the send poll still debits an absent signature after expiry",async t=>{
  const {ch,buy,ixs}=await setup(t);
  ch.rpc.sendRawTransaction=async()=>"sent";
  ch.rpc.getBlockHeight=async()=>101;
  ch.rpc.getSignatureStatuses=async signatures=>{
    assert.deepEqual(signatures,[ch.account(buy.m).pending!.signature]);
    return {context:{slot:100},value:[{slot:98,err:"AccountInUse",confirmationStatus:"processed",confirmations:0}]};
  };
  await assert.rejects(ch.send(buy,ixs,{cost:100}),/pending/);assert.equal(ch.reservedCash(),100);
  ch.rpc.getSignatureStatuses=async()=>({context:{slot:120},value:[null]});
  ch.rpc.getEpochInfo=async()=>({absoluteSlot:120,blockHeight:110,epoch:0,slotIndex:120,slotsInEpoch:200});
  await ch.ready(buy.m);assert.equal(ch.reservedCash(),0);assert.equal(ch.account(buy.m).exposure,100);
});
test("confirmed and finalized failures waive the debit on send polling and reconciliation",async t=>{
  for (const confirmationStatus of ["confirmed","finalized"] as const) {
    const {ch,buy,ixs}=await setup(t);
    ch.rpc.getSignatureStatuses=async signatures=>{
      assert.deepEqual(signatures,[ch.account(buy.m).pending!.signature]);
      return {context:{slot:98},value:[{slot:98,err:"AccountInUse",confirmationStatus,confirmations:1}]};
    };
    ch.rpc.sendRawTransaction=async()=>"sent";
    await assert.rejects(ch.send(buy,ixs,{cost:100}),/Transaction failed/);
    assert.equal(ch.reservedCash(),0);assert.equal(ch.account(buy.m).exposure,0);
    ch.rpc.sendRawTransaction=async()=>{throw new Error("connection lost");};
    await assert.rejects(ch.send(buy,ixs,{cost:100}),/connection lost/);
    assert.equal(ch.reservedCash(),100);await ch.ready(buy.m);
    assert.equal(ch.reservedCash(),0);assert.equal(ch.account(buy.m).exposure,0);
  }
});
test("balance replies must match the requested account count before decoding",async t=>{
  const {ch,m}=await setup(t);
  let count=2,decoded=0,published=0;
  ch.rpc.getMultipleAccountsInfoAndContext=async()=>({context:{slot:55},value:Array(count).fill(null)});
  ch["tokenAmount"]=()=>{decoded++;return 0;};
  ch.onBalances=()=>{published++;};
  for (count of [2,4]) await assert.rejects(ch.balances(m),/Unexpected balance account count/);
  assert.equal(decoded,0);assert.equal(published,0);
  count=3;assert.deepEqual(await ch.balances(m),{yes:0,no:0,usdc:0});
  assert.equal(decoded,3);assert.equal(published,1);
});
test("confirmation backs off on 429, credits once and pins balance reads to confirmation",async t=>{
  const {ch,m,buy,ixs}=await setup(t); let polls=0;
  ch.rpc.getBlockHeight=async()=>50;
  ch.rpc.sendRawTransaction=async()=>"sig";
  ch.rpc.getSignatureStatuses=async(_,opts)=>{
    assert.equal(opts?.searchTransactionHistory,false);
    if (++polls===1) throw new Error("429");
    return {context:{slot:51},value:[{slot:50,confirmationStatus:"confirmed",confirmations:1,err:null}]};
  };
  assert.equal(await ch.send(buy,ixs,{cost:100,align:100}),50);
  ch.c.alignMax=1;
  assert.equal(await ch.send({...buy,k:"claim"},ixs,{cost:-90}),50);
  assert.equal(ch.account(m.toBase58()).exposure,10);assert.equal(ch.account(m.toBase58()).alignedSpend,100);
  assert.equal(ch.account(m.toBase58()).confirmedSlot,50);
  let observed=0;ch.onBalances=(_,__,slot)=>{observed=slot;};
  ch.rpc.getMultipleAccountsInfoAndContext=async(_,opts)=>{assert.deepEqual(opts,{commitment:"confirmed",minContextSlot:50});return {context:{slot:55},value:[null,null,null]};};
  await ch.balances(m);
  assert.equal(observed,55);
  const pinned:string[]=[];
  ch.rpc.getAccountInfo=async(key,opts)=>{assert.deepEqual(opts,{commitment:"confirmed",minContextSlot:50}); pinned.push(key.toBase58());return null;};
  ch.rpc.getAccountInfoAndContext=async(key,opts)=>({context:{slot:50},value:await ch.rpc.getAccountInfo(key,opts)});
  const g=ch.client.groupPda(1);
  await ch.market(m); await ch.lp(m); await ch.group(g,ch.confirmationSlot(g.toBase58(),m.toBase58()));
  assert.deepEqual(pinned,[m.toBase58(),ch.client.lpPosition(m,ch.signer).toBase58(),g.toBase58()]);
  const {bn}:typeof import("@pm-amm/sdk")=createRequire(import.meta.url)("@pm-amm/sdk");
  const data=await ch.client.program.coder.accounts.encode("lpPosition",{owner:ch.signer,market:m,shares:bn(1),
    collateralDeposited:bn(1234),yesPerShareCheckpoint:bn(0),noPerShareCheckpoint:bn(0),bump:1,excessYes:bn(0),excessNo:bn(0)});
  ch.rpc.getAccountInfo=async(_,opts)=>{
    assert.deepEqual(opts,{commitment:"confirmed",minContextSlot:50});
    return {owner:ch.client.programId,executable:false,lamports:1,data};
  };
  assert.equal((await ch.lp(m))?.collateralDeposited.toNumber(),1234);
});
test("expired polling leaves pending; independent concurrent journal writes survive restart",async t=>{
  const {ch,key,c,file,buy,ixs}=await setup(t);
  ch.rpc.sendRawTransaction=async()=>"sig";
  ch.rpc.getSignatureStatuses=async()=>({context:{slot:1000},value:[null]});
  ch.rpc.getBlockHeight=async()=>101;
  const second={...buy,k:"create" as const,m:ch.client.marketPda(2).toBase58()};
  const writes=await Promise.allSettled([ch.send(buy,ixs,{cost:100}),ch.send(second,ixs)]);
  assert.ok(writes.every(v=>v.status==="rejected" && /pending/.test(String(v.reason))));
  const restored=new Chain(c,key,file);await restored.load();
  assert.ok(restored.account(second.m).pending);assert.equal(restored.account(buy.m).pending?.cost,100);
  restored.rpc.getEpochInfo=async()=>({absoluteSlot:900,blockHeight:102,epoch:0,slotIndex:900,slotsInEpoch:1000});
  restored.rpc.getFirstAvailableBlock=async()=>0;
  restored.rpc.getMinimumLedgerSlot=async()=>restored.account(buy.m).pending!.slot;
  const lookups:boolean[]=[];
  restored.rpc.getSignatureStatuses=async(_,opts)=>{
    lookups.push(opts!.searchTransactionHistory);
    return {context:{slot:901},value:[null]};
  };
  await restored.ready(buy.m); assert.equal(restored.account(buy.m).pending,undefined);
  assert.deepEqual(lookups,[false,true]);assert.equal(restored.account(buy.m).exposure,100);
  restored.rpc.getSignatureStatuses=async(_,opts)=>({context:{slot:901},value:[{
    slot:75,confirmations:1,err:null,confirmationStatus:opts?.searchTransactionHistory ? "confirmed" : "processed"}]});
  await restored.ready(second.m);assert.equal(restored.account(second.m).confirmedSlot,75);
});
test("a stalled confirmation RPC times out with its debit reserved",async t=>{
  const {ch,buy,ixs}=await setup(t);
  t.mock.timers.enable({apis:["Date","setTimeout"]});
  let entered!: ()=>void;
  const polling=new Promise<void>(resolve=>{entered=resolve;});
  ch.rpc.sendRawTransaction=async()=>"sig";
  ch.rpc.getSignatureStatuses=async()=>{entered();return new Promise(()=>{});};
  const send=ch.send(buy,ixs,{cost:100});
  await polling; t.mock.timers.tick(60_000);
  await assert.rejects(send,/Confirmation pending/); assert.equal(ch.account(buy.m).pending?.cost,100);
});
test("a failed submission-time book check sends nothing and releases the reservation",async t=>{
  const {ch,buy,ixs}=await setup(t);
  let submissions=0;
  ch.rpc.sendRawTransaction=async()=>{submissions++;throw new Error("unexpected send");};
  await assert.rejects(ch.send(buy,ixs,{cost:100,beforeSubmit:async()=>{throw new Error("book too wide");}}),/book too wide/);
  assert.equal(submissions,0); assert.deepEqual(ch.account(buy.m),{exposure:0,alignedSpend:0,signingExpiry:100});
});
test("opening status reconstructs keeper deposits before it can create accounting or permit new spend",async t=>{
  const {ch,buy,c}=await setup(t), key=ch.client.marketPda(2), m=key.toBase58();
  const status={v:1,k:"status",m,status:"opening",why:"mirror opening planned"} as const;
  ch.lp=async()=>{throw new Error("429 reading LP");};
  await assert.rejects(ch.send(status,[]),/reading LP/); assert.throws(()=>ch.account(m),/Missing/);
  ch.lp=async()=>({collateralDeposited:{toNumber:()=>c.maxExposure-100}} as LpPositionAccount);
  ch.rpc.sendRawTransaction=async()=>{assert.equal(ch.account(m).exposure,c.maxExposure-100); return "sig";};
  ch.rpc.getSignatureStatuses=async()=>({context:{slot:50},value:[{slot:50,confirmationStatus:"confirmed",confirmations:1,err:null}]});
  await ch.send(status,[]);assert.equal(ch.account(m).alignedSpend,c.alignMax);
  await assert.rejects(ch.send({...buy,m},[],{cost:1,align:1}),/capital cap/);
  await ch.send({...buy,m},[],{cost:0,align:0});
  for (const k of ["settle","claim","redeem"] as const) await ch.send({...buy,k,m},[],{cost:0});
  await assert.rejects(ch.send({...buy,m},[],{cost:101}),/capital cap/);
});
test("SOL thresholds log each low loop and gate funded sends and retries while maintenance continues",async t=>{
  const {ch,buy,ixs}=await setup(t);const rows:{event:string;sol?:number}[]=[];
  t.mock.method(console,"log",(line:string)=>rows.push(JSON.parse(line)));
  let lamports=300_000_000, sends=0, rejectFirst=false;
  ch.rpc.getBalanceAndContext=async()=>({context:{slot:1000},value:lamports});
  ch.rpc.getSignatureStatuses=async()=>({context:{slot:5},value:[{slot:5,confirmationStatus:"confirmed",confirmations:1,err:null}]});
  ch.rpc.sendRawTransaction=async()=>{
    sends++;
    if (rejectFirst) {rejectFirst=false;lamports=99_999_999;
      throw new SendTransactionError({action:"simulate",signature:"",transactionMessage:"rejected",logs:["failed"]});}
    return "sig";
  };
  assert.equal(await ch.refreshSol(true),true);assert.equal(rows.length,0);
  lamports=299_999_999; await ch.refreshSol(true);await ch.refreshSol(true);
  assert.equal(rows.filter(r=>r.event==="low_sol").length,2);
  lamports=100_000_000;await ch.refreshSol(true); await ch.send(buy,ixs,{cost:10});
  rejectFirst=true;await assert.rejects(ch.send(buy,ixs,{cost:10}),/SOL balance/);
  assert.equal(sends,2);assert.equal(ch.account(buy.m).pending,undefined);assert.equal(ch.canSpend,false);
  for (const [k,options] of [["create",{createsMarket:true}],["deposit",{cost:100}],["trade",{cost:1}]] as const)
    await assert.rejects(ch.send({...buy,k},ixs,options),/SOL balance/);
  for (const k of ["trade","settle","claim","redeem"] as const) await ch.send({...buy,k},[],{cost:0});
  assert.equal(sends,6);
  lamports=100_000_000;await ch.refreshSol(true);await ch.send({...buy,k:"deposit"},ixs,{cost:10});assert.equal(sends,7);
});
test("funding reads every group market and the destination LP in one pinned RPC response",async t=>{
  const {ch,m}=await setup(t), legs=[m,ch.client.marketPda(2)], dest=legs[1];
  ch.confirmationSlot=(...markets)=>{assert.deepEqual(markets,legs.map(k=>k.toBase58()));return 72;};
  let requests=0;
  ch.rpc.getMultipleAccountsInfoAndContext=async(keys,options)=>{
    requests++;assert.deepEqual(keys,[...legs,ch.client.lpPosition(dest,ch.signer)]);
    assert.deepEqual(options,{minContextSlot:72,commitment:"confirmed"});
    return {context:{slot:73},value:keys.map((_,i)=>({owner:ch.client.programId,executable:false,lamports:1,data:Buffer.from([i])}))};
  };
  t.mock.method(ch.client.program.coder.accounts,"decode",(name:string,data:Buffer)=>{
    assert.equal(name,data[0]===2?"lpPosition":"market"); return {authority:ch.signer,collateralMint:ch.client.collateralMint,index:data[0]};
  });
  const snapshot=await ch.fundingSnapshot(legs,dest);
  assert.equal(requests,1);assert.equal(snapshot.markets.length,2);assert.ok(snapshot.lp);
  ch.rpc.getMultipleAccountsInfoAndContext=async(keys,options)=>{
    requests++;assert.deepEqual(keys,[...legs,...legs.map(key=>ch.client.lpPosition(key,ch.signer))]);
    assert.deepEqual(options,{minContextSlot:72,commitment:"confirmed"});
    return {context:{slot:74},value:keys.map((_,i)=>({owner:ch.client.programId,executable:false,lamports:1,data:Buffer.from([Math.min(i,2)])}))};
  };
  const final=await ch.liquiditySnapshot(legs);assert.equal(requests,2);assert.equal(final.positions.length,2);
  assert.ok(final.positions.every(Boolean));assert.deepEqual(final.markets.map(m=>ch["contexts"].get(m)?.slot),[74,74]);
});
test("a loop batches tracked pools, LPs and keeper token accounts at confirmed slots and rejects stale snapshots",async t=>{
  const {ch,buy,c}=await setup(t),pm=new Polymarket(c);
  ch.account(buy.m).confirmedSlot=70;
  const keys=Array.from({length:26},(_,i)=>ch.client.marketPda(i+1));
  const entries=keys.map((key,i)=>({v:1,k:"mirror",m:key.toBase58(),label:"test",g:null,
    status:i===25?"settled":i===24?"aligning":"tracking",pm:{token:"t",cond:"c",slug:"s"}} as const));
  const poolInfo={owner:ch.client.programId,executable:false,lamports:1,data:Buffer.from([1])};
  const infos=new Map<string,typeof poolInfo>();
  function token(mint:PublicKey,amount:number) {
    const data=Buffer.alloc(AccountLayout.span),zero=PublicKey.default;
    AccountLayout.encode({mint,owner:ch.signer,amount:BigInt(amount),state:1,isNativeOption:0,isNative:0n,
      delegateOption:0,delegate:zero,delegatedAmount:0n,closeAuthorityOption:0,closeAuthority:zero},data);
    infos.set(getAssociatedTokenAddressSync(mint,ch.signer).toBase58(),{...poolInfo,owner:TOKEN_PROGRAM_ID,data});
  }
  token(ch.client.collateralMint,1234);
  for (const [i,key] of keys.entries()) {
    infos.set(key.toBase58(),poolInfo);token(ch.client.yesMint(key),i+1);token(ch.client.noMint(key),i+2);
  }
  t.mock.method(ch.client.program.coder.accounts,"decode",()=>({authority:ch.signer,collateralMint:ch.client.collateralMint}));
  const seen=new Set<string>();let calls=0;
  ch.rpc.getMultipleAccountsInfoAndContext=async(request,opts)=>{
    calls++;assert.ok(request.length<=100);assert.deepEqual(opts,{commitment:"confirmed",minContextSlot:70});
    request.forEach(k=>seen.add(k.toBase58()));
    return {context:{slot:70+calls},value:request.map(k=>infos.get(k.toBase58()) ?? null)};
  };
  await ch.batchTracked(entries);
  for (const [i,key] of keys.slice(0,-1).entries()) {
    assert.ok(seen.has(ch.client.lpPosition(key,ch.signer).toBase58()));
    assert.equal(await ch.loopLp(key),null);
    assert.deepEqual(await ch.loopBalances(key),{yes:i+1,no:i+2,usdc:1234});
    const market=await ch.loopMarket(key);assert.ok(market);
    assert.doesNotThrow(ch.quoteCheck(pm,[entries[i]],null,[market]));
  }
  assert.equal(calls,2);assert.equal(seen.has(entries[25].m),false);
  const old=ch.quoteCheck(pm,[entries[0]],null,[(await ch.loopMarket(keys[0]))!]);
  ch.account(buy.m).confirmedSlot=75;assert.throws(old,/current snapshot/);
  ch.rpc.getAccountInfoAndContext=async(_,opts)=>{
    assert.deepEqual(opts,{commitment:"confirmed",minContextSlot:75});
    return {context:{slot:75},value:poolInfo};
  };
  assert.doesNotThrow(ch.quoteCheck(pm,[entries[0]],null,[(await ch.loopMarket(keys[0]))!]));
  ch.balances=async(_,slot)=>{assert.equal(slot,75);return {yes:5,no:6,usdc:800};};
  assert.equal((await ch.loopBalances(keys[0])).usdc,800);
});
test("429 closes the shared RPC bucket until Retry-After and admits a single recovery request",async t=>{
  t.mock.timers.enable({apis:["Date"],now:Date.UTC(2026,11,4)});
  for (const format of ["seconds","date"]) {
    const {ch}=await setup(t);let calls=0,release!:()=>void,started!:()=>void;
    const gate=new Promise<void>(r=>{release=r;}),probe=new Promise<void>(r=>{started=r;});
    t.mock.method(globalThis,"fetch",async(_:unknown,init:RequestInit)=>{
      const req=JSON.parse(init.body as string);
      if (++calls===1) return new Response(null,{status:429,headers:{
        "Retry-After":format==="seconds" ? "4" : new Date(Date.now()+4000).toUTCString()}});
      if (calls===2) {started();await gate;}
      return Response.json({jsonrpc:"2.0",id:req.id,result:88});
    });
    await assert.rejects(ch.rpc.getSlot(),/429/);t.mock.timers.tick(3999);
    await assert.rejects(ch.rpc.getGenesisHash(),/429/);assert.equal(ch.rpcCalls,1);
    t.mock.timers.tick(1);
    const first=ch.rpc.getSlot();await probe;
    await assert.rejects(ch.rpc.getGenesisHash(),/429/);assert.equal(calls,2);
    release();assert.equal(await first,88);assert.equal(await ch.rpc.getSlot(),88);assert.equal(ch.rpcCalls,3);
  }
});
test("group swaps read only their contributing markets in one confirmed context",async t=>{
  const {ch,m}=await setup(t),legs=[m,ch.client.marketPda(2)];
  ch.confirmationSlot=(...markets)=>{assert.deepEqual(markets,legs.map(k=>k.toBase58()));return 72;};
  let requests=0;
  ch.rpc.getMultipleAccountsInfoAndContext=async(keys,options)=>{
    requests++;assert.deepEqual(keys,legs);assert.deepEqual(options,{commitment:"confirmed",minContextSlot:72});
    return {context:{slot:73},value:keys.map((_,i)=>({owner:ch.client.programId,executable:false,lamports:1,data:Buffer.from([i])}))};
  };
  t.mock.method(ch.client.program.coder.accounts,"decode",()=>({authority:ch.signer,collateralMint:ch.client.collateralMint}));
  const snapshot=await ch.fundingSnapshot(legs);
  assert.equal(requests,1);assert.equal(snapshot.lp,null);
  assert.deepEqual(snapshot.markets.map(m=>ch["contexts"].get(m)?.slot),[73,73]);
});
test("a same-slot HTTP conflict on a sibling invalidates the funding quote until a newer snapshot",async t=>{
  const {ch,c,m}=await setup(t),sibling=ch.client.marketPda(2),keys=[m,sibling],pm=new Polymarket(c);
  const entries=keys.map(key=>({v:1,k:"mirror",m:key.toBase58(),g:ch.client.groupPda(1).toBase58(),
    label:"leg",pm:{slug:"leg",token:"1",cond:"leg"},status:"tracking"} as const));
  let slot=73,byte=1;
  const info=(v:number)=>({owner:ch.client.programId,executable:false,lamports:1,data:Buffer.from([v])});
  ch.rpc.getMultipleAccountsInfoAndContext=async()=>({context:{slot},value:[info(0),info(1),null]});
  ch.rpc.getAccountInfoAndContext=async()=>({context:{slot},value:info(byte)});
  t.mock.method(ch.client.program.coder.accounts,"decode",()=>({authority:ch.signer,collateralMint:ch.client.collateralMint}));
  const quote=async()=>ch.quoteCheck(pm,entries,null,(await ch.fundingSnapshot(keys,m)).markets);
  const original=await quote();
  await ch.market(sibling);assert.doesNotThrow(original);
  byte=2;await ch.market(sibling);assert.throws(original,/current snapshot/);
  byte=1;await ch.market(sibling);assert.throws(await quote(),/current snapshot/);
  slot++;assert.doesNotThrow(await quote());assert.throws(original,/current snapshot/);
});
test("a status-only transaction is confirmed once and deduplicated across restart",async t=>{
  const {ch,buy,file,c,key}=await setup(t); let sends=0;
  const memo={v:1,k:"status",m:buy.m,status:"tracking",why:"seed confirmed"} as const;
  ch.rpc.sendRawTransaction=async bytes=>{
    const tx=Transaction.from(bytes); assert.equal(tx.instructions.length,1);
    assert.deepEqual(JSON.parse(tx.instructions[0].data.toString()),memo); sends++; return "sig";
  };
  ch.rpc.getSignatureStatuses=async()=>({context:{slot:55},value:[{slot:55,confirmationStatus:"confirmed",confirmations:1,err:null}]});
  await ch.send(memo,[]);
  const resumed=new Chain(c,key,file); await resumed.load();
  resumed.rpc.getLatestBlockhashAndContext=async()=>assert.fail("duplicate status transaction");
  await resumed.send(memo,[]);assert.equal(sends,1);
});
test("dry-run never signs or submits and caps reject before submission",async t=>{
  const {ch,dir,buy,ixs} = await setup(t,true);
  ch.rpc.getLatestBlockhashAndContext = async()=>{assert.fail("network in dry run");};
  await ch.send(buy,ixs,{cost:100,align:100}); assert.deepEqual(await readdir(dir),[]);
  await assert.rejects(ch.send(buy,ixs,{cost:ch.c.maxTrade+1}),/cap/);
  await assert.rejects(ch.send(buy,ixs,{align:ch.c.alignMax+1}),/cap/);
});
