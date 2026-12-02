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
  const dir = await mkdtemp(join(root,"keeper","test-group-"));
  t.after(async()=>{ await rm(dir,{recursive:true,force:true}); });
  const c = config({REGISTRY_FILE:join(dir,"registry.json"),MIRRORS_FILE:join(dir,"mirrors.json")});
  await writeFile(c.registry,"[]");
  await writeFile(c.mirrors,JSON.stringify({binary:[],daily:[],group:[{eventSlug:"fixture",maxLegs:2}]}));
  const authority = Keypair.generate(), ch = new Chain(c,authority), client = ch.client, pm = new Polymarket(c);
  const r = new Registry(c.registry,false); await r.load();
  const end = Math.floor(Date.now()/1000)+86400;
  const gamma = ["a","b"].map((a,i)=>parseMarket({slug:a.repeat(85),question:"Who wins?",groupItemTitle:a.repeat(64),
    outcomes:["Yes","No"],clobTokenIds:[String(i+1).repeat(78),"9"],conditionId:"0x"+a.repeat(64),
    endDate:new Date(end*1000).toISOString(),closed:false,negRisk:true,outcomePrices:["0.5","0.5"]}));
  pm.market = async slug => gamma.find(m=>m.slug===slug)!;
  pm.event = async()=>({name:"Fixture",slug:"fixture",markets:[...gamma]});
  let shift=0, rawScale=1.02;
  pm.price = async token => {
    const mid = rawScale*(token === gamma[0].token ? .7 : .3)+shift;
    return {mid,bid:mid-.01,ask:mid+.01,time:Date.now()};
  };
  let group: GroupMarketAccount | null = null;
  const markets = new Map<string,MarketAccount>(), deposits = new Map<string,number>();
  const accounts = new Map<string,{exposure:number;alignedSpend:number}>();
  const calls: Action[] = [];
  client.fetchMarket = async k=>markets.get(k.toBase58()) ?? null;
  client.fetchGroup = async()=>group;
  client.fetchLpPosition = async k => {
    const value = deposits.get(k.toBase58());
    return value ? {collateralDeposited:bn(value),shares:bn(0)} as LpPositionAccount : null;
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
  let interruptHeader=true, interruptSeed=true, changedBook=false, changedPool=false;
  ch.send = async (memo,ixs,opts={})=>{
    if (memo.k==="status") throw new Error("unexpected action in SDK fixture");
    if (changedBook && opts.beforeSubmit) shift=.003;
    const moved=memo.k==="deposit" ? r.entries.find(e=>e.m!==memo.m)?.m : memo.m;
    const accountBefore=moved ? markets.get(moved) : undefined;
    const previous=accountBefore && {...accountBefore};
    if (opts.beforeSubmit && changedPool && accountBefore) setPrice(accountBefore,memo.k==="trade"?memo.ref!:.9);
    try { await opts.beforeSubmit?.(); } finally {
      shift=0; if (changedPool && previous && accountBefore) Object.assign(accountBefore,previous);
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
      deposits.set(memo.m,(deposits.get(memo.m) ?? 0) + opts.cost!);
      if (ixs.length === 2) {
        const e=r.entries.find(e=>e.m===memo.m)!;
        group!.legs[e.opening!.group!.index]=new PublicKey(memo.m); markets.get(memo.m)!.group=new PublicKey(e.g!);
      }
    } else if (memo.k==="trade") {
      assert.ok(memo.why.includes("raw ref sum "+rawScale.toFixed(4)+", normalized sum 1.0000"));
      assert.ok(Math.abs(memo.ref!-(memo.m===r.entries[0].m ? .7:.3))<1e-8);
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
  c.alignMax = 40e6;
  changedBook=true; await track(ch,pm,r);
  assert.ok(r.entries.every(e=>ch.account(e.m).alignedSpend===100));
  changedBook=false; changedPool=true; await track(ch,pm,r);
  assert.ok(r.entries.every(e=>ch.account(e.m).alignedSpend===100)); changedPool=false;
  const fetchMarket=client.fetchMarket; let failFirst=true;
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
  changedPool=false; await track(ch,pm,r);
  assert.deepEqual(r.entries.map(e=>e.status),["tracking","tracking"]);
  assert.deepEqual([...deposits.values()],[c.seed+c.openSeed,c.seed+c.openSeed]);
  assert.ok(r.entries.every(e=>ch.account(e.m).alignedSpend<=c.alignMax && ch.account(e.m).exposure<=c.maxExposure));
  rawScale=1.15;
  const trackingTrades=calls.filter(c=>c.k==="trade").length; await track(ch,pm,r);
  assert.equal(calls.filter(c=>c.k==="trade").length,trackingTrades);
  setPrice(markets.get(r.entries[0].m)!,.6); await track(ch,pm,r);
  assert.equal(calls.filter(c=>c.k==="trade").length,trackingTrades+1);
  const header = await ch.group(new PublicKey(r.entries[0].g!));
  header!.endTs = bn(Math.floor(Date.now()/1000)-1);
  for(const [i,m] of gamma.entries()){ m.closed=true; m.prices=i?["0","1"]:["1","0"]; m.uma="disputed"; }
  await track(ch,pm,r); assert.deepEqual(r.entries.map(e=>e.status),["tracking","tracking"]);
  gamma.forEach(m=>{m.uma="resolved";});
  await track(ch,pm,r);
  assert.deepEqual(r.entries.map(e=>e.status),["settled","settled"]);
  assert.deepEqual(calls.filter(c=>c.k==="settle").map(c=>c.ref),[1,1,0]);
});
