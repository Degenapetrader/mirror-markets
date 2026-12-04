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
      async function fundable(e:Entry,pool:MarketAccount) {
        const price=marketState(pool).price;
        return !await ch.depositBlocked(e.m,price) && depositPriceInBand(price);
      }
      for (const [i,e] of legs.entries()) {
        await ch.ready(e.m,true);
        const pool=await ch.loopMarket(keys[i]);
        if (!pool) throw new Error("Missing top-up pool");
        pools.push(pool);
        if (!await fundable(e,pool)) {totals.push(Infinity);continue;}
        totals.push((await ch.loopLp(keys[i]))?.collateralDeposited.toNumber() ?? 0);
      }
      function select(deposits:number[],freeCash:number) {
        const least=Math.min(...deposits);
        if (!Number.isFinite(least)) return null;
        const i=deposits.indexOf(least),tied=deposits.filter(n=>n===least).length;
        const rooms=legs.map(leg=>c.maxExposure-ch.account(leg.m).exposure);
        const eligible=deposits.map((n,j)=>c.targetLiquidity-n>=1000 && rooms[j]>=1000);
        const next=Math.min(c.targetLiquidity,...deposits.filter(n=>n>least));
        const room=Math.min(...rooms.filter((_,j)=>deposits[j]===least));
        const amount=Math.min(next-least,c.topupChunk,room,Math.floor((freeCash-c.reserve)/tied));
        return amount>=1000 ? {i,least,amount,tied,eligible} : null;
      }
      const choice=select(totals,cash);
      if (!choice) continue;
      const {i,least,amount}=choice,e=legs[i],market=keys[i];
      let validUntil:number|undefined, price:number, finalCheck:()=>undefined;
      async function check(markets:MarketAccount[]) {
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
      const memo=await check(pools);
      const ix=await ch.client.ix.depositLiquidity({signer:ch.signer,market,amount});
      submitting=true;
      await ch.send(memo,[ix],{cost:amount,keepCash:c.reserve+amount*(choice.tied-1),expectedDeposit:least+amount,followupPrice:()=>price,validUntil,finalCheck:()=>finalCheck(),prepareDepositMemo:async()=>{
        if (legs.some(leg=>registry.entries.find(entry=>entry.m===leg.m)?.status!=="tracking"))
          throw new Error("Top-up leg is no longer tracking");
        const {markets,positions}=await ch.liquiditySnapshot(keys);
        const deposits:number[]=await Promise.all(legs.map(async(leg,j)=>await fundable(leg,markets[j]) ?
          positions[j]?.collateralDeposited.toNumber() ?? 0 : Infinity));
        const final=select(deposits,await ch.freeCash());
        if (!final || final.i!==i || final.least!==least || final.amount<amount ||
            deposits.some((n,j)=>final.eligible[j]!==choice.eligible[j] || (n===least)!==(totals[j]===least)))
          throw new Error("Top-up eligibility or selection changed");
        return check(markets);
      }});
      return;
    } catch (error) {
      log("topup_skip",{m:legs[0].m,reason:message(error)});
      if (submitting) return;
    }
  }
}
