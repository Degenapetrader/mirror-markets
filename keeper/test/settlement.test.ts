import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Keypair, PublicKey, Transaction } from "@solana/web3.js";
import type { MarketAccount, LpPositionAccount } from "@pm-amm/sdk";
import { Chain } from "../src/chain.ts";
import { config, root } from "../src/config.ts";
import { fatal,track } from "../src/main.ts";
import { Polymarket, parseMarket } from "../src/polymarket.ts";
import { Registry } from "../src/registry.ts";
test("fatal process events log JSON and exit nonzero",t=>{
  const rows:string[]=[];
  t.mock.method(console,"log",(s:string)=>rows.push(s));
  t.mock.method(process,"exit",(code:number)=>{throw new Error("exit "+code);});
  for (const event of ["uncaughtException","unhandledRejection"]) {
    assert.throws(()=>fatal(event,new Error("failure")),/exit 1/);
    assert.equal(JSON.parse(rows.at(-1)!).event,event);
  }
});
const {bn}:typeof import("@pm-amm/sdk") = createRequire(import.meta.url)("@pm-amm/sdk");
test("slow claims and redeems validate the signed pool and book and can proceed with a null reference",async t=>{
  const dir=await mkdtemp(join(root,"keeper","test-maintenance-"));t.after(()=>rm(dir,{recursive:true,force:true}));
  const file=join(dir,"journal.json"),c=config({}),ch=new Chain(c,Keypair.generate(),file),pm=new Polymarket(c),r=new Registry("",true);
  const key=ch.client.marketPda(1),m=key.toBase58(),end=Math.floor(Date.now()/1000)+3600;
  r.entries=[{v:1,k:"mirror",m,g:null,status:"tracking",label:"fixture",pm:{token:"1",slug:"fixture",cond:"cond"}}];
  await writeFile(file,JSON.stringify({wallet:ch.signer.toBase58(),program:c.program,accounts:{[m]:{exposure:3e6,alignedSpend:0}}}));await ch.load();
  pm.market=async()=>parseMarket({slug:"fixture",question:"Fixture?",outcomes:["Yes","No"],clobTokenIds:["1","2"],conditionId:"cond",
    endDate:new Date(end*1000).toISOString(),closed:false});
  const time=Date.now(),book={mid:.5,bid:.49,ask:.51,time,observedAt:time};
  pm.usable=async token=>pm.cached(token);
  let slot=10,residual=2e6,hash=0,change="pool",resolved=false;
  ch.rpc.getAccountInfoAndContext=async()=>({context:{slot},value:{owner:ch.client.programId,data:Buffer.from([1]),lamports:1,executable:false}});
  t.mock.method(ch.client.program.coder.accounts,"decode",()=>({authority:ch.signer,collateralMint:ch.client.collateralMint,group:PublicKey.default,
    endTs:bn(end),lastAccrualTs:bn(end-3600),lZero:bn(0),reserveYes:bn(0),reserveNo:bn(0),
    cumYesPerShare:bn(0),cumNoPerShare:bn(0),totalLpShares:bn(1),winningSide:resolved?1:0,resolved}));
  ch.lp=async()=>({shares:bn(1),yesPerShareCheckpoint:bn(0),noPerShareCheckpoint:bn(0),excessYes:bn(residual),excessNo:bn(0)} as LpPositionAccount);
  ch.balances=async()=>({yes:1e6,no:1e6,usdc:0});
  ch.rpc.getLatestBlockhashAndContext=async()=>({context:{slot},value:{blockhash:ch.client.marketPda(++hash).toBase58(),lastValidBlockHeight:100}});
  ch.rpc.getSignatureStatuses=async()=>({context:{slot:++slot},value:[{slot,confirmationStatus:"confirmed",confirmations:1,err:null}]});
  ch.rpc.getBlockHeight=async()=>1;
  const sent:{k:string;ref:number|null}[]=[],send=ch.send.bind(ch);
  ch.rpc.sendRawTransaction=async bytes=>{sent.push(JSON.parse(Transaction.from(bytes).instructions.at(-1)!.data.toString()));return "sent";};
  ch.send=(memo,ixs,opts)=>send(memo,ixs,{...opts,beforeSubmit:async()=>{
    assert.ok(ch.account(m).pending);
    if (change==="pool") {slot++;await ch.market(key);}
    if (change==="book") pm["cache"].set("1",{...book,time:time+1});
  }});
  for (residual of [2e6,0]) for (change of ["pool","book"]) {
    pm["cache"].set("1",book);await track(ch,pm,r);
    assert.equal(sent.length,0);assert.equal(ch.account(m).pending,undefined);
  }
  residual=2e6;change="none";pm["cache"].delete("1");await track(ch,pm,r);
  assert.deepEqual(sent.map(v=>[v.k,v.ref]),[["claim",null],["redeem",null]]);
  assert.equal(ch.account(m).exposure,2e6);
  residual=0;resolved=true;slot++;change="pool";
  ch.loopBalances=async()=>({yes:0,no:0,usdc:0}); // The loop saw no winnings before they reached the wallet.
  let winnings=700_000,receivedDuringClaim=200_000;
  ch.balances=async(_,minSlot)=>{
    assert.ok(minSlot!==undefined && minSlot>=ch.confirmationSlot(m));
    return {yes:winnings,no:0,usdc:0};
  };
  const broadcast=ch.rpc.sendRawTransaction;
  ch.rpc.sendRawTransaction=async(...args)=>{
    const signature=await broadcast(...args);winnings=receivedDuringClaim;receivedDuringClaim=0;return signature;
  };
  await track(ch,pm,r);
  assert.equal(sent.length,2);assert.equal(r.entries[0].status,"tracking");
  change="none";await track(ch,pm,r);assert.deepEqual([sent.at(-1)?.k,sent.at(-1)?.ref],["claim",1]);
  assert.equal(ch.account(m).exposure,1_300_000);assert.equal(r.entries[0].status,"tracking");
  await track(ch,pm,r);assert.equal(ch.account(m).exposure,1_100_000);
  assert.equal(r.entries[0].status,"settled");await ch.drain();
});
test("closed ambiguous binary goes manual, exact final binary settles, claims residuals then winnings",async t=>{
  let clobFinal=false;
  t.mock.method(globalThis,"fetch",async(url:string)=>clobFinal && url.endsWith("/markets/exact") ?
    Response.json({condition_id:"exact",closed:true,tokens:[{token_id:"exact",winner:false},{token_id:"other",winner:true}]}) :
    new Response(null,{status:503}));
  const c = config({}), ch = new Chain(c,Keypair.generate()), pm = new Polymarket(c);
  ch.ready=async()=>{};
  const r = new Registry("",true);
  const end = Math.floor(Date.now()/1000)-1;
  const sources = ["ambiguous","exact"].map((slug,i)=>parseMarket({slug,question:slug,outcomes:["Yes","No"],
    clobTokenIds:[slug,"other"],conditionId:slug,endDate:new Date(end*1000).toISOString(),closed:true,
    outcomePrices:i?["0","1"]:["0.5","0.5"],umaResolutionStatus:"resolved"}));
  const markets = sources.map(()=>({authority:ch.signer,collateralMint:ch.client.collateralMint,
    group:PublicKey.default, endTs:bn(end),lastAccrualTs:bn(end),lZero:bn(0),reserveYes:bn(0),reserveNo:bn(0),
    cumYesPerShare:bn(0),cumNoPerShare:bn(0),totalLpShares:bn(1n<<48n),resolved:false,winningSide:0} as MarketAccount));
  r.entries = sources.map((p,i)=>({v:1,k:"mirror",m:ch.client.marketPda(i).toBase58(),g:null,pm:{
    token:p.token,cond:p.cond,slug:p.slug},label:p.question,status:"tracking"}));
  pm.market = async slug=>sources.find(p=>p.slug===slug)!;
  ch.market = async key=>markets[r.entries.findIndex(e=>e.m===key.toBase58())];
  let payout = 0, expectedSlot: number | undefined;
  const lp = {shares:bn(1n<<48n),yesPerShareCheckpoint:bn(0),noPerShareCheckpoint:bn(0),excessYes:bn(0),excessNo:bn(1e6)} as LpPositionAccount;
  ch.client.fetchLpPosition = async()=>lp;
  ch.balances = async(_,slot)=>{assert.equal(slot,expectedSlot);return {yes:0,no:payout,usdc:0};};
  const decisions: string[] = [];
  ch.send = async (memo,_,opts)=>{
    assert.equal(memo.m,r.entries[1].m); decisions.push(memo.why);
    if(memo.k==="settle"){markets[1].resolved=true;markets[1].winningSide=2;}
    if(memo.why==="claim accrued LP outcomes"){payout=1e6;lp.excessNo=bn(0);expectedSlot=52;}
    if(memo.why==="redeem settled outcomes"){assert.equal(opts?.cost,-payout); payout=0;}
    return 52;
  };
  sources.forEach(p=>{p.uma="proposed";});
  const finalBalances=ch.balances, finalSend=ch.send, finalLp=ch.client.fetchLpPosition;
  ch.client.fetchLpPosition=async k=>k.toBase58()===r.entries[1].m ? {...lp,excessNo:bn(2e6)} : null;
  ch.balances=async k=>({yes:k.toBase58()===r.entries[1].m?1e6:0,no:1e6,usdc:0});
  ch.send=async memo=>{decisions.push(memo.why);return 52;};
  await track(ch,pm,r);
  assert.deepEqual(r.entries.map(e=>e.status),["tracking","tracking"]);
  assert.deepEqual(decisions,["claim accrued LP outcomes","redeem matched YES and NO"]);
  decisions.length=0; ch.balances=finalBalances; ch.send=finalSend; ch.client.fetchLpPosition=finalLp;
  sources[0].uma="resolved";sources[1].uma=undefined;clobFinal=true;await track(ch,pm,r);
  assert.deepEqual(r.entries.map(e=>e.status),["manual","settled"]);
  assert.deepEqual(decisions,["final Polymarket result","claim accrued LP outcomes","redeem settled outcomes"]);
  assert.equal(payout,0);
  // During an outage, a worthwhile pair still redeems, but dust residuals/pairs do not.
  const m=markets[1],e=r.entries[1];
  r.entries=[e]; ch.market=async()=>m; m.resolved=false;m.winningSide=0;m.endTs=bn(end+86400);
  await r.status([e.m],"tracking","test setup"); lp.excessNo=bn(274); pm.market=async()=>{throw new Error("offline");};
  let pairs=274;
  ch.balances=async()=>({yes:pairs,no:pairs,usdc:0});
  ch.send=async memo=>{decisions.push(memo.why);return 53;};
  await track(ch,pm,r); assert.equal(decisions.length,3);
  pairs=1e6; await track(ch,pm,r); assert.equal(decisions.at(-1),"redeem matched YES and NO");
  lp.excessNo=bn(2e6);pairs=0;
  pm.market=async()=>({...sources[1],closed:false});
  pm.price=async()=>{throw new Error("book unavailable");};
  await track(ch,pm,r); assert.equal(decisions.at(-1),"claim accrued LP outcomes");
  pm.price=async()=>({time:Date.now(),observedAt:Date.now(),bid:.49,ask:.51,mid:.5});
  ch.account=()=>{throw new Error("sizing inputs unavailable");};
  const before=decisions.length; await track(ch,pm,r); assert.equal(decisions.length,before+1);
  assert.equal(decisions.at(-1),"claim accrued LP outcomes");
  m.resolved=true; m.winningSide=2; lp.excessNo=bn(274);
  await track(ch,pm,r); assert.equal(decisions.length,before+1); assert.equal(r.entries[0].status,"settled");
});
