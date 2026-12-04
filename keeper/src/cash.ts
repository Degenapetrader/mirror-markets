import { PublicKey } from "@solana/web3.js";
import type { MarketAccount } from "@pm-amm/sdk";
import { marketState } from "../../shared/quote.ts";
import { Chain, depositPriceInBand, log, message } from "./chain.ts";
import { action, type Entry } from "./memo.ts";
import { dailySlugs, Polymarket, quality } from "./polymarket.ts";
import type { Registry } from "./registry.ts";

export async function topUp(ch:Chain,pm:Polymarket,registry:Registry) {
  if (!ch.canSpend) return;
  const c=ch.c, cash=await ch.freeCash();
  if (cash<=c.reserve || ch.stopping) return;
  const current=new Set(["BTC","ETH","SOL"].map(asset=>dailySlugs(asset)[0]));
  const standalone=registry.entries.filter(e=>!e.g && e.status==="tracking");
  const batches:Entry[][]=[
    ...standalone.filter(e=>current.has(e.pm.slug)).map(e=>[e]),
    ...standalone.filter(e=>!/^(btc|eth|sol)-updown-1d-\d+$/.test(e.pm.slug)).map(e=>[e])
  ];
  for (const g of new Set(registry.entries.map(e=>e.g).filter(Boolean))) {
    const legs=registry.entries.filter(e=>e.g===g);
    if (legs.every(e=>e.status==="tracking")) batches.push(legs);
  }
  for (const legs of batches) {
    if (ch.stopping) return;
    const keys=legs.map(e=>new PublicKey(e.m));
    let submitting=false;
    try {
      const totals:number[]=[];
      const pools:MarketAccount[]=[];
      for (const [i,e] of legs.entries()) {
        await ch.ready(e.m,true);
        const pool=await ch.loopMarket(keys[i]);
        if (!pool) throw new Error("Missing top-up pool");
        pools.push(pool);
        const price=marketState(pool).price;
        if (await ch.depositBlocked(e.m,price) || !depositPriceInBand(price)) {totals.push(Infinity);continue;}
        totals.push((await ch.loopLp(keys[i]))?.collateralDeposited.toNumber() ?? 0);
      }
      const least=Math.min(...totals);
      if (!Number.isFinite(least)) continue;
      const i=totals.indexOf(least), e=legs[i], market=keys[i];
      const tied=legs.filter((_,j)=>totals[j]===least);
      const room=Math.min(...tied.map(leg=>c.maxExposure-ch.account(leg.m).exposure));
      const next=Math.min(c.targetLiquidity,...totals.filter(n=>n>least));
      const amount=Math.min(next-least,c.topupChunk,room,Math.floor((cash-c.reserve)/tied.length));
      if (amount<1000) continue;
      let validUntil:number|undefined, price:number, finalCheck:()=>undefined;
      async function check(markets:MarketAccount[],deposited:number) {
        if (deposited!==least) throw new Error("Keeper LP deposit changed");
        validUntil=Math.min(...markets.map(m=>(m.endTs.toNumber()-6*3600)*1000));
        const states=markets.map(m=>marketState(m));
        price=states[i].price;
        if (!depositPriceInBand(price)) throw new Error("Top-up price outside 15%..85%");
        if (states.some((s,j)=>s.resolved || s.secondsLeft<=6*3600 || s.lEff<=0 ||
          !markets[j].group.equals(e.g ? new PublicKey(e.g) : PublicKey.default))) throw new Error("Top-up pool ineligible");
        const books=await Promise.all(legs.map(async leg=>{
          const source=await pm.market(leg.pm.slug);
          if (source.closed || source.cond!==leg.pm.cond || source.token!==leg.pm.token) throw new Error("Top-up source unavailable");
          return pm.usable(leg.pm.token);
        }));
        const sum=e.g ? books.reduce((n,b)=>n+b.mid,0) : 1;
        if (Date.now()>=validUntil || !(sum>0) || books.some((b,j)=>quality(b,c) || Math.abs(states[j].price-b.mid/sum)*100>c.band+1e-12))
          throw new Error("Top-up outside target band");
        finalCheck=ch.quoteCheck(pm,legs,books,markets);
        const why=e.g ? "top up liquidity, normalized target "+(books[i].mid/sum).toFixed(4) : "top up liquidity";
        return action("deposit",e.m,why,books[i].mid,states[i].price,states[i].price);
      }
      const memo=await check(pools,least);
      const ix=await ch.client.ix.depositLiquidity({signer:ch.signer,market,amount});
      submitting=true;
      await ch.send(memo,[ix],{cost:amount,keepCash:c.reserve,expectedDeposit:least+amount,followupPrice:()=>price,validUntil,finalCheck:()=>finalCheck(),prepareDepositMemo:async()=>{
        if (await ch.freeCash()-c.reserve<amount*tied.length) throw new Error("Top-up reserve unavailable");
        const snapshot=await ch.fundingSnapshot(keys,market);
        return check(snapshot.markets,snapshot.lp?.collateralDeposited.toNumber() ?? 0);
      }});
      return;
    } catch (error) {
      log("topup_skip",{m:legs[0].m,reason:message(error)});
      if (submitting) return;
    }
  }
}
