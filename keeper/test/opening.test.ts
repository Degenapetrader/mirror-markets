import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Keypair, PublicKey } from "@solana/web3.js";
import type { MarketAccount, LpPositionAccount } from "@pm-amm/sdk";
import { config, root } from "../src/config.ts";
import { Chain } from "../src/chain.ts";
import { Registry } from "../src/registry.ts";
import { Polymarket, parseMarket } from "../src/polymarket.ts";
import { refreshMirrors } from "../src/mirror.ts";

test("registry intent recovers a standalone create and seed without rediscovery or a live price",async t=>{
  const dir=await mkdtemp(join(root,"keeper","test-opening-"));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const c=config({REGISTRY_FILE:join(dir,"registry.json"),MIRRORS_FILE:join(dir,"mirrors.json")});
  await writeFile(c.mirrors,JSON.stringify({binary:[{slug:"fixture"}],daily:[],group:[]}));
  const ch=new Chain(c,Keypair.generate()), pm=new Polymarket(c), r=new Registry(c.registry,false);
  const end=Math.floor(Date.now()/1000)+3600;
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
    if (memo.k==="deposit") { deposited=opts!.cost!; seeds++; throw new Error("crash after seed"); }
    assert.fail("unexpected action");
  };
  await refreshMirrors(ch,pm,r); assert.equal(creates,1); assert.equal(deposited,0);
  await writeFile(c.mirrors,JSON.stringify({binary:[],daily:[],group:[]}));
  pm.market=async()=>assert.fail("unexpected Gamma read"); pm.price=async()=>assert.fail("unexpected book read");
  await r.load(); await refreshMirrors(ch,pm,r); assert.equal(deposited,c.seed);
  await r.load(); assert.equal(r.entries[0].status,"opening");
  await refreshMirrors(ch,pm,r); await r.load();
  assert.equal(r.entries[0].status,"tracking"); assert.equal(creates,1); assert.equal(seeds,1);
});
