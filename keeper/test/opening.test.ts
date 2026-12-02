import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { track } from "../src/main.ts";
import { Keypair, PublicKey } from "@solana/web3.js";
import type { MarketAccount, GroupMarketAccount, LpPositionAccount } from "@pm-amm/sdk";
import { config, root } from "../src/config.ts";
import { Chain } from "../src/chain.ts";
import { Registry } from "../src/registry.ts";
import { Polymarket, parseMarket } from "../src/polymarket.ts";
import { refreshMirrors } from "../src/mirror.ts";

test("registry intent recovers a standalone create and seed when a live midpoint returns to bootstrap odds",async t=>{
  const dir=await mkdtemp(join(root,"keeper","test-opening-"));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const c=config({REGISTRY_FILE:join(dir,"registry.json"),MIRRORS_FILE:join(dir,"mirrors.json")});
  await writeFile(c.mirrors,JSON.stringify({binary:[{slug:"fixture"}],daily:[],group:[]}));
  const ch=new Chain(c,Keypair.generate()), pm=new Polymarket(c), r=new Registry(c.registry,false);
  let end=Math.floor(Date.now()/1000)+3600;
  pm.market=async()=>parseMarket({slug:"fixture",question:"Fixture?",conditionId:"condition",closed:false,
    endDate:new Date(end*1000).toISOString(),outcomes:["Yes","No"],clobTokenIds:["1","2"]});
  pm.price=async()=>({time:Date.now(),bid:.49,ask:.51,mid:.5});
  let created=false, deposited=0, creates=0, seeds=0;
  ch.market=async()=>created?{endTs:{toNumber:()=>end},group:PublicKey.default,initialPriceBps:5000} as MarketAccount:null;
  ch.account=()=>({exposure:deposited,alignedSpend:0});
  ch.client.fetchLpPosition=async()=>deposited?{collateralDeposited:{toNumber:()=>deposited}} as LpPositionAccount:null;
  ch.send=async (memo,_,opts)=>{
    const disk=new Registry(c.registry,false); await disk.load();
    assert.equal(disk.entries[0].m,memo.m); assert.equal(disk.entries[0].status,"opening");
    if (memo.k==="create") { created=true; creates++; throw new Error("crash after create"); }
    if (memo.k==="deposit") { assert.equal(memo.ref,.509); deposited=opts!.cost!; seeds++; throw new Error("crash after seed"); }
    assert.fail("unexpected action");
  };
  await refreshMirrors(ch,pm,r); assert.equal(creates,1); assert.equal(deposited,0);
  await writeFile(c.mirrors,JSON.stringify({binary:[],daily:[],group:[]}));
  pm.price=async()=>({time:Date.now(),bid:.519,ask:.521,mid:.52});
  await r.load(); await refreshMirrors(ch,pm,r);
  assert.equal(deposited,0); assert.equal(r.entries[0].status,"opening");
  pm.price=async()=>({time:Date.now(),bid:.508,ask:.510,mid:.509});
  await refreshMirrors(ch,pm,r); assert.equal(deposited,c.seed);
  pm.price=async()=>assert.fail("already funded pool needs no book");
  await r.load(); assert.equal(r.entries[0].status,"opening");
  await refreshMirrors(ch,pm,r); await r.load();
  assert.equal(r.entries[0].status,"tracking"); assert.equal(creates,1); assert.equal(seeds,1);
  const record=r.entries[0]; deposited=0;
  for (const expired of [false,true]) {
    if (expired) end=Math.floor(Date.now()/1000)-1;
    await writeFile(c.registry,JSON.stringify([{...record,status:"opening",opening:{end,ref:.5}}])); await r.load();
    const source=pm.market;
    pm.market=expired ? async()=>assert.fail("expired pool needs no feed to skip its seed")
      : async slug=>({...await source(slug),closed:true});
    await refreshMirrors(ch,pm,r);
    assert.equal(r.entries[0].status,"tracking");assert.equal(seeds,1);assert.equal(deposited,0);
  }
});
test("expired group attaches created slots without a deposit and settles only a complete header",async t=>{
  const dir=await mkdtemp(join(root,"keeper","test-expired-"));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const c=config({REGISTRY_FILE:join(dir,"registry.json"),MIRRORS_FILE:join(dir,"mirrors.json")});
  await writeFile(c.mirrors,JSON.stringify({binary:[],daily:[],group:[]}));
  const ch=new Chain(c,Keypair.generate()),pm=new Polymarket(c);
  const end=Math.floor(Date.now()/1000)-10, ts={toNumber:()=>end}, signer=ch.signer.toBase58();
  const id=(...parts:string[])=>createHash("sha256").update(JSON.stringify(parts)).digest().readBigUInt64LE();
  const g=ch.client.groupPda(id(signer,"group","fixture")).toBase58();
  const plan=["a","b"].map((cond,index)=>({v:1,k:"mirror",m:ch.client.marketPda(id(signer,g,cond)).toBase58(),
    g,label:cond,status:"opening",pm:{cond,slug:cond,token:cond},opening:{end,ref:index?.3:.7,group:{slug:"fixture",name:"Fixture",index,count:2}}}));
  pm.market=async slug=>parseMarket({slug,question:slug,conditionId:slug,closed:true,endDate:new Date(end*1000).toISOString(),
    outcomes:["Yes","No"],clobTokenIds:[slug,"other"],outcomePrices:slug==="a"?["1","0"]:["0","1"],umaResolutionStatus:"resolved"});
  for (const missing of [true,false]) {
    await writeFile(c.registry,JSON.stringify(plan));const r=new Registry(c.registry,false);await r.load();
    const header={authority:ch.signer,legs:[PublicKey.default,PublicKey.default],legCount:2,resolved:false,endTs:ts,winningLeg:0} as GroupMarketAccount;
    const markets=plan.map(()=>({group:PublicKey.default,endTs:ts,initialPriceBps:5000,resolved:false,winningSide:0,
      lastAccrualTs:ts,lZero:0n,reserveYes:0n,reserveNo:0n} as unknown as MarketAccount));
    ch.group=async()=>header; ch.market=async key=>{
      const index=plan.findIndex(e=>e.m===key.toBase58());return missing && index===0 ? null:markets[index];
    };
    ch.account=()=>({exposure:0,alignedSpend:0});ch.lp=async()=>null;ch.balances=async()=>({yes:0,no:0,usdc:0});
    const actions:string[]=[];
    ch.send=async(memo,ixs,opts)=>{
      const index=plan.findIndex(e=>e.m===memo.m);
      actions.push(memo.why);
      if (memo.why==="attach expired leg (no deposit)") {
        assert.equal(memo.k,"create"); assert.equal(memo.ref,plan[index].opening.ref);
        assert.equal(ixs.length,1);assert.equal(opts?.cost,0);
        header.legs[index]=new PublicKey(memo.m); markets[index].group=new PublicKey(g);
      } else if (memo.why==="record final group winner") header.resolved=true;
      else {markets[index].resolved=true;markets[index].winningSide=index===0?1:2;}
      return 51;
    };
    await refreshMirrors(ch,pm,r); assert.equal(r.entries[0].status,missing?"manual":"tracking");
    assert.equal(r.entries[1].status,"tracking");await track(ch,pm,r);
    assert.deepEqual(r.entries.map(e=>e.status),missing?["manual","manual"]:["settled","settled"]);
    assert.equal(actions.filter(a=>a==="attach expired leg (no deposit)").length,missing?1:2);
    assert.equal(header.resolved,!missing);
  }
});
