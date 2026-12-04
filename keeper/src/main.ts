import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { createServer } from "node:net";
import { setTimeout as sleep } from "node:timers/promises";
import { PublicKey } from "@solana/web3.js";
import type { MarketAccount, LpPositionAccount } from "@pm-amm/sdk";
import { marketState, i80f48ToNumber } from "../../shared/quote.ts";
import { Chain, log, message } from "./chain.ts";
import { config, root } from "./config.ts";
import { action, type Entry } from "./memo.ts";
import { refreshMirrors } from "./mirror.ts";
import { Polymarket, quality, resolution, type Price } from "./polymarket.ts";
import { Registry, atomicJson, readJson } from "./registry.ts";
import { topUp } from "./cash.ts";
import { sizeTrade } from "./sizing.ts";
import { loadWallet } from "./wallet.ts";
import { FastPath } from "./fast.ts";

const now = () => Math.floor(Date.now()/1000);
function residuals(m: MarketAccount, lp: LpPositionAccount, at: number) {
  const s = marketState(m,at);
  const share = Number(lp.shares.toString()) / Number(m.totalLpShares.toString());
  const pending = (cum: typeof lp.shares, cp: typeof lp.shares, excess: typeof lp.excessYes, release: number) =>
    Number((BigInt(lp.shares.toString()) * (BigInt(cum.toString()) - BigInt(cp.toString()))) >> 96n)
      + Number(excess.toString()) + Math.floor(Math.max(0,release)*share);
  return {
    yes: pending(m.cumYesPerShare,lp.yesPerShareCheckpoint,lp.excessYes,i80f48ToNumber(m.reserveYes)-s.x),
    no: pending(m.cumNoPerShare,lp.noPerShareCheckpoint,lp.excessNo,i80f48ToNumber(m.reserveNo)-s.y)
  };
}

export async function track(ch: Chain, pm: Polymarket, registry: Registry, fast?:FastPath) {
  const c = ch.c, client = ch.client, signer = ch.signer;
  async function pool(key: PublicKey) {
    await ch.ready(key.toBase58(),true);
    const a = await ch.loopMarket(key);
    if (!a) throw new Error("Missing pm-AMM market");
    return a;
  }
  async function source(e: Entry) {
    try {
      const p = await pm.market(e.pm.slug);
      if (p.token !== e.pm.token || p.cond !== e.pm.cond) throw new Error("Gamma identity differs from registry");
      fast?.source(e.m,!p.closed); return p;
    } catch (error) {fast?.source(e.m,false);throw error;}
  }
  async function maintain(e: Entry, m: MarketAccount, reference: number | null | Entry[], waiting=false) {
    const key = new PublicKey(e.m);
    function packet(k:"claim"|"redeem",why:string) {
      const entries=Array.isArray(reference) ? reference : [e],price=marketState(m).price;
      let books:Price[]|null=null,bookEntries=[e],ref=typeof reference==="number" ? reference : null;
      if (Array.isArray(reference)) {
        try {
          const own=pm.cached(e.pm.token);
          books=[own];ref=own.mid;
          if (e.g) {
            books=entries.map(leg=>leg===e ? own : pm.cached(leg.pm.token));
            bookEntries=entries;
            why+=", normalized target "+(ref/books.reduce((sum,b)=>sum+b.mid,0)).toFixed(4);
          }
        } catch { /* Only usable books contribute to the maintenance memo. */ }
      }
      return {memo:action(k,e.m,why,ref,price,k==="redeem" ? price : null),finalCheck:ch.quoteCheck(pm,[e],books,[m],bookEntries)};
    }
    const lp = await ch.loopLp(key);
    let claimSlot;
    if (lp && !lp.shares.isZero()) {
      const r = residuals(m,lp,now());
      const price=marketState(m).price;
      if (r.yes*price+r.no*(1-price) >= 1e6) {
        const {memo,finalCheck}=packet("claim","claim accrued LP outcomes");
        claimSlot = await ch.send(memo,[...ch.atas(key),await client.ix.claimLpResiduals({signer,market:key})],{finalCheck});
      }
    }
    if (m.resolved && !waiting && claimSlot!==undefined) m=await pool(key);
    if (!m.resolved) {
      const b=claimSlot===undefined ? await ch.loopBalances(key) : await ch.balances(key,claimSlot);
      const amount=Math.min(b.yes,b.no);
      if (amount<1e6) return;
      if (claimSlot!==undefined) m=await pool(key);
      if (!m.resolved) {
        const {memo,finalCheck}=packet("redeem","redeem matched YES and NO");
        await ch.send(memo,[...ch.atas(key),await client.ix.redeemPair({signer,market:key,amount})],{cost:-amount,finalCheck});
        return;
      }
    }
    if (waiting) return;
    const minSlot=Math.max(claimSlot ?? 0,ch.confirmationSlot(e.m),ch.poolContext(e.m).slot);
    const b=await ch.balances(key,minSlot || undefined);
    if (b.yes || b.no) {
      const {memo,finalCheck}=packet("claim","redeem settled outcomes");
      const slot=await ch.send(memo,[...ch.atas(key),await client.ix.claimWinnings({signer,market:key})],
        {cost:-(m.winningSide===1 ? b.yes : b.no),finalCheck});
      if (c.dry) return;
      const remaining=await ch.balances(key,Math.max(minSlot,slot ?? 0));
      if (remaining.yes || remaining.no) return;
    }
    if (!c.dry) await registry.status([e.m],"settled","settlement and claims confirmed");
  }
  async function fresh(e: Entry, quoted: Price) {
    const latest = await pm.usable(e.pm.token);
    if (Math.abs(latest.mid-quoted.mid) > .0025+Number.EPSILON) throw new Error("Reference moved before submission");
    return latest;
  }
  async function revalidate(entries:Entry[],quoted:Price[]) {
    const current=await Promise.all(entries.map(e=>pm.usable(e.pm.token)));
    if (current.some((p,i)=>p.bid!==quoted[i].bid || p.ask!==quoted[i].ask || p.mid!==quoted[i].mid ||
      p.time!==quoted[i].time || quality(quoted[i],c) || quality(p,c))) throw new Error("Contributing book changed before submission");
  }
  async function sized(e:Entry,m:MarketAccount,ref:number,aligning:boolean,correction=false,total?:number,preparing=false) {
    const key = new PublicKey(e.m), budget = ch.account(e.m);
    const balances=preparing ? await ch.balances(key,Math.max(ch.walletSlot(),ch.poolContext(e.m).slot)) : await ch.loopBalances(key);
    const inv = {...balances, exposure:budget.exposure};
    if (fast) inv.usdc=Math.max(0,inv.usdc-ch.reservedCash());
    if (!ch.canSpend) inv.usdc=0;
    const deposited = aligning ? (await ch.loopLp(key))?.collateralDeposited.toNumber() : 0;
    const reserve = deposited === c.openSeed+c.seed ? 0 : c.seed;
    const room = Math.min(c.alignMax-budget.alignedSpend, c.maxExposure-inv.exposure-reserve);
    if (correction && !aligning && total!==undefined) {
      const balanced=marketState(m).price+1-total;
      ref=total>1 ? Math.max(ref,balanced) : Math.min(ref,balanced);
    }
    const limits=correction ? {...c,band:0,freeGap:0,paidGap:Infinity} : c;
    return sizeTrade(m,ref,inv,limits,now(),aligning ? Math.max(0,room) : undefined);
  }
  async function trade(e: Entry, m: MarketAccount, price: Price, aligning: boolean, sum?: number,
      groupRef?:()=>Promise<{price:Price;rawRef:number;rawSum:number;oldest:number;recheck:()=>Promise<void>;finalCheck:()=>undefined;sum:number;market:MarketAccount}>,correction=false) {
    const key=new PublicKey(e.m);
    const preview=await sized(e,m,price.mid,aligning,correction,sum);
    if (!preview.trade) { log("skip",{m:e.m,reason:preview.reason,ref:price.mid,pool:marketState(m).price}); return false; }
    let beforeSubmit:()=>Promise<void>;
    let finalCheck:()=>undefined;
    const prepareSwap=async()=>{
      const group=await groupRef?.();
      const latest=group?.price ?? await pm.usable(e.pm.token);
      const current=group?.market ?? await ch.market(key);
      if (!current) throw new Error("Market missing before swap");
      const {trade:t,reason}=await sized(e,current,latest.mid,aligning,correction,group?.sum,true);
      if (!t) throw new Error(reason);
      const rejection=quality(latest,c);
      if (rejection) throw new Error(rejection);
      let why=aligning ? "align group leg to Polymarket at open" : reason;
      if (group) {
        const before=group.sum;
        why+=", group sum "+before.toFixed(4)+" -> "+(before-t.pool+t.quote.priceAfter).toFixed(4);
      }
      if (group) why+=", raw ref sum "+group.rawSum.toFixed(4)+", normalized sum 1.0000, normalized target "+latest.mid.toFixed(4);
      const ix=await client.ix.swap({signer,market:key,creatorAuthority:signer,direction:t.direction,
        amountIn:t.amountIn,minOutput:t.minOutput});
      finalCheck=group?.finalCheck ?? ch.quoteCheck(pm,[e],[latest],[current]);
      beforeSubmit=group?.recheck ?? (()=>revalidate([e],[latest]));
      await beforeSubmit();
      log("swap_quote",{m:e.m,direction:t.direction,amountIn:t.amountIn,minOutput:t.minOutput});
      return {memo:action("trade",e.m,why,group?.rawRef ?? latest.mid,t.pool,t.quote.priceAfter),ixs:[...ch.atas(key,true),ix],
        cost:t.free ? 0 : t.amountIn,align:aligning && !t.free ? t.amountIn : 0,
        validUntil:Math.min(current.endTs.toNumber()*1000,(group?.oldest ?? latest.observedAt)+c.staleSecs*1000)};
    };
    await ch.send(action("trade",e.m,preview.reason,price.mid,preview.trade.pool,preview.trade.quote.priceAfter),[],{prepareSwap,
      beforeSubmit:()=>beforeSubmit(),finalCheck:()=>finalCheck()});
    return true;
  }
  async function manual(entries: Entry[], why: string) {
    log("manual",{markets:entries.map(e=>e.m),why});
    await registry.status(entries.map(e=>e.m),"manual",why);
  }
  async function binary(e: Entry) {
    const key = new PublicKey(e.m), m = await pool(key), s = marketState(m);
    if (!m.group.equals(PublicKey.default)) throw new Error("Expected standalone market");
    if (m.resolved) { await maintain(e,m,s.price); return; }
    let live:Entry[]|null=null;
    let p;
    try { if (!s.expired) p = await source(e); } catch (error) {
      log("skip",{m:e.m,reason:message(error)}); await maintain(e,m,null); return;
    }
    if (!p || p.closed) {
      fast?.source(e.m,false);
      const side = await pm.finalResult(e.pm,p);
      if (side==="manual") { await manual([e],"final without exact result"); return; }
      if (s.expired && side) {
        const ref = side === "yes" ? 1 : 0;
        await ch.send(action("settle",e.m,"final Polymarket result",ref,s.price,ref),
          [await client.ix.resolveMarket({signer,market:key,side})]);
        if (!c.dry) await maintain(e,await pool(key),ref);
      } else {
        log("skip",{m:e.m,reason:"waiting for expiry and final result"});
        await maintain(e,m,null,true);
      }
      return;
    }
    await guard(e.m,async()=>{
      const price = await pm.usable(p.token); live=[e];
      await trade(e,m,price,false);
    });
    await maintain(e,c.dry ? m : await pool(key),live);
  }
  async function guard(m: string, f:()=>Promise<void>) {
    if (ch.stopping) return;
    try { await f(); } catch (error) { log("skip",{m,reason:message(error)}); }
  }
  async function group(g: string, entries: Entry[]) {
    const stillOpening=entries.some(e=>e.status==="opening");
    const key = new PublicKey(g);
    await ch.ready(g);
    const group = await ch.group(key,ch.confirmationSlot(g,...entries.map(e=>e.m)));
    if (!group || entries.length !== group.legCount) throw new Error("Group creation incomplete");
    const slots=group.legs.slice(0,group.legCount);
    if (stillOpening && group.endTs.toNumber()>now()) return;
    if (slots.some(k=>k.equals(PublicKey.default))) {
      if (!stillOpening && group.endTs.toNumber()<=now() && entries.some(e=>e.status==="manual"))
        await manual(entries,"expired group cannot resolve with a never-created slot");
      return;
    }
    const legs = group.legs.slice(0,group.legCount).map(k => {
      const e = entries.find(r=>r.m===k.toBase58());
      if (!e) throw new Error("Unmapped group slot");
      return e;
    });
    async function cascade(winner: number) {
      for (const [index,e] of legs.entries()) if (e.status !== "settled") await guard(e.m,async () => {
        const market = new PublicKey(e.m), m = await pool(market), ref = Number(winner === index);
        if (!m.resolved) {
          await ch.send(action("settle",e.m,"apply final group winner",ref,marketState(m).price,ref),
            [await client.ix.resolveGroupLeg({group:key,market,legIndex:index})]);
          if (c.dry) return;
        }
        await maintain(e,await pool(market),ref);
      });
    }
    if (group.resolved) {
      await cascade(group.winningLeg); return;
    }
    if (group.endTs.toNumber() <= now()) {
      const results: ReturnType<typeof resolution>[] = Array(legs.length).fill(null);
      for (const [i,e] of legs.entries()) await guard(e.m,async()=>{
        results[i]=await pm.finalResult(e.pm);
      });
      const winners = results.filter(s=>s==="yes").length;
      if (results.some(s=>!s)) {
        log("skip",{g,reason:"waiting for every group result"});
        for (const e of legs) await guard(e.m,async()=>maintain(e,await pool(new PublicKey(e.m)),null,true));
        return;
      }
      if (results.includes("manual")) return manual(legs,"final group outcome without exact result");
      if (winners !== 1) return manual(legs,"group requires exactly one YES winner");
      const winner = results.indexOf("yes"), e = legs[winner], m = await pool(new PublicKey(e.m));
      const latest=await ch.group(key,ch.confirmationSlot(g,...legs.map(leg=>leg.m)));
      if (!latest) throw new Error("Missing group header after winner reconciliation");
      if (latest.resolved) { await cascade(latest.winningLeg); return; }
      await ch.send(action("settle",e.m,"record final group winner",1,marketState(m).price,1),
        [await client.ix.resolveGroup({authority:signer,group:key,winningLeg:winner})]);
      if (!c.dry) await cascade(winner);
      return;
    }
    const aligning = legs.some(e=>e.status==="aligning");
    if (aligning) {
      let funded=0, needsFunding=false;
      for (const e of legs) await guard(e.m,async()=>{
        await ch.ready(e.m,true);
        const deposited=(await ch.loopLp(new PublicKey(e.m)))?.collateralDeposited.toNumber();
        if (deposited===c.seed+c.openSeed) funded++;
        else if (deposited===c.openSeed && ch.account(e.m).deposit_infeasible &&
          await ch.depositBlocked(e.m,marketState(await pool(new PublicKey(e.m))).price)) funded++;
        else needsFunding=true;
      });
      if (funded===legs.length && !c.dry)
        await registry.status(legs.map(e=>e.m),"tracking","group funding complete");
      if (!needsFunding) return;
    }
    const markets: (MarketAccount | undefined)[] = Array(legs.length).fill(undefined);
    for (const [i,e] of legs.entries()) await guard(e.m,async()=>{ markets[i] = await pool(new PublicKey(e.m)); });
    const sum = () => markets.every(m=>m!==undefined) ? markets.reduce((s,m)=>s+marketState(m!).price,0) : undefined;
    const aligned = (a: MarketAccount, p: Price) => Math.abs(marketState(a).price-p.mid)*100 <= c.band+0.5;
    async function references(previous?:Price[]) {
      const raw=await Promise.all(legs.map((e,i)=>previous ? fresh(e,previous[i]) : pm.usable(e.pm.token)));
      const rawSum=raw.reduce((acc,p)=>acc+p.mid,0);
      if (!(rawSum>0) || raw.some(p=>quality(p,c))) throw new Error("Group reference unavailable");
      return {raw,rawSum,targets:raw.map(p=>({...p,mid:p.mid/rawSum}))};
    }
    type Refs=Awaited<ReturnType<typeof references>>;
    const forLeg=(i:number,verify?: (latest:Refs)=>Promise<void>)=>async()=>{
      const latest=await references();
      const snapshot=await ch.fundingSnapshot(slots);
      markets.splice(0,markets.length,...snapshot.markets);
      const total=snapshot.markets.reduce((s,m)=>s+marketState(m).price,0);
      const finalCheck=ch.quoteCheck(pm,legs,latest.raw,snapshot.markets);
      await verify?.(latest);
      return {price:latest.targets[i],rawRef:latest.raw[i].mid,rawSum:latest.rawSum,oldest:Math.min(...latest.raw.map(p=>p.observedAt)),
        recheck:()=>revalidate(legs,latest.raw),finalCheck,sum:total,market:snapshot.markets[i]};
    };
    let initial:Refs|undefined;
    await guard(g,async()=>{initial=await references();});
    for (const [i,e] of legs.entries()) {
      let m = markets[i], live:Entry[]|null=null;
      if (!m) continue;
      const key = new PublicKey(e.m);
      await guard(e.m,async()=>{
        const p = await source(e);
        if (p.closed || m!.resolved) throw new Error("Group leg closed or reference unavailable");
        live=legs;
        if (!initial) throw new Error("Group leg closed or reference unavailable");
        if (initial.raw.some(p=>Date.now()-p.observedAt>c.staleSecs*500)) initial=await references();
        let refs=initial;
        while (!ch.stopping && (!aligning || !aligned(m!,refs.targets[i]))) {
          if (!await trade(e,m!,refs.targets[i],aligning,sum(),forLeg(i)) || c.dry) break;
          markets[i] = m = await pool(key);
          if (!aligning) break;
          initial=refs=await references();
        }
      });
      await guard(e.m,async()=>maintain(e,await pool(key),live));
    }
    const total=sum();
    if (ch.stopping || (!aligning && (total===undefined || Math.abs(total-1)*100<=c.band+0.5))) return;
    const refs=await references();
    for (const [i,e] of legs.entries()) {
      markets[i]=undefined;
      await guard(e.m,async()=>{
        if ((await source(e)).closed) throw new Error("Group leg closed");
        markets[i]=await pool(new PublicKey(e.m));
      });
    }
    const individual=(prices:Price[])=>legs.every((_,i)=>markets[i] && !quality(prices[i],c) &&
      aligned(markets[i]!,prices[i]) && !markets[i]!.resolved && !marketState(markets[i]!).expired);
    function fundingGate(prices: Price[]) {
      const total=sum();
      return total!==undefined && individual(prices) && Math.abs(total-1)*100<=c.band+0.5;
    }
    async function bestCorrection(prices:Price[],preparing=false) {
      const total=sum();
      if (total===undefined || Math.abs(total-1)*100<=c.band+0.5 || (aligning && !individual(prices))) return -1;
      let best=-1, improvement=0;
      for (const [i,e] of legs.entries()) await guard(e.m,async()=>{
        const t=(await sized(e,markets[i]!,prices[i].mid,aligning,true,total,preparing)).trade;
        if (!t) return;
        const gain=Math.abs(total-1)-Math.abs(total-1+t.quote.priceAfter-t.pool);
        if (gain>improvement) {best=i; improvement=gain;}
      });
      return best;
    }
    if (!aligning || !fundingGate(refs.targets)) {
      const best=await bestCorrection(refs.targets);
      if (best>=0) await trade(legs[best],markets[best]!,refs.targets[best],aligning,sum(),forLeg(best,async latest=>{
        if (await bestCorrection(latest.targets,true)!==best) throw new Error("Group correction changed before submission");
      }),true);
      if (aligning) log("aligning",{g,reason:"individual or aggregate gap outside funding band"});
      return;
    }
    let funded = 0;
    for (const [i,e] of legs.entries()) await guard(e.m,async()=>{
      const market = new PublicKey(e.m), lp = await ch.loopLp(market);
      if (!lp) throw new Error("Missing opening seed");
      const deposited = lp.collateralDeposited.toNumber();
      if (deposited !== c.openSeed+c.seed) {
        if (deposited !== c.openSeed) throw new Error("Unexpected group LP deposit total");
        let p = marketState(markets[i]!).price,finalCheck:()=>undefined;
        if (await ch.depositBlocked(e.m,p)) {funded++;return;}
        await ch.send(action("deposit",e.m,"fund aligned group leg",refs.raw[i].mid,p,p),
          [await client.ix.depositLiquidity({signer,market,amount:c.seed})],{cost:c.seed,expectedDeposit:deposited+c.seed,followupPrice:()=>p,finalCheck:()=>finalCheck(),prepareDepositMemo:async()=>{
            const snapshot=await ch.fundingSnapshot(legs.map(e=>new PublicKey(e.m)),market);
            markets.splice(0,markets.length,...snapshot.markets);
            const latest=await references(refs.raw);
            if (!fundingGate(latest.targets) || snapshot.lp?.collateralDeposited.toNumber()!==deposited)
              throw new Error("Group moved outside funding gate");
            p=marketState(snapshot.markets[i]).price;
            finalCheck=ch.quoteCheck(pm,legs,latest.raw,snapshot.markets);
            const why="fund aligned group leg, raw ref sum "+latest.rawSum.toFixed(4)+", normalized sum 1.0000, normalized target "+latest.targets[i].mid.toFixed(4);
            return action("deposit",e.m,why,latest.raw[i].mid,p,p);
          }});
      }
      funded++;
    });
    if (!c.dry && funded===legs.length) await registry.status(legs.map(e=>e.m),"tracking","group funding complete");
  }
  const live = registry.entries.filter(e=>e.status==="tracking" || e.status==="aligning");
  for (const e of live.filter(e=>!e.g)) await guard(e.m,()=>binary(e));
  const expiredOpenings=registry.entries.filter(e=>e.status==="opening" && e.opening && e.opening.end<=now());
  for (const g of new Set([...live,...expiredOpenings].map(e=>e.g).filter((g):g is string => !!g)))
    await guard(g,()=>group(g,registry.entries.filter(e=>e.g===g)));
}

async function run() {
  const c = config(), ch = new Chain(c,await loadWallet(c.keypair)), pm = new Polymarket(c);
  const registry = new Registry(c.registry,c.dry,async memo=>{await ch.ready(memo.m); await ch.send(memo,[]);});
  const fast=c.fast && c.wsAllowed ? new FastPath(ch,pm,registry) : undefined;
  if (c.fast && !c.wsAllowed) log("fast_disabled",{host:new URL(c.ws).host,reason:"WS host differs from RPC and public devnet"});
  const signal = new AbortController();
  const signer = ch.signer;
  // A local IPC name is exclusive and released by the OS when the owner exits.
  const writer = createServer(socket=>socket.destroy());
  let deadline:NodeJS.Timeout;
  const stop = () => {
    if (ch.stopping) return;
    deadline=setTimeout(()=>process.exit(1),30_000);
    ch.stopping = true; signal.abort(); fast?.close(); pm.close();
  };
  process.once("SIGINT",stop); process.once("SIGTERM",stop);
  try {
    if (!c.dry) {
      const name = "pricekeeper-" + signer.toBase58();
      const address = process.platform === "win32" ? "\\\\.\\pipe\\"+name :
        process.platform === "linux" ? "\0"+name : join(root,"keeper","."+name+".sock");
      await new Promise<void>((ok,fail)=>{ writer.once("error",fail); writer.listen(address,ok); });
    }
    await ch.load(!!fast); await registry.load();
    if (!c.dry) {
      const path = join(root,"shared","config.json");
      let publicConfig: Record<string,unknown> = {};
      try { publicConfig = await readJson(path); } catch(e) { if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e; }
      if (publicConfig.keeperWallet && publicConfig.keeperWallet !== signer.toBase58()) throw new Error("Published keeper wallet mismatch");
      if (!publicConfig.keeperWallet) await atomicJson(path,{...publicConfig,keeperWallet:signer.toBase58()});
    }
    log("started",{wallet:signer.toBase58(),dryRun:c.dry});
    if (ch.stopping) return;
    fast?.start();
    const rpcCounts:number[]=[];
    while (!ch.stopping) {
      const start = Date.now(),calls=ch.rpcCalls;
      let lowSol=false;
      try { lowSol=!await ch.refreshSol(true); } catch (error) { log("sol_balance_error",{reason:message(error)}); }
      try { await ch.claimFaucet(lowSol); } catch (error) { log("faucet_error",{reason:message(error)}); }
      for (const e of registry.entries) if (e.statusMemo) {
        try { await registry.flush(e.m); } catch (error) { log("status_pending",{m:e.m,reason:message(error)}); }
      }
      const syncBooks = () => {
        const opening=new Set(registry.entries.filter(e=>e.status==="opening").map(e=>e.pm.token));
        const live=registry.entries.filter(e=>e.status==="tracking" || e.status==="aligning");
        const retired=registry.entries.filter(e=>(e.status==="manual" || e.status==="settled") && !opening.has(e.pm.token));
        pm.subscribe(live.map(e=>e.pm.token),retired.map(e=>e.pm.token));
      };
      syncBooks();
      try { await refreshMirrors(ch,pm,registry); } catch (e) { log("mirror_skip",{reason:message(e)}); }
      syncBooks();
      await ch.batchTracked(registry.entries);
      await track(ch,pm,registry,fast);
      if (!ch.stopping) try { await topUp(ch,pm,registry); } catch (error) { log("topup_skip",{reason:message(error)}); }
      if (!ch.stopping) await sleep(Math.max(0,c.loopSecs*1000-(Date.now()-start)),undefined,{signal:signal.signal})
        .catch(e=>{ if (!signal.signal.aborted) throw e; });
      rpcCounts.push(ch.rpcCalls-calls);
      if (rpcCounts.length===10) log("rpc_calls",{perLoop:rpcCounts.splice(0)});
    }
  } finally { stop(); await ch.drain(); clearTimeout(deadline!); if (writer.listening) writer.close(); process.off("SIGINT",stop); process.off("SIGTERM",stop); }
}
export function fatal(event: string, error: unknown) {
  log(event,{reason:message(error)});
  process.exit(1);
}
if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  process.on("unhandledRejection",e=>fatal("unhandledRejection",e));
  process.on("uncaughtException",e=>fatal("uncaughtException",e));
  run().catch(e=>fatal("fatal",e));
}
