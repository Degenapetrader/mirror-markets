import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Keypair, SendTransactionError, Transaction } from "@solana/web3.js";
import { Chain } from "../src/chain.ts";
import { action } from "../src/memo.ts";
import { config, root } from "../src/config.ts";
async function setup(t: import("node:test").TestContext,dry = false) {
  const dir = await mkdtemp(join(root,"keeper","test-send-"));
  t.after(async()=>{ await rm(dir,{recursive:true,force:true}); });
  const key = Keypair.generate(), file = join(dir,"state.json"), c = config({DRY_RUN:String(dry)});
  const ch = new Chain(c,key,file), m = ch.client.marketPda(1);
  if (!dry) {
    await writeFile(file,JSON.stringify({wallet:key.publicKey.toBase58(),program:c.program,
      accounts:{[m.toBase58()]:{exposure:0,alignedSpend:0}}}));
    await ch.load();
  }
  const buy = action("trade",m.toBase58(),"align group leg to Polymarket at open",.6,.5,.595);
  const ixs = [...ch.atas(m,true),await ch.client.ix.swap({signer:key.publicKey,creatorAuthority:key.publicKey,market:m,
    direction:"usdcToYes",amountIn:100,minOutput:150})];
  let height = 1;
  ch.rpc.getLatestBlockhashAndContext = async()=>({context:{slot:height},value:{
    blockhash:ch.client.marketPda(++height).toBase58(),lastValidBlockHeight:100}});
  return {ch,key,c,dir,file,m,buy,ixs};
}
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
  restored.rpc.getEpochInfo = async()=>({absoluteSlot:9,blockHeight:9,epoch:0,slotIndex:9,slotsInEpoch:100});
  restored.rpc.getSignatureStatuses = async()=>({context:{slot:1},value:[null]});
  await assert.rejects(restored.ready(m.toBase58()),/pending/);
  await assert.rejects(restored.send(buy,ixs,{cost:100,align:100}),/pending/);
  restored.rpc.getSignatureStatuses = async()=>({context:{slot:2},value:[{slot:2,confirmations:1,
    confirmationStatus:"confirmed",err:null}]});
  await restored.ready(m.toBase58()); await restored.ready(m.toBase58());
  assert.deepEqual(restored.account(m.toBase58()),{exposure:100,alignedSpend:100,confirmedSlot:2}); assert.equal(sends,1);
});
test("a definite simulation failure gets at most one newly signed retry",async t=>{
  const {ch,m,buy,ixs} = await setup(t);
  const hashes: (string|undefined)[] = [];
  ch.rpc.sendRawTransaction = async raw=>{
    hashes.push(Transaction.from(raw).recentBlockhash);
    throw new SendTransactionError({action:"simulate",signature:"",transactionMessage:"slippage"});
  };
  await assert.rejects(ch.send(buy,ixs,{cost:100,align:100}),/Simulation failed/);
  assert.equal(hashes.length,2); assert.notEqual(hashes[0],hashes[1]);
  assert.deepEqual(ch.account(m.toBase58()),{exposure:0,alignedSpend:0});
});
test("expired ambiguous buys retain their budget when transaction history was pruned",async t=>{
  const {ch,m,buy,ixs} = await setup(t);
  ch.rpc.sendRawTransaction = async()=>{throw new Error("connection lost");};
  await assert.rejects(ch.send(buy,ixs,{cost:100,align:100}),/connection lost/);
  ch.rpc.getSignatureStatuses = async()=>({context:{slot:110},value:[null]});
  ch.rpc.getEpochInfo = async()=>({absoluteSlot:120,blockHeight:110,epoch:0,slotIndex:120,slotsInEpoch:200});
  ch.rpc.getFirstAvailableBlock = async()=>50;
  await assert.rejects(ch.ready(m.toBase58()),/pending/); assert.ok(ch.account(m.toBase58()).pending);
  ch.rpc.getSignatureStatuses = async()=>({context:{slot:120},value:[null]});
  await ch.ready(m.toBase58());
  assert.deepEqual(ch.account(m.toBase58()),{exposure:100,alignedSpend:100});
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
  assert.deepEqual(ch.account(m.toBase58()),{exposure:10,alignedSpend:100,confirmedSlot:50});
  ch.rpc.getMultipleAccountsInfo=async(_,opts)=>{assert.deepEqual(opts,{commitment:"confirmed",minContextSlot:50});return [null,null,null];};
  await ch.balances(m);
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
  restored.rpc.getSignatureStatuses=async(_,opts)=>{
    assert.equal(opts?.searchTransactionHistory,true);return {context:{slot:901},value:[null]};
  };
  await restored.ready(buy.m); assert.equal(restored.account(buy.m).pending,undefined);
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
  assert.equal(submissions,0); assert.deepEqual(ch.account(buy.m),{exposure:0,alignedSpend:0});
});
test("dry-run never signs or submits and caps reject before submission",async t=>{
  const {ch,dir,buy,ixs} = await setup(t,true);
  ch.rpc.getLatestBlockhashAndContext = async()=>{assert.fail("network in dry run");};
  await ch.send(buy,ixs,{cost:100,align:100}); assert.deepEqual(await readdir(dir),[]);
  await assert.rejects(ch.send(buy,ixs,{cost:ch.c.maxTrade+1}),/cap/);
  await assert.rejects(ch.send(buy,ixs,{align:ch.c.alignMax+1}),/cap/);
});
