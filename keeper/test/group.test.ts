import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Keypair, PublicKey, PACKET_DATA_SIZE } from "@solana/web3.js";
import type { MarketAccount, GroupMarketAccount, LpPositionAccount } from "@pm-amm/sdk";
import { config, root } from "../src/config.ts";
import { Chain, buildTransaction } from "../src/chain.ts";
import { Polymarket, parseMarket } from "../src/polymarket.ts";
import { Registry } from "../src/registry.ts";
import { refreshMirrors } from "../src/mirror.ts";
import { track } from "../src/main.ts";
import { capitalPhi, phi } from "../../shared/quote.ts";
import type { Action } from "../src/memo.ts";
const {bn}:typeof import("@pm-amm/sdk") = createRequire(import.meta.url)("@pm-amm/sdk");

test("real SDK packets with mocked reads and execution open, align, fund and cascade one complete group",async t=>{
  t.mock.method(globalThis,"fetch",async()=>assert.fail("unexpected network access in group fixture"));
  const dir = await mkdtemp(join(root,"keeper","test-group-"));
  t.after(async()=>{ await rm(dir,{recursive:true,force:true}); });
  const c = config({REGISTRY_FILE:join(dir,"registry.json"),MIRRORS_FILE:join(dir,"mirrors.json")});
  await writeFile(c.registry,"[]");
  await writeFile(c.mirrors,JSON.stringify({binary:[],daily:[],group:[{eventSlug:"fixture",maxLegs:2}]}));
  const authority = Keypair.generate(), ch = new Chain(c,authority,join(dir,"state.json")), client = ch.client, pm = new Polymarket(c);
  ch.rpc.getBalanceAndContext=async()=>({context:{slot:1000},value:1e9});
  const transitions:{m:string;status:string}[]=[];
  const r = new Registry(c.registry,false,async memo=>{transitions.push(memo);}); await r.load();
  const end = Math.floor(Date.now()/1000)+86400;
  const gamma = ["a","b"].map((a,i)=>parseMarket({slug:a.repeat(85),question:"Who wins?",groupItemTitle:a.repeat(64),
    outcomes:["Yes","No"],clobTokenIds:[String(i+1).repeat(78),"9"],conditionId:"0x"+a.repeat(64),
    endDate:new Date(end*1000).toISOString(),closed:false,negRisk:true,outcomePrices:["0.5","0.5"]}));
  pm.market = async slug => gamma.find(m=>m.slug===slug)!;
  pm.event = async()=>({name:"Fixture",slug:"fixture",markets:[...gamma]});
  let shift=0, rawScale=1.02, movedSibling=false, ageSibling=false;
  const siblingTime=Date.now()-30000;
  pm.price = async token => {
    const mid = rawScale*(token === gamma[0].token ? .7 : .3)+shift+(movedSibling && token===gamma[1].token ? .001:0);
    const book={mid,bid:mid-.01,ask:mid+.01,time:siblingTime-1_037_000,observedAt:ageSibling && token===gamma[1].token?siblingTime:Date.now()};
    pm["cache"].set(token,book);return book;
  };
  let group: GroupMarketAccount | null = null;
  const markets = new Map<string,MarketAccount>(), deposits = new Map<string,number>();
  const accounts = new Map<string,{exposure:number;alignedSpend:number;deposit_infeasible?:{price:number;outside:boolean}}>();
  const calls: Action[] = [];
  let poolSlot=50;
  client.fetchMarket = async k=>markets.get(k.toBase58()) ?? null;
  ch.market=async(k,context=ch.poolContext(k.toBase58()))=>{
    const pool=await client.fetchMarket(k);
    context.slot=poolSlot;ch.observePool(k.toBase58(),pool,poolSlot);return pool;
  };
  client.fetchGroup = async()=>group;
  client.fetchLpPosition = async k => {
    const value = deposits.get(k.toBase58());
    return value ? {collateralDeposited:bn(value),shares:bn(0)} as LpPositionAccount : null;
  };
  let swapSnapshots=0;
  ch.fundingSnapshot=async(keys,destination)=>{
    if (!destination) {swapSnapshots++;assert.deepEqual(keys,group!.legs.slice(0,group!.legCount));}
    const pools=await Promise.all(keys.map(k=>client.fetchMarket(k)));
    if (!destination && resizedPool) {
      for (const [i,price] of [.58,.31].entries()) {pools[i]={...pools[i]!};setPrice(pools[i]!,price);}
    }
    return {markets:pools.map((pool,i)=>{
      if (!pool) throw new Error("Missing group market");
      ch.observePool(keys[i].toBase58(),pool,poolSlot);return pool;
    }),lp:destination ? await ch.lp(destination) : null};
  };
  ch.account = m => accounts.get(m)!;
  ch.balances = async()=>({yes:0,no:0,usdc:200e6});
  const setPrice = (m:MarketAccount, p:number) => {
    let low = -6, high = 6;
    for(let i=0;i<50;i++) {
      const mid = (low+high)/2;
      if(capitalPhi(mid)<p) low=mid; else high=mid;
    }
    const z = (low+high)/2, l = c.openSeed/phi(0);
    const fixed = (n:number)=>bn(BigInt(Math.round(n*2**48)));
    m.reserveNo = fixed(l*(z*capitalPhi(z)+phi(z))); m.reserveYes = fixed(l*(z*capitalPhi(z)+phi(z)-z));
    m.lZero = fixed(l/Math.sqrt(end-m.lastAccrualTs.toNumber()));
  };
  let interruptHeader=true, interruptSeed=true, changedBook=false, changedPool=false, resizedPool=false,lateSibling=false;
  let validatingSigned=false,lateUpdates=0,lateFundingSlot=false;
  ch.send = async (memo,ixs,opts={})=>{
    if (memo.k==="status") throw new Error("unexpected action in SDK fixture");
    if (changedBook && opts.prepareDepositMemo) shift=.003;
    const moved=memo.k==="deposit" ? r.entries.find(e=>e.m!==memo.m)?.m : memo.m;
    const accountBefore=moved ? markets.get(moved) : undefined;
    const previous=accountBefore && {...accountBefore};
    if ((opts.prepareSwap || opts.prepareDepositMemo) && changedPool && accountBefore) setPrice(accountBefore,memo.k==="trade"?memo.ref!:.9);
    if (opts.prepareSwap && resizedPool) shift=.008;
    try {
      if (opts.prepareSwap) {
        const before=swapSnapshots;
        const swap=await opts.prepareSwap();
        assert.equal(swapSnapshots,before+1);
        if(ageSibling) assert.equal(swap.validUntil,siblingTime+c.staleSecs*1000);
        memo=swap.memo; ixs=swap.ixs; opts={...opts,...swap};
      }
      if (opts.prepareDepositMemo) memo=await opts.prepareDepositMemo();
      validatingSigned=true;await opts.beforeSubmit?.();validatingSigned=false;
      if (lateFundingSlot && memo.why.startsWith("fund aligned group leg")) {
        const sibling=r.entries.find(e=>e.m!==memo.m)!;ch.observePool(sibling.m,null,++poolSlot);
      }
      opts.finalCheck?.();
    } finally {
      validatingSigned=false;shift=0; if (changedPool && previous && accountBefore) Object.assign(accountBefore,previous);
    }
    if (memo.why==="open group at equal odds" && interruptHeader) throw new Error("429 before header");
    if (memo.why==="seed and attach group leg" && memo.m===r.entries[1].m && interruptSeed)
      throw new Error("429 during opening");
    const tx = buildTransaction(authority.publicKey,ixs,opts.mapping?[opts.mapping,memo]:[memo]);
    tx.recentBlockhash = PublicKey.default.toBase58(); tx.sign(authority);
    assert.ok(tx.serialize().length <= PACKET_DATA_SIZE);
    calls.push(memo);
    const account = accounts.get(memo.m) ?? {exposure:0,alignedSpend:0};
    account.exposure += opts.cost ?? 0; account.alignedSpend += opts.align ?? 0; accounts.set(memo.m,account);
    if (memo.k==="create" && !opts.mapping) {
      assert.deepEqual(r.entries.map(e=>e.status),["opening","opening"]);
      assert.equal(memo.m,r.entries[0].m);
      group = {authority:authority.publicKey,legCount:2,legs:[PublicKey.default,PublicKey.default],endTs:bn(end),resolved:false} as unknown as GroupMarketAccount;
    } else if (memo.k==="create") {
      assert.equal(r.entries.find(e=>e.m===memo.m)?.status,"opening");
      assert.equal(ixs[0].data.readUInt16LE(ixs[0].data.length-2),5000);
      assert.equal(opts.mapping!.pm.cond.length,66);
      const m = {authority:authority.publicKey,collateralMint:client.collateralMint,resolved:false,winningSide:0,
        group:PublicKey.default,initialPriceBps:5000,endTs:bn(end),lastAccrualTs:bn(Math.floor(Date.now()/1000))
      } as MarketAccount;
      setPrice(m,.5); markets.set(memo.m,m);
    } else if (memo.k==="deposit") {
      if (memo.why.startsWith("fund aligned group leg")) {
        const target=memo.m===r.entries[0].m?.7:.3;
        assert.equal(memo.ref,Number((target*rawScale).toFixed(4)));assert.ok(memo.why.includes("normalized target "+target.toFixed(4)));
      }
      deposits.set(memo.m,(deposits.get(memo.m) ?? 0) + opts.cost!);
      if (ixs.length === 2) {
        const e=r.entries.find(e=>e.m===memo.m)!;
        group!.legs[e.opening!.group!.index]=new PublicKey(memo.m); markets.get(memo.m)!.group=new PublicKey(e.g!);
      }
    } else if (memo.k==="trade") {
      const add=resizedPool?.008:0, total=rawScale+2*add;
      assert.ok(memo.why.includes("raw ref sum "+total.toFixed(4)+", normalized sum 1.0000"));
      const raw=rawScale*(memo.m===r.entries[0].m ? .7:.3)+add;
      assert.ok(Math.abs(memo.ref!-raw)<=.00005);
      assert.ok(memo.why.includes("normalized target "+(raw/total).toFixed(4)));
      setPrice(markets.get(memo.m)!,memo.after!);
    } else if (memo.k==="settle") {
      if (memo.why==="record final group winner") { group!.resolved=true; group!.winningLeg=0; }
      else { const m=markets.get(memo.m)!; m.resolved=true; m.winningSide=memo.ref?1:2; }
    }
    return 50;
  };
  await refreshMirrors(ch,pm,r);
  assert.deepEqual(r.entries.map(e=>e.status),["opening","opening"]); assert.equal(calls.length,0);
  await writeFile(c.mirrors,JSON.stringify({daily:[],binary:[],group:[]})); await r.load();
  const feed=pm.price; pm.price=async()=>{throw new Error("price offline");}; interruptHeader=false;
  await refreshMirrors(ch,pm,r);
  assert.deepEqual(r.entries.map(e=>e.status),["aligning","opening"]); await track(ch,pm,r);
  assert.deepEqual([...deposits.values()],[c.openSeed]); await r.load(); interruptSeed=false;
  await refreshMirrors(ch,pm,r); pm.price=feed;
  assert.deepEqual(r.entries.map(e=>e.status),["aligning","aligning"]);
  assert.deepEqual([...deposits.values()],[c.openSeed,c.openSeed]);
  await refreshMirrors(ch,pm,r); assert.equal(calls.length,5);
  // No large deposit while a leg cannot align. Its remaining budget persists into the next tick.
  c.alignMax = 100;
  await track(ch,pm,r);
  assert.deepEqual(r.entries.map(e=>e.status),["aligning","aligning"]);
  assert.deepEqual([...deposits.values()],[c.openSeed,c.openSeed]);
  assert.ok(r.entries.every(e=>ch.account(e.m).alignedSpend===100));
  const beforeInventory=calls.length, first=r.entries[0], firstBudget={...ch.account(first.m)}, cashOnly=ch.balances;
  ch.balances=async key=>({...await cashOnly(key),no:key.toBase58()===first.m && calls.length===beforeInventory ? 50000 : 0});
  await track(ch,pm,r);ch.balances=cashOnly;
  assert.equal(calls.length,beforeInventory+1);assert.equal(calls.at(-1)!.m,first.m);
  assert.equal(calls.at(-1)!.k,"trade");assert.deepEqual(ch.account(first.m),firstBudget);
  c.alignMax = 40e6;
  changedPool=true; await track(ch,pm,r);
  assert.ok(r.entries.every(e=>ch.account(e.m).alignedSpend===100)); changedPool=false;
  const fetchMarket=client.fetchMarket; let failFirst=true;
  client.fetchMarket=async k=>k.toBase58()===r.entries[0].m ? null : fetchMarket(k);
  const beforeMissing=calls.filter(c=>c.k==="trade").length;
  await track(ch,pm,r);assert.equal(calls.filter(c=>c.k==="trade").length,beforeMissing);
  client.fetchMarket=async k=>{
    if (k.toBase58()===r.entries[0].m && failFirst) {failFirst=false; throw new Error("429 first leg");}
    return fetchMarket(k);
  };
  await track(ch,pm,r); assert.equal(ch.account(r.entries[0].m).alignedSpend,100);
  assert.ok(ch.account(r.entries[1].m).alignedSpend>100);
  client.fetchMarket=fetchMarket;
  for(const [i,e] of r.entries.entries()) setPrice(markets.get(e.m)!,[.709,.306][i]);
  const beforeCorrection=calls.filter(c=>c.k==="trade").length;
  await track(ch,pm,r); assert.deepEqual([...deposits.values()],[c.openSeed,c.openSeed]);
  assert.equal(calls.filter(c=>c.k==="trade").length,beforeCorrection+1);
  assert.equal(calls.filter(c=>c.k==="trade").at(-1)!.m,r.entries[0].m);
  for(const [i,e] of r.entries.entries()) setPrice(markets.get(e.m)!,[.7,.3][i]);
  changedBook=true; await track(ch,pm,r); assert.deepEqual([...deposits.values()],[c.openSeed,c.openSeed]);
  changedBook=false; changedPool=true; await track(ch,pm,r); assert.deepEqual([...deposits.values()],[c.openSeed,c.openSeed]);
  changedPool=false;lateFundingSlot=true;await track(ch,pm,r);
  assert.deepEqual([...deposits.values()],[c.openSeed,c.openSeed]);
  lateFundingSlot=false;await track(ch,pm,r);
  assert.deepEqual(r.entries.map(e=>e.status),["tracking","tracking"]);
  assert.deepEqual([...deposits.values()],[c.seed+c.openSeed,c.seed+c.openSeed]);
  assert.ok(r.entries.every(e=>ch.account(e.m).alignedSpend<=c.alignMax && ch.account(e.m).exposure<=c.maxExposure));
  // A compute-blocked leg retains its opening seed while its sibling passes the full funding gate.
  const blocked=r.entries[0].m, sibling=r.entries[1].m;
  accounts.get(blocked)!.deposit_infeasible={price:.7,outside:false};
  deposits.set(blocked,c.openSeed);deposits.set(sibling,c.openSeed);
  await r.status([blocked,sibling],"aligning","test funding recovery");
  const beforeWaiver=calls.length;
  await track(ch,pm,r);
  assert.deepEqual(calls.slice(beforeWaiver).map(a=>[a.k,a.m]),[["deposit",sibling]]);
  assert.equal(deposits.get(blocked),c.openSeed);assert.equal(deposits.get(sibling),c.openSeed+c.seed);
  assert.deepEqual(transitions.slice(-2).map(t=>[t.m,t.status]),[[blocked,"tracking"],[sibling,"tracking"]]);
  await r.status([blocked,sibling],"aligning","test restart");
  const beforeRestart=calls.length;await track(ch,pm,r);
  assert.equal(calls.length,beforeRestart);assert.deepEqual(r.entries.map(e=>e.status),["tracking","tracking"]);
  delete accounts.get(blocked)!.deposit_infeasible;deposits.set(blocked,c.openSeed+c.seed);
  rawScale=1.15;
  const maintenanceSend=ch.send,maintenanceBalances=ch.balances;
  ch.balances=async key=>key.toBase58()===blocked ? {yes:1e6,no:1e6,usdc:0} : maintenanceBalances(key);
  let redeems=0;
  ch.send=async(memo,ixs,opts)=>{
    if (memo.k==="redeem") {
      redeems++;assert.equal(memo.ref,Number((.7*rawScale).toFixed(4)));assert.match(memo.why,/normalized target 0.7000/);
      const token=r.entries[1].pm.token,b=pm.cached(token);pm["cache"].set(token,{...b,time:b.time+1});
    }
    return maintenanceSend(memo,ixs,opts);
  };
  const beforeRedeem=calls.length;await track(ch,pm,r);assert.equal(redeems,1);assert.equal(calls.length,beforeRedeem);
  await t.test("maintenance keeps and validates the destination ref while a sibling book is unavailable",async()=>{
    const own=r.entries[0].pm.token,missing=r.entries[1].pm.token;
    pm["cache"].delete(missing);
    pm.price=async token=>{if (token===missing) throw new Error("missing sibling book");return feed(token);};
    let moveOwn=true,attempts=0;
    ch.send=async(memo,ixs,opts)=>{
      if (memo.k==="redeem") {
        attempts++;assert.equal(memo.ref,Number((.7*rawScale).toFixed(4)));
        assert.doesNotMatch(memo.why,/normalized target/);
        if (moveOwn) {const b=pm.cached(own);pm["cache"].set(own,{...b,time:b.time+1});}
      }
      return maintenanceSend(memo,ixs,opts);
    };
    await track(ch,pm,r);assert.equal(calls.length,beforeRedeem);
    moveOwn=false;await track(ch,pm,r);
    assert.equal(attempts,2);assert.deepEqual(calls.slice(beforeRedeem).map(m=>m.k),["redeem"]);
    pm.price=feed;
  });
  ch.send=maintenanceSend;ch.balances=maintenanceBalances;
  const trackingTrades=calls.filter(c=>c.k==="trade").length; await track(ch,pm,r);
  assert.equal(calls.filter(c=>c.k==="trade").length,trackingTrades);
  setPrice(markets.get(r.entries[0].m)!,.6);
  const previewBalances=ch.loopBalances,confirmedBalances=ch.balances;
  ch.loopBalances=async()=>({yes:0,no:50e6,usdc:200e6});
  let freshInventory=0;
  ch.balances=async()=>{freshInventory++;return {yes:0,no:0,usdc:0};};
  await track(ch,pm,r);
  assert.ok(freshInventory>0);assert.equal(calls.filter(c=>c.k==="trade").length,trackingTrades);
  ch.loopBalances=previewBalances;ch.balances=confirmedBalances;
  // The sibling already returned its REST result when a newer WS timestamp arrives at the same midpoint.
  const usable=pm.usable.bind(pm);
  pm.usable=async token=>{
    const book=await usable(token);
    if (lateSibling && validatingSigned && token===gamma[1].token) {
      lateUpdates++;
      const token0=gamma[0].token,old=pm.cached(token0);
      pm["cache"].set(token0,{...old,time:old.time+1});
    }
    return book;
  };
  lateSibling=true;await track(ch,pm,r);lateSibling=false;pm.usable=usable;
  assert.ok(lateUpdates>0);assert.equal(calls.filter(c=>c.k==="trade").length,trackingTrades);
  const balancesBefore=ch.balances; let callsToBalance=0;
  ch.balances=async k=>{
    if(k.toBase58()===r.entries[0].m && ++callsToBalance===2) movedSibling=true;
    return balancesBefore(k);
  };
  await track(ch,pm,r); assert.equal(calls.filter(c=>c.k==="trade").length,trackingTrades);
  movedSibling=false; ch.balances=balancesBefore; ageSibling=true; resizedPool=true; await track(ch,pm,r); resizedPool=false; ageSibling=false;
  assert.equal(calls.filter(c=>c.k==="trade").length,trackingTrades+1);
  assert.equal(calls.filter(c=>c.k==="trade").at(-1)!.pool,.58);
  assert.match(calls.filter(c=>c.k==="trade").at(-1)!.why,/group sum 0\.8900 ->/);
  assert.notEqual(calls.filter(c=>c.k==="trade").at(-1)!.ref,.7);
  await r.status(r.entries.map(e=>e.m),"aligning","interrupted funding");
  const last=r.entries[1].m; deposits.set(last,c.openSeed);
  ch.ready=async m=>{if(m===last) deposits.set(last,c.openSeed+c.seed);};
  const livePrice=pm.price; pm.price=async()=>assert.fail("alignment started before funded recovery");
  const beforeRecovery=calls.length; await track(ch,pm,r); pm.price=livePrice;
  assert.deepEqual(r.entries.map(e=>e.status),["tracking","tracking"]); assert.equal(calls.length,beforeRecovery);
  ch.ready=async()=>{};
  // Both deviations are below the normal free threshold; their sum exceeds the funding band.
  for (const [i,e] of r.entries.entries()) setPrice(markets.get(e.m)!,[.706,.305][i]);
  const oldBalances=ch.balances;
  ch.balances=async()=>({yes:1e6,no:0,usdc:200e6});
  const beforeFree=calls.length, spend=r.entries.map(e=>ch.account(e.m).exposure);
  const correctionBalances=ch.balances,previewInventory=ch.loopBalances;
  ch.loopBalances=correctionBalances;
  let siblingFailures=0;
  ch.balances=async key=>{
    if (key.toBase58()===r.entries[1].m) {siblingFailures++;throw new Error("fresh sibling balance unavailable");}
    return correctionBalances(key);
  };
  await track(ch,pm,r);assert.ok(siblingFailures>0);assert.equal(calls.length,beforeFree);
  ch.balances=correctionBalances;ch.loopBalances=previewInventory;
  await track(ch,pm,r); ch.balances=oldBalances;
  assert.equal(calls.length,beforeFree+1); assert.equal(calls.at(-1)!.m,r.entries[0].m);
  assert.ok(calls.at(-1)!.after!>=.7 && calls.at(-1)!.after!<.706);
  assert.deepEqual(r.entries.map(e=>ch.account(e.m).exposure),spend);
  // Correct just the aggregate excess when the individual target would overshoot 100%.
  for (const [i,e] of r.entries.entries()) setPrice(markets.get(e.m)!,[.726,.285][i]);
  const normalGap=c.freeGap; c.freeGap=3;
  ch.balances=async()=>({yes:1e6,no:0,usdc:0});
  const beforeLimited=calls.length;
  await track(ch,pm,r); c.freeGap=normalGap; ch.balances=oldBalances;
  assert.equal(calls.length,beforeLimited+1); assert.ok(Math.abs(calls.at(-1)!.after!-.715)<.0001);
  for (const [i,e] of r.entries.entries()) setPrice(markets.get(e.m)!,[.65,.35][i]);
  let bookReads=0;
  pm.price=async token=>{
    if (++bookReads<=2) {
      const mid=rawScale*(token===gamma[0].token?.65:.35);
      return {mid,bid:mid-.01,ask:mid+.01,time:Date.now()-1_037_000,observedAt:Date.now()-c.staleSecs*500-100};
    }
    return livePrice(token);
  };
  const beforeRefresh=calls.length; await track(ch,pm,r); pm.price=livePrice;
  assert.equal(calls.length,beforeRefresh+2);
  const header = await ch.group(new PublicKey(r.entries[0].g!));
  header!.endTs = bn(Math.floor(Date.now()/1000)-1);
  for(const [i,m] of gamma.entries()){ m.closed=true; m.prices=i?["0","1"]:["1","0"]; m.uma="disputed"; }
  let clobFinal=false;
  t.mock.method(globalThis,"fetch",async(url:string)=>{
    const i=gamma.findIndex(m=>url==="https://clob.polymarket.com/markets/"+m.cond);
    assert.ok(i>=0);
    return Response.json({condition_id:gamma[i].cond,closed:true,tokens:[
      {token_id:gamma[i].token,winner:clobFinal && i===0},{token_id:"9",winner:clobFinal && i!==0}]});
  });
  ch.balances=async()=>({yes:1e6,no:1e6,usdc:0});
  const beforeWait=calls.length; await track(ch,pm,r);
  assert.deepEqual(calls.slice(beforeWait).map(m=>m.k),["redeem","redeem"]);
  assert.deepEqual(r.entries.map(e=>e.status),["tracking","tracking"]); ch.balances=oldBalances;
  gamma.forEach(m=>{m.uma=undefined;});clobFinal=true;
  let slot=0, checked=false;
  ch.ready=async m=>{if(m===r.entries[0].m) slot=77;};
  ch.confirmationSlot=(...keys)=>keys.includes(r.entries[0].g!)?slot:0;
  ch.group=async(_,minSlot)=>{
    if (minSlot===77) {checked=true;return {...header!,resolved:true,winningLeg:0};}
    return header;
  };
  await track(ch,pm,r);
  assert.deepEqual(r.entries.map(e=>e.status),["settled","settled"]);
  assert.ok(checked); assert.deepEqual(calls.filter(c=>c.k==="settle").map(c=>c.ref),[1,0]);
});
