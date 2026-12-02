import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { config, externalKeyPath, root } from "../src/config.ts";
import { Keypair, Connection } from "@solana/web3.js";
import { Chain } from "../src/chain.ts";
test("devnet defaults and mandatory RPC/mint checks",()=>{
  const c=config({});
  assert.deepEqual([c.faucetBelow,c.reserve,c.targetLiquidity,c.topupChunk,c.maxExposure],[2000e6,300e6,600e6,200e6,1000e6]);
  assert.equal(config({}).dry,false); assert.equal(config({DRY_RUN:"true"}).openSeed,5e6);
  assert.throws(()=>config({PROGRAM_ID:Keypair.generate().publicKey.toBase58()}),/PROGRAM_ID/);
  for (const key of ["SEED_LIQUIDITY_USDC","GROUP_OPEN_SEED_USDC"]) {
    assert.throws(()=>config({[key]:"0.000999"}),/1000/);
    assert.doesNotThrow(()=>config({[key]:"0.001"}));
  }
  for (const RPC_URL of ["https://api.mainnet-beta.solana.com","https://api.mainnet-beta.solana.com/devnet",
    "https://api.devnet.solana.com.evil.example","http://api.devnet.solana.com","https://api.devnet.solana.com@evil.example"])
    assert.throws(()=>config({RPC_URL}),/devnet/);
  assert.throws(()=>config({USDC_MINT:"EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v"}),/mUSDC/);
  for (const env of [{DRY_RUN:"1"},{MAX_TRADE_USDC:"NaN"},{MAX_TRADE_USDC:"-1"},{ALIGN_MAX_USDC:"0.0000001"}])
    assert.throws(()=>config(env));
});
test("published keeper name is Mirror Markets and the legacy wallet default is preserved",()=>{
  const pkg=JSON.parse(readFileSync(join(root,"keeper","package.json"),"utf8"));
  const readme=readFileSync(join(root,"keeper","README.md"),"utf8");
  assert.equal(pkg.name,"mirror-markets-keeper");assert.match(readme,/^# Mirror Markets\r?\n/);
  assert.match(readme,/Mirror Markets mirrors Polymarket/);assert.match(config({}).keypair,/\.pricekeeper-devnet\.keypair\.json$/);
});
test("existing files and new wallet destinations must be outside the repository",()=>{
  assert.throws(()=>externalKeyPath(join(root,"PLAN.md")),/outside/);
  assert.throws(()=>externalKeyPath(join(root,"keeper","wallet.json"),true),/outside/);
});
test("a devnet-labelled provider serving another genesis hash fails startup",async t=>{
  const c = config({RPC_URL:"https://devnet.provider.example"});
  t.mock.method(Connection.prototype,"getGenesisHash",async function(this:Connection) {
    return this.rpcEndpoint===c.rpc ? "other-cluster" : "canonical-devnet";
  });
  await assert.rejects(new Chain(c,Keypair.generate()).load(),/genesis hash/);
});
