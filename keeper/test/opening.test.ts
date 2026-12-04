import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { createHash } from "node:crypto";
import { capitalPhi, inversePhi, phi } from "../../shared/quote.ts";
import { createRequire } from "node:module";
import { track } from "../src/main.ts";
import { SendTransactionError, Keypair, PACKET_DATA_SIZE, PublicKey, Transaction } from "@solana/web3.js";
import type { MarketAccount, GroupMarketAccount, LpPositionAccount } from "@pm-amm/sdk";
import { config, root } from "../src/config.ts";
import { action, type Mapping } from "../src/memo.ts";
import { buildTransaction, Chain } from "../src/chain.ts";
import { Registry } from "../src/registry.ts";
import { Polymarket, parseMarket } from "../src/polymarket.ts";
import { refreshMirrors } from "../src/mirror.ts";

function legacyOpening(ch:Chain,cond:string,end:number,ref:number) {
  const id=createHash("sha256").update(JSON.stringify([ch.signer.toBase58(),"",cond])).digest().readBigUInt64LE();
  return {v:1,k:"mirror",m:ch.client.marketPda(id).toBase58(),pm:{slug:"fixture",cond,token:"1"},
    g:null,label:"Fixture?",status:"opening",opening:{end,ref}};
}
function openingBook(pm:Polymarket,midpoint:()=>number) {
  const time=Date.now();
  pm.price=async token=>{
    const mid=midpoint(),book={mid,bid:mid-.001,ask:mid+.001,time,observedAt:Date.now()};
    pm["cache"].set(token,book);return book;
  };
}
test("a legacy standalone create is seeded when a live midpoint returns to bootstrap odds",async t=>{
  const dir=await mkdtemp(join(root,"keeper","test-opening-"));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const c=config({REGISTRY_FILE:join(dir,"registry.json"),MIRRORS_FILE:join(dir,"mirrors.json")});
  await writeFile(c.mirrors,JSON.stringify({binary:[{slug:"fixture"}],daily:[],group:[]}));
  const ch=new Chain(c,Keypair.generate(),join(dir,"state.json")), pm=new Polymarket(c), r=new Registry(c.registry,false);
  let end=Math.floor(Date.now()/1000)+3600;
  pm.market=async()=>parseMarket({slug:"fixture",question:"Fixture?",conditionId:"condition",closed:false,
    endDate:new Date(end*1000).toISOString(),outcomes:["Yes","No"],clobTokenIds:["1","2"]});
  pm.price=async()=>({time:Date.now(),observedAt:Date.now(),bid:.49,ask:.51,mid:.5});
  let deposited=0, seeds=0;
  await writeFile(c.registry,JSON.stringify([legacyOpening(ch,"condition",end,.5)])); await r.load();
  ch.market=async(_,context)=>{if (context) context.hash="empty";return {endTs:{toNumber:()=>end},group:PublicKey.default,initialPriceBps:5000,
    lZero:{isZero:()=>true},lastAccrualTs:{toNumber:()=>end-3600}} as MarketAccount;};
  ch.account=()=>({exposure:deposited,alignedSpend:0});
  ch.client.fetchLpPosition=async()=>deposited?{collateralDeposited:{toNumber:()=>deposited}} as LpPositionAccount:null;
  ch.send=async (memo,_,opts)=>{
    const disk=new Registry(c.registry,false); await disk.load();
    assert.equal(disk.entries[0].m,memo.m); assert.equal(disk.entries[0].status,"opening");
    if (memo.k==="deposit") { memo=await opts!.prepareDepositMemo!(); await opts!.beforeSubmit!(); assert.equal(memo.ref,.509); deposited=opts!.cost!; seeds++; throw new Error("crash after seed"); }
    assert.fail("unexpected action");
  };
  await writeFile(c.mirrors,JSON.stringify({binary:[],daily:[],group:[]}));
  pm.price=async()=>({time:Date.now(),observedAt:Date.now(),bid:.519,ask:.521,mid:.52});
  await r.load(); await refreshMirrors(ch,pm,r);
  assert.equal(deposited,0); assert.equal(r.entries[0].status,"opening");
  pm.price=async()=>({time:Date.now(),observedAt:Date.now(),bid:.508,ask:.510,mid:.509});
  await refreshMirrors(ch,pm,r); assert.equal(deposited,c.seed);
  pm.price=async()=>assert.fail("already funded pool needs no book");
  await r.load(); assert.equal(r.entries[0].status,"opening");
  await refreshMirrors(ch,pm,r); await r.load();
  assert.equal(r.entries[0].status,"tracking"); assert.equal(seeds,1);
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
test("legacy first seed and preflight retry check the projected empty or already bootstrapped pool",async t=>{
  const dir=await mkdtemp(join(root,"keeper","test-seed-")); t.after(()=>rm(dir,{recursive:true,force:true}));
  const c=config({REGISTRY_FILE:join(dir,"registry.json"),MIRRORS_FILE:join(dir,"mirrors.json")});
  await writeFile(c.mirrors,JSON.stringify({daily:[],binary:[{slug:"fixture"}],group:[]}));
  const ch=new Chain(c,Keypair.generate(),join(dir,"journal.json")), pm=new Polymarket(c), r=new Registry(c.registry,false);
  const {bn}:typeof import("@pm-amm/sdk")=createRequire(import.meta.url)("@pm-amm/sdk");
  const at=Math.floor(Date.now()/1000), end=at+3600;
  t.mock.method(Date,"now",()=>at*1000);
  const legacy=legacyOpening(ch,"a",end,.75);
  await writeFile(c.registry,JSON.stringify([legacy])); await r.load();
  await writeFile(join(dir,"journal.json"),JSON.stringify({wallet:ch.signer.toBase58(),program:c.program,accounts:{[legacy.m]:{exposure:0,alignedSpend:0}}})); await ch.load();
  ch.rpc.getBalanceAndContext=async()=>({context:{slot:1000},value:1e9});
  ch.freeCash=async()=>1e9-ch.reservedCash();
  let publicSeed=false, keeperSeed=false, mid=.75, tries=0, hash=0;
  pm.market=async()=>parseMarket({slug:"fixture",question:"Fixture?",conditionId:"a",closed:false,
    endDate:new Date(end*1000).toISOString(),outcomes:["Yes","No"],clobTokenIds:["1","2"]});
  openingBook(pm,()=>mid);
  const z=inversePhi(.85), depth=60, fixed=(n:number)=>bn(BigInt(Math.round(n*2**48)));
  ch.market=async(_,context)=>{if (context) {context.slot=4;context.hash=publicSeed?"funded":"empty";}return {endTs:bn(end),lastAccrualTs:bn(publicSeed?at:end-14400),initialPriceBps:7500,
    group:PublicKey.default,lZero:fixed(publicSeed?1:0),reserveNo:fixed(depth*(z*.85+phi(z))),
    reserveYes:fixed(depth*(z*.85+phi(z)-z)),winningSide:0,resolved:false} as MarketAccount;};
  let simulations=0;
  ch.rpc.simulateTransaction=async()=>{assert.ok(publicSeed);simulations++;return {context:{slot:4},value:{err:null,logs:[]}};};
  ch.lp=async()=>keeperSeed ? {collateralDeposited:bn(c.seed)} as LpPositionAccount:null;
  ch.rpc.getLatestBlockhashAndContext=async()=>({context:{slot:3},value:{blockhash:ch.client.marketPda(++hash).toBase58(),lastValidBlockHeight:90}});
  ch.rpc.getSignatureStatuses=async()=>({context:{slot:4},value:[{slot:4,err:null,confirmationStatus:"confirmed",confirmations:1}]});
  ch.rpc.sendRawTransaction=async bytes=>{
    const memo=JSON.parse(Transaction.from(bytes).instructions.at(-1)!.data.toString());
    assert.equal(memo.k,"deposit"); tries++;
    if (!publicSeed) {
      assert.equal(memo.pool,Number(mid.toFixed(4))); publicSeed=true;
      throw new SendTransactionError({action:"simulate",signature:"",transactionMessage:"fixture",logs:["Program failed"]});
    }
    assert.equal(memo.ref,.85);assert.equal(memo.pool,.85);keeperSeed=true;
    return "sig";
  };
  await refreshMirrors(ch,pm,r); assert.equal(tries,0);assert.equal(r.entries[0].status,"opening");
  mid=capitalPhi(inversePhi(.75)*Math.sqrt(3600/14400));
  await refreshMirrors(ch,pm,r);assert.equal(tries,1);assert.equal(keeperSeed,false);
  mid=.85;await refreshMirrors(ch,pm,r);assert.equal(tries,2);assert.equal(simulations,1);assert.equal(r.entries[0].status,"tracking");
});
test("atomic standalone opens and seeds at fresh odds and reconciles its single reserved signature",async t=>{
  const dir=await mkdtemp(join(root,"keeper","test-atomic-"));t.after(()=>rm(dir,{recursive:true,force:true}));
  const c=config({REGISTRY_FILE:join(dir,"registry.json"),MIRRORS_FILE:join(dir,"mirrors.json")});
  const wallet=Keypair.generate(),journal=join(dir,"journal.json"),ch=new Chain(c,wallet,journal),pm=new Polymarket(c);
  const r=new Registry(c.registry,false), end=Math.floor(Date.now()/1000)+86400;
  const slug="btc-updown-1d-1796144400", cond="0x"+"b".repeat(64), token="7".repeat(77), label="買".repeat(21);
  await writeFile(c.mirrors,JSON.stringify({binary:[{slug}],group:[],daily:[]}));
  pm.market=async()=>parseMarket({slug,question:label,conditionId:cond,clobTokenIds:[token,"8"],outcomes:["Up","Down"],
    closed:false,endDate:new Date(end*1000).toISOString()});
  let reads=0, sends=0, hash=0, validated=false;
  openingBook(pm,()=>++reads<=2?.6234:.6578);
  ch.market=async(_,context)=>{if (context) context.slot=3;return null;}; ch.lp=async()=>null;
  ch.rpc.getBalanceAndContext=async()=>({context:{slot:1000},value:1e9});
  ch.freeCash=async()=>1e9-ch.reservedCash();
  ch.rpc.getLatestBlockhashAndContext=async()=>({context:{slot:3},value:{blockhash:ch.client.marketPda(++hash).toBase58(),lastValidBlockHeight:90}});
  ch.rpc.sendRawTransaction=async bytes=>{
    sends++; const tx=Transaction.from(bytes); assert.ok(tx.verifySignatures());assert.ok(bytes.length<=PACKET_DATA_SIZE);
    const [init,seed]=tx.instructions.filter(ix=>ix.programId.equals(ch.client.programId));
    assert.equal(init.data.readUInt16LE(init.data.length-2),6578);
    assert.equal(seed.data.readBigUInt64LE(seed.data.length-8),BigInt(c.seed));
    const memos=tx.instructions.slice(-2).map(ix=>JSON.parse(ix.data.toString()));
    assert.equal(memos[0].k,"mirror"); assert.equal(memos[0].label,r.entries[0].label);
    assert.ok(Buffer.byteLength(memos[0].label)<Buffer.byteLength(label));assert.ok(label.startsWith(memos[0].label));
    assert.deepEqual([memos[1].k,memos[1].why,memos[1].ref],["create","open and seed mirror",.6578]);
    const reservation=ch.account(r.entries[0].m).pending!;
    assert.equal(reservation.cost,c.seed);assert.equal(reservation.expectedDeposit,c.seed);
    validated=true;throw new Error("response lost");
  };
  await refreshMirrors(ch,pm,r);assert.equal(sends,0);assert.equal(r.entries[0].status,"opening");
  const usable=pm.usable.bind(pm);
  pm.usable=async(token,opening)=>{
    const book=await usable(token,opening);
    if (ch.reservedCash()) pm["cache"].set(token,{...book,time:book.time+1});
    return book;
  };
  await refreshMirrors(ch,pm,r);assert.equal(sends,0);assert.equal(ch.reservedCash(),0);pm.usable=usable;
  // A pre-upgrade intent can still carry a label sized for initialization alone.
  await writeFile(c.registry,JSON.stringify([{...r.entries[0],label}]));await r.load();
  await refreshMirrors(ch,pm,r);assert.equal(sends,1);assert.ok(validated);assert.ok(ch.account(r.entries[0].m).pending);
  const restarted=new Chain(c,wallet,journal);await restarted.load();await r.load();
  restarted.rpc.getSignatureStatuses=async()=>({context:{slot:5},value:[{slot:4,err:null,confirmationStatus:"confirmed",confirmations:1}]});
  restarted.market=async()=>({group:PublicKey.default,endTs:{toNumber:()=>end},initialPriceBps:6578} as MarketAccount);
  restarted.lp=async()=>({collateralDeposited:{toNumber:()=>c.seed}} as LpPositionAccount);
  restarted.send=async()=>assert.fail("duplicate create or deposit");
  await refreshMirrors(restarted,pm,r);assert.equal(r.entries[0].status,"tracking");
  assert.equal(restarted.account(r.entries[0].m).exposure,c.seed); assert.equal(restarted.account(r.entries[0].m).pending,undefined);
});
async function discovery(t:import("node:test").TestContext) {
  const dir=await mkdtemp(join(root,"keeper","test-discovery-"));t.after(()=>rm(dir,{recursive:true,force:true}));
  const c=config({REGISTRY_FILE:join(dir,"registry.json"),MIRRORS_FILE:join(dir,"mirrors.json")});
  const ch=new Chain(c,Keypair.generate(),join(dir,"journal.json")), pm=new Polymarket(c), end=Math.floor(Date.now()/1000)+3600;
  const sources=(slug:string,cond=slug)=>parseMarket({slug,question:"X",conditionId:cond,clobTokenIds:["1".repeat(77),"2"],
    outcomes:["Yes","No"],endDate:new Date(end*1000).toISOString(),negRisk:true,closed:false});
  pm.market=async slug=>sources(slug);
  pm.price=async()=>({mid:.5,bid:.499,ask:.501,time:Date.now(),observedAt:Date.now()});
  ch.market=async()=>null;ch.lp=async()=>null;ch.rpc.getBalanceAndContext=async()=>({context:{slot:1000},value:1e9});
  ch.freeCash=async()=>1e9-ch.reservedCash();
  let hash=0;
  ch.rpc.getBlockHeight=async()=>3;
  ch.rpc.getLatestBlockhashAndContext=async()=>({context:{slot:3},value:{blockhash:ch.client.marketPda(++hash).toBase58(),lastValidBlockHeight:90}});
  ch.rpc.getSignatureStatuses=async()=>({context:{slot:4},value:[{slot:4,err:null,confirmationStatus:"confirmed",confirmations:1}]});
  return {c,ch,pm,end,sources};
}
test("separate seed rechecks bootstrap and reserve data after reservation and simulates a newly funded pool next loop",async t=>{
  const {c,ch,pm,end}=await discovery(t),r=new Registry(c.registry,false);
  const e=legacyOpening(ch,"fixture",end,.5);e.pm.token=(await pm.market(e.pm.slug)).token;
  await writeFile(c.mirrors,JSON.stringify({binary:[],daily:[],group:[]}));
  await writeFile(c.registry,JSON.stringify([e]));await r.load();
  await writeFile(join(dirname(c.registry),"journal.json"),JSON.stringify({wallet:ch.signer.toBase58(),program:c.program,accounts:{[e.m]:{exposure:0,alignedSpend:0}}}));
  await ch.load();ch.market=Chain.prototype.market.bind(ch);openingBook(pm,()=>.5);
  const {bn}:typeof import("@pm-amm/sdk")=createRequire(import.meta.url)("@pm-amm/sdk");
  let state=0,slot=5,checks=0,simulations=0,sends=0;
  ch.rpc.getAccountInfoAndContext=async(_,options)=>{
    if (ch.reservedCash()) {
      assert.equal(typeof options==="object" && options.minContextSlot,slot);
      checks++;slot++;
      if (state<2) state++;
    }
    return {context:{slot},value:{owner:ch.client.programId,executable:false,lamports:1,data:Buffer.from([state])}};
  };
  t.mock.method(ch.client.program.coder.accounts,"decode",(_:string,data:Buffer)=>({
    authority:ch.signer,collateralMint:ch.client.collateralMint,group:PublicKey.default,name:[88],
    initialPriceBps:5000,endTs:bn(end),lastAccrualTs:bn(end-3600),lZero:bn(BigInt(data[0])<<48n),
    reserveYes:bn(data[0]),reserveNo:bn(data[0]),resolved:false,winningSide:0
  }));
  ch.rpc.simulateTransaction=async()=>{simulations++;return {context:{slot},value:{err:null,logs:[]}};};
  ch.rpc.sendRawTransaction=async bytes=>{sends++;assert.equal(JSON.parse(Transaction.from(bytes).instructions.at(-1)!.data.toString()).pool,.5);return "seed";};
  for (const simulated of [0,1]) {
    await refreshMirrors(ch,pm,r);
    assert.equal(simulations,simulated);assert.equal(sends,0);assert.equal(ch.account(e.m).pending,undefined);
    assert.equal(r.entries[0].status,"opening");assert.equal(ch.account(e.m).exposure,0);
  }
  await refreshMirrors(ch,pm,r);assert.equal(checks,3);assert.equal(simulations,2);assert.equal(sends,1);
  assert.equal(ch.account(e.m).exposure,c.seed);assert.equal(r.entries[0].status,"tracking");
});
test("actual memo fits at the packet limit; one extra slug byte selects separate create and price-checked seed",async t=>{
  for (const extra of [0,1]) {
    const {c,ch,pm,end,sources}=await discovery(t), r=new Registry(c.registry,false);
    const cond="0x"+"a".repeat(64),id=createHash("sha256").update(JSON.stringify([ch.signer.toBase58(),"",cond])).digest().readBigUInt64LE();
    const key=ch.client.marketPda(id),m=key.toBase58();
    const mapping:Mapping={v:1,k:"mirror",m,pm:{slug:"x",token:"1".repeat(77),cond},g:null,label:"X"};
    const init=await ch.client.ix.initializeMarket({authority:ch.signer,marketId:id,endTs:end,name:"X",initialPriceBps:5000});
    const seed=await ch.client.ix.depositLiquidity({signer:ch.signer,market:key,amount:c.seed});
    const probe=buildTransaction(ch.signer,[init,seed],[mapping,action("create",m,"open and seed mirror",.5,.5,.5)]);
    probe.recentBlockhash=PublicKey.default.toBase58();const slug="x".repeat(1+PACKET_DATA_SIZE-65-probe.compileMessage().serialize().length+extra);
    await writeFile(c.mirrors,JSON.stringify({binary:[{slug}],daily:[],group:[]}));
    pm.market=async()=>sources(slug,cond);
    let mid=.5, created=false;
    openingBook(pm,()=>mid);
    ch.market=async(_,context)=>{if (context) {context.slot=4;context.hash=created?"empty":"absent";}return created ? {name:[88],group:PublicKey.default,endTs:{toNumber:()=>end},initialPriceBps:5000,
      lZero:{isZero:()=>true},lastAccrualTs:{toNumber:()=>end-3600}} as MarketAccount:null;};
    const sent:Transaction[]=[];
    ch.rpc.sendRawTransaction=async bytes=>{
      sent.push(Transaction.from(bytes));created=true;if(extra && sent.length===1) mid=.54;return "sig";
    };
    if (extra) {
      const source=pm.market,usable=pm.usable.bind(pm);
      for (const change of ["closed","identity","odds","timestamp"]) {
        let checked=false;
        pm.market=async slug=>{
          const p=await source(slug);
          if (!ch.sending.has(m)) return p;
          checked=true;assert.equal(ch.account(m).pending?.kind,"create");
          return {...p,closed:change==="closed",cond:change==="identity"?"wrong":p.cond};
        };
        pm.usable=async(token,opening)=>{
          const book=await usable(token,opening);
          if (ch.sending.has(m) && change==="timestamp") pm["cache"].set(token,{...book,time:book.time+1});
          return ch.sending.has(m) && change==="odds" ? {...book,mid:.54} : book;
        };
        await refreshMirrors(ch,pm,r);assert.ok(checked);assert.equal(sent.length,0);assert.equal(ch.account(m).pending,undefined);
      }
      pm.market=source;pm.usable=usable;
    }
    await refreshMirrors(ch,pm,r);
    assert.equal(sent.length,1);
    const instructions=(tx:Transaction)=>tx.instructions.filter(ix=>ix.programId.equals(ch.client.programId)).map(ix=>ix.data);
    assert.deepEqual(instructions(sent[0]),extra ? [init.data]:[init.data,seed.data]);
    assert.equal(JSON.parse(sent[0].instructions.at(-2)!.data.toString()).pm.slug,slug);
    if (!extra) assert.equal(sent[0].serialize().length,PACKET_DATA_SIZE);
    else {
      assert.equal(r.entries[0].status,"opening");assert.equal(ch.account(m).exposure,0);
      mid=.507;await refreshMirrors(ch,pm,r);assert.equal(sent.length,2);
      assert.deepEqual(instructions(sent[1]),[seed.data]);assert.equal(JSON.parse(sent[1].instructions.at(-1)!.data.toString()).ref,mid);
    }
    assert.equal(r.entries[0].status,"tracking");assert.equal(ch.account(m).exposure,c.seed);
  }
});
test("existing deterministic PDA recovers its stored UTF-8 label without sizing an initialization packet",async t=>{
  const {c,ch,pm,end,sources}=await discovery(t),r=new Registry(c.registry,false),slug="long-".repeat(140);
  await writeFile(c.mirrors,JSON.stringify({binary:[{slug}],daily:[],group:[]}));
  pm.market=async()=>sources(slug,"condition");
  const stored="Stored café",m=legacyOpening(ch,"condition",end,.5).m;
  ch.market=async key=>{assert.equal(key.toBase58(),m);return {group:PublicKey.default,endTs:{toNumber:()=>end},
    initialPriceBps:5500,name:[...Buffer.from(stored),0,0]} as MarketAccount;};
  ch.lp=async()=>({collateralDeposited:{toNumber:()=>c.seed}} as LpPositionAccount);
  let builds=0;ch.client.ix.initializeMarket=async()=>{builds++;throw new Error("unexpected sizing");};
  pm.usable=async()=>assert.fail("funded market requires no new price");
  await refreshMirrors(ch,pm,r);assert.equal(builds,0);assert.equal(r.entries.length,1);
  assert.deepEqual([r.entries[0].m,r.entries[0].label,r.entries[0].status],[m,stored,"tracking"]);
  assert.equal(ch.account(m).exposure,c.seed);
});
test("discovery rechecks SOL before binary, daily and group append and again before publishing opening",async t=>{
  for (const kind of ["binary","daily","group","memo"]) {
    const {c,ch,pm,sources}=await discovery(t);
    const r=new Registry(c.registry,false,async memo=>{await ch.send(memo,[]);});
    await writeFile(c.mirrors,JSON.stringify({binary:kind==="binary" || kind==="memo"?[{slug:"one"}]:[],
      daily:kind==="daily"?[{asset:"BTC"}]:[],group:kind==="group"?[{eventSlug:"evt",maxLegs:2}]:[]}));
    ch.group=async()=>null;pm.event=async()=>({slug:"evt",name:"event",markets:[sources("one"),sources("two")]});
    let checks=0,sends=0;
    ch.rpc.getBalanceAndContext=async()=>({context:{slot:1000},value:++checks===1 && kind==="memo" ? 100_000_000 : 99_999_999});
    ch.rpc.sendRawTransaction=async()=>{sends++;return "sig";};
    await refreshMirrors(ch,pm,r);assert.equal(sends,0);
    assert.equal(checks,kind==="memo"?2:1);assert.equal(r.entries.length,kind==="memo"?1:0);
    if (kind==="memo") {
      assert.equal(r.entries[0].statusMemo?.status,"opening");
      ch.rpc.getBalanceAndContext=async()=>({context:{slot:1000},value:100_000_000});await ch.refreshSol();await r.flush(r.entries[0].m);
      assert.equal(sends,1);assert.equal(r.entries[0].statusMemo,undefined);
    }
  }
});
test("expired group attaches created slots without a deposit and settles only a complete header",async t=>{
  t.mock.method(globalThis,"fetch",async(url:string)=>{
    const cond=new URL(url).pathname.split("/").at(-1)!;
    return Response.json({condition_id:cond,closed:true,tokens:[{token_id:cond,winner:cond==="a"},{token_id:"other",winner:cond==="b"}]});
  });
  const dir=await mkdtemp(join(root,"keeper","test-expired-"));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const c=config({REGISTRY_FILE:join(dir,"registry.json"),MIRRORS_FILE:join(dir,"mirrors.json")});
  await writeFile(c.mirrors,JSON.stringify({binary:[],daily:[],group:[]}));
  const ch=new Chain(c,Keypair.generate(),join(dir,"state.json")),pm=new Polymarket(c);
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
