import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Keypair, PublicKey } from "@solana/web3.js";
import { ACCOUNT_SIZE, TOKEN_PROGRAM_ID } from "@solana/spl-token";
import type { MarketAccount, LpPositionAccount } from "@pm-amm/sdk";
import { config, root } from "../src/config.ts";
import { Chain } from "../src/chain.ts";
import { topUp } from "../src/cash.ts";
import { dailySlugs, parseMarket, Polymarket } from "../src/polymarket.ts";
import { Registry } from "../src/registry.ts";

test("free collateral deducts pending debits and pins the wallet read",async t=>{
  const dir=await mkdtemp(join(root,"keeper","test-free-")); t.after(()=>rm(dir,{recursive:true,force:true}));
  const file=join(dir,"state.json"), c=config({}), key=Keypair.generate(), ch=new Chain(c,key,file);
  await writeFile(file,JSON.stringify({wallet:key.publicKey.toBase58(),program:c.program,accounts:{
    leg:{exposure:100,alignedSpend:0,confirmedSlot:55,pending:{cost:32}},other:{exposure:100,alignedSpend:0,pending:{cost:-30}}}}));
  await ch.load();
  const data=Buffer.alloc(ACCOUNT_SIZE); ch.client.collateralMint.toBuffer().copy(data); ch.signer.toBuffer().copy(data,32);
  data.writeBigUInt64LE(100n,64);data[108]=1;
  ch.rpc.getAccountInfo=async(_,options)=>{
    assert.deepEqual(options,{commitment:"confirmed",minContextSlot:55});
    return {data,owner:TOKEN_PROGRAM_ID,executable:false,lamports:1};
  };
  assert.equal(await ch.freeCash(),68);
});

test("faucet thresholds, dry run, persisted cooldown and both forms of Retry-After",async t=>{
  const dir=await mkdtemp(join(root,"keeper","test-faucet-")); t.after(()=>rm(dir,{recursive:true,force:true}));
  const c=config({}), wallet=Keypair.generate(), file=join(dir,"journal.json");
  let ch=new Chain(c,wallet,file), cash=c.faucetBelow, at=Date.UTC(2026,11,2), requests=0;
  t.mock.method(Date,"now",()=>at);
  let retry:string|null=null;
  t.mock.method(globalThis,"fetch",async(url:string,opts:RequestInit)=>{
    requests++; assert.equal(url,"https://pm-amm-devnet.vercel.app/api/faucet");
    assert.equal(opts.method,"POST"); assert.deepEqual(JSON.parse(String(opts.body)),{wallet:wallet.publicKey.toBase58()});
    return retry ? new Response("limited",{status:429,headers:{"Retry-After":retry}}) : new Response("ok");
  });
  ch.freeCash=async()=>cash; await ch.claimFaucet(); assert.equal(requests,0);
  c.dry=true;await ch.claimFaucet(true);assert.equal(requests,0);c.dry=false;
  await ch.claimFaucet(true);assert.equal(requests,1);await ch.claimFaucet(true);assert.equal(requests,1);
  at+=61*60000;requests=0;
  cash--; c.dry=true; await ch.claimFaucet(); assert.equal(requests,0); c.dry=false;
  await Promise.all([ch.claimFaucet(),ch.claimFaucet()]); assert.equal(requests,1);
  ch=new Chain(c,wallet,file);await ch.load();ch.freeCash=async()=>cash;
  at+=61*60000-1;await ch.claimFaucet();assert.equal(requests,1);
  at++;retry="7200";await ch.claimFaucet();assert.equal(requests,2);
  at+=7200000-1;await ch.claimFaucet();assert.equal(requests,2);
  at++;retry=new Date(at+3*3600000).toUTCString();await ch.claimFaucet();assert.equal(requests,3);
  at+=2*3600000;await ch.claimFaucet();assert.equal(requests,3);
});

test("top-ups preserve cash and exposure caps, prioritize current dailies and balance the whole group",async t=>{
  const dir=await mkdtemp(join(root,"keeper","test-topup-"));t.after(()=>rm(dir,{recursive:true,force:true}));
  const file=join(dir,"journal.json"),c=config({}),ch=new Chain(c,Keypair.generate(),file),pm=new Polymarket(c),registry=new Registry("",true);
  const submit=ch.send.bind(ch);
  const [daily,next]=dailySlugs("BTC"), group=ch.client.groupPda(1);
  const slugs=["leg-a","leg-b","binary",next,daily], keys=slugs.map((_,i)=>ch.client.marketPda(i));
  registry.entries=slugs.map((slug,i)=>({v:1,k:"mirror",m:keys[i].toBase58(),label:slug,status:"tracking",
    g:i<2?group.toBase58():null,pm:{slug,token:slug,cond:slug}}));
  let cash=550e6, end=Math.floor(Date.now()/1000)+86400, outside=false;
  const totals=[100e6,100e6,590e6,100e6,100e6], exposure=[100e6,100e6,590e6,100e6,980e6];
  const actions:string[]=[];
  ch.freeCash=async()=>cash; ch.ready=async()=>{};
  const index=(m:string)=>keys.findIndex(k=>k.toBase58()===m);
  let blockedLeg=-1, extremeLeg=-1;
  ch.account=m=>({exposure:exposure[index(m)],alignedSpend:0,deposit_infeasible:index(m)===blockedLeg?{price:.5,outside:false}:undefined});
  ch.lp=async k=>({collateralDeposited:{toNumber:()=>totals[index(k.toBase58())]}} as LpPositionAccount);
  const pool=(k:PublicKey)=>({group:index(k.toBase58())<2?group:PublicKey.default,
    endTs:{toNumber:()=>end},lastAccrualTs:{toNumber:()=>end-86400},lZero:1n<<48n,reserveYes:index(k.toBase58())===extremeLeg ? 1000n<<48n : 0n,reserveNo:0n,
    resolved:false,winningSide:0} as unknown as MarketAccount);
  ch.market=async k=>pool(k);
  ch.liquiditySnapshot=async keys=>({markets:keys.map(pool),positions:await Promise.all(keys.map(key=>ch.lp(key)))});
  pm.market=async slug=>parseMarket({slug,question:slug,conditionId:slug,clobTokenIds:[slug,"other"],outcomes:["Yes","No"],
    closed:false,endDate:new Date(end*1000).toISOString()});
  pm.price=async token=>{
    const mid=token.startsWith("leg") ? (outside && token==="leg-b"?.7:.55) : .5;
    return {mid,bid:mid-.01,ask:mid+.01,time:Date.now(),observedAt:Date.now()};
  };
  ch.send=async(memo,_,opts)=>{
    const prepared=await opts!.prepareDepositMemo!(), i=index(memo.m), amount=opts!.cost!;
    assert.equal(prepared.ref,i<2?.55:.5);
    assert.equal(prepared.why,i<2?"top up liquidity, normalized target 0.5000":"top up liquidity");
    assert.equal(opts!.expectedDeposit,totals[i]+amount);
    const otherTied=i<2 && totals[1-i]===totals[i] && blockedLeg!==1-i && extremeLeg!==1-i;
    assert.equal(opts!.keepCash,c.reserve+(otherTied ? amount : 0));
    actions.push(slugs[i]);totals[i]+=amount;exposure[i]+=amount;cash-=amount;return 55;
  };
  await topUp(ch,pm,registry); assert.deepEqual(actions,[daily]);assert.equal(totals[4],120e6);
  await topUp(ch,pm,registry); assert.deepEqual(actions,[daily,"binary"]);assert.equal(totals[2],600e6);
  outside=true;await topUp(ch,pm,registry);assert.equal(actions.length,2);outside=false;
  end=Math.floor(Date.now()/1000)+6*3600;await topUp(ch,pm,registry);assert.equal(actions.length,2);end+=86400;
  await topUp(ch,pm,registry);await topUp(ch,pm,registry);
  assert.deepEqual(actions,[daily,"binary","leg-a","leg-b"]);assert.deepEqual(totals.slice(0,2),[210e6,210e6]);assert.equal(cash,c.reserve);
  await topUp(ch,pm,registry);assert.equal(actions.length,4);
  cash=2000e6;await topUp(ch,pm,registry);assert.equal(totals[0],410e6);
  blockedLeg=1;await topUp(ch,pm,registry);assert.equal(actions.at(-1),"leg-a");assert.equal(totals[0],600e6);
  blockedLeg=-1;extremeLeg=1;const afterEligible=actions.length, source=pm.market;
  let sourceReads=0;pm.market=async slug=>{sourceReads++;return source(slug);};
  await topUp(ch,pm,registry);assert.equal(actions.length,afterEligible);assert.equal(sourceReads,0);
  extremeLeg=-1;await topUp(ch,pm,registry);assert.equal(actions.length,afterEligible+1);assert.equal(actions.at(-1),"leg-b");
  registry.entries=registry.entries.slice(0,2);
  const send=ch.send;
  for (const change of ["newly eligible sibling","blocked sibling","new least-funded sibling","smaller funding gap"]) {
    totals[0]=100e6;totals[1]=180e6;blockedLeg=change==="newly eligible sibling" ? 1 : -1;
    let prepares=0;
    ch.send=async(...args)=>{
      prepares++;
      if (change==="newly eligible sibling") blockedLeg=-1;
      if (change==="blocked sibling") blockedLeg=1;
      if (change==="new least-funded sibling") totals[1]=90e6;
      if (change==="smaller funding gap") totals[1]=110e6;
      return send(...args);
    };
    const before:number=actions.length;await topUp(ch,pm,registry);
    assert.equal(prepares,1,change);assert.equal(actions.length,before,change);
  }
  // Both legs tie at selection. One raw unit leaves the wallet before the serialized reservation.
  totals[0]=totals[1]=100e6;cash=c.reserve+2*c.topupChunk;blockedLeg=-1;
  await writeFile(file,JSON.stringify({wallet:ch.signer.toBase58(),program:c.program,
    accounts:Object.fromEntries(registry.entries.map(e=>[e.m,ch.account(e.m)]))}));
  await ch.load();ch.send=submit;
  ch.rpc.getBalanceAndContext=async()=>({context:{slot:10},value:1e9});
  ch.rpc.getLatestBlockhashAndContext=async()=>({context:{slot:10},value:{blockhash:ch.client.marketPda(10).toBase58(),lastValidBlockHeight:100}});
  let simulated=0,broadcasts=0;
  ch.rpc.simulateTransaction=async()=>{simulated++;cash--;return {context:{slot:10},value:{err:null,logs:[]}};};
  ch.rpc.sendRawTransaction=async()=>{broadcasts++;throw new Error("overspent group cash");};
  const logs:string[]=[];t.mock.method(console,"log",(line:string)=>logs.push(line));
  await topUp(ch,pm,registry);
  assert.equal(simulated,1);assert.equal(broadcasts,0);assert.equal(ch.reservedCash(),0);
  assert.ok(logs.some(line=>JSON.parse(line).reason==="Wallet cash exhausted"));
});
