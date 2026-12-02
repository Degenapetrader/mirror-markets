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
import { sizeTrade } from "./sizing.ts";
import { loadWallet } from "./wallet.ts";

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

export async function track(ch: Chain, pm: Polymarket, registry: Registry) {
  const c = ch.c, client = ch.client, signer = ch.signer;
  async function pool(key: PublicKey) {
    await ch.ready(key.toBase58());
    const a = await ch.market(key);
    if (!a) throw new Error("Missing pm-AMM market");
    return a;
  }
  async function source(e: Entry) {
    const p = await pm.market(e.pm.slug);
    if (p.token !== e.pm.token || p.cond !== e.pm.cond) throw new Error("Gamma identity differs from registry");
    return p;
  }
  async function maintain(e: Entry, m: MarketAccount, ref: number | null) {
    const key = new PublicKey(e.m), state = marketState(m), pool = state.price;
    const lp = await client.fetchLpPosition(key,signer);
    let claimSlot;
    if (lp && !lp.shares.isZero()) {
      const r = residuals(m,lp,now());
      if (r.yes*pool+r.no*(1-pool) >= 1e6)
        claimSlot = await ch.send(action("claim",e.m,"claim accrued LP outcomes",ref,pool,null),
          [...ch.atas(key),await client.ix.claimLpResiduals({signer,market:key})]);
    }
    const b = await ch.balances(key,claimSlot);
    if (m.resolved) {
      if (b.yes || b.no) await ch.send(action("claim",e.m,"redeem settled outcomes",ref,pool,null),
        [...ch.atas(key),await client.ix.claimWinnings({signer,market:key})],{cost:-(m.winningSide===1 ? b.yes : b.no)});
      if (!c.dry) await registry.status([e.m],"settled");
    } else if (Math.min(b.yes,b.no) >= 1e6) {
      const amount = Math.min(b.yes,b.no);
      await ch.send(action("redeem",e.m,"redeem matched YES and NO",ref,pool,pool),
        [...ch.atas(key),await client.ix.redeemPair({signer,market:key,amount})],{cost:-amount});
    }
  }
  async function fresh(e: Entry, quoted: Price) {
    const latest = await pm.usable(e.pm.token);
    if (Math.abs(latest.mid-quoted.mid) > .0025+Number.EPSILON) throw new Error("Reference moved before submission");
    return latest;
  }
  async function trade(e: Entry, m: MarketAccount, price: Price, aligning: boolean, sum?: number) {
    const key = new PublicKey(e.m), budget = ch.account(e.m);
    const inv = {...await ch.balances(key), exposure:budget.exposure};
    const deposited = aligning ? (await client.fetchLpPosition(key,signer))?.collateralDeposited.toNumber() : 0;
    const reserve = deposited === c.openSeed+c.seed ? 0 : c.seed;
    const room = Math.min(c.alignMax-budget.alignedSpend, c.maxExposure-inv.exposure-reserve);
    const {trade:t,reason} = sizeTrade(m,price.mid,inv,c,now(),aligning ? Math.max(0,room) : undefined);
    if (!t) { log("skip",{m:e.m,reason,ref:price.mid,pool:marketState(m).price}); return false; }
    let why = aligning ? "align group leg to Polymarket at open" : reason;
    if (sum !== undefined) why += ", group sum " + sum.toFixed(4) + " -> " + (sum-t.pool+t.quote.priceAfter).toFixed(4);
    else if (e.g) why += ", group sum unavailable";
    const ix = await client.ix.swap({signer,market:key,creatorAuthority:signer,direction:t.direction,
      amountIn:t.amountIn,minOutput:t.minOutput});
    const rejection = quality(price,c);
    if (rejection || now() >= m.endTs.toNumber()) throw new Error(rejection ?? "Market expired");
    log("swap_quote",{m:e.m,direction:t.direction,amountIn:t.amountIn,minOutput:t.minOutput});
    await ch.send(action("trade",e.m,why,price.mid,t.pool,t.quote.priceAfter),
      [...ch.atas(key,true),ix],{cost:t.free ? 0 : t.amountIn,align:aligning ? t.amountIn : 0,
        validUntil:Math.min(m.endTs.toNumber()*1000,price.time+c.staleSecs*1000),
        beforeSubmit:async()=>{await fresh(e,price);} });
    return true;
  }
  async function manual(entries: Entry[], why: string) {
    log("manual",{markets:entries.map(e=>e.m),why});
    await registry.status(entries.map(e=>e.m),"manual");
  }
  async function binary(e: Entry) {
    const key = new PublicKey(e.m), m = await pool(key), s = marketState(m);
    if (!m.group.equals(PublicKey.default)) throw new Error("Expected standalone market");
    if (m.resolved) { await maintain(e,m,s.price); return; }
    let ref: number | null = null;
    let p;
    try { p = await source(e); } catch (error) {
      log("skip",{m:e.m,reason:message(error)}); await maintain(e,m,ref); return;
    }
    if (p.closed || s.expired) {
      const side = resolution(p);
      if (side==="manual") { await manual([e],"final without exact result"); return; }
      if (s.expired && side) {
        const ref = side === "yes" ? 1 : 0;
        await ch.send(action("settle",e.m,"final Polymarket result",ref,s.price,ref),
          [await client.ix.resolveMarket({signer,market:key,side})]);
        if (!c.dry) await maintain(e,await pool(key),ref);
      } else log("skip",{m:e.m,reason:"waiting for expiry and final result"});
      return;
    }
    await guard(e.m,async()=>{
      const price = await pm.usable(p.token); ref=price.mid;
      await trade(e,m,price,false);
    });
    await maintain(e,c.dry ? m : await pool(key),ref);
  }
  async function guard(m: string, f:()=>Promise<void>) {
    if (ch.stopping) return;
    try { await f(); } catch (error) { log("skip",{m,reason:message(error)}); }
  }
  async function group(g: string, entries: Entry[]) {
    if (entries.some(e=>e.status==="opening")) return;
    const key = new PublicKey(g);
    await ch.ready(g);
    const group = await ch.group(key);
    if (!group || entries.length !== group.legCount) throw new Error("Group creation incomplete");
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
    if (group.resolved) { await cascade(group.winningLeg); return; }
    if (group.endTs.toNumber() <= now()) {
      const results: ReturnType<typeof resolution>[] = Array(legs.length).fill(null);
      for (const [i,e] of legs.entries()) await guard(e.m,async()=>{
        try { results[i]=resolution(await source(e)); }
        catch (error) { await maintain(e,await pool(new PublicKey(e.m)),null); throw error; }
      });
      const winners = results.filter(s=>s==="yes").length;
      if (results.some(s=>!s)) { log("skip",{g,reason:"waiting for every group result"}); return; }
      if (results.includes("manual")) return manual(legs,"final group outcome without exact result");
      if (winners !== 1) return manual(legs,"group requires exactly one YES winner");
      const winner = results.indexOf("yes"), e = legs[winner], m = await pool(new PublicKey(e.m));
      await ch.send(action("settle",e.m,"record final group winner",1,marketState(m).price,1),
        [await client.ix.resolveGroup({authority:signer,group:key,winningLeg:winner})]);
      if (!c.dry) await cascade(winner);
      return;
    }
    const markets: (MarketAccount | undefined)[] = Array(legs.length).fill(undefined);
    for (const [i,e] of legs.entries()) await guard(e.m,async()=>{ markets[i] = await pool(new PublicKey(e.m)); });
    const sum = () => markets.every(m=>m!==undefined) ? markets.reduce((s,m)=>s+marketState(m!).price,0) : undefined;
    const aligning = legs.some(e=>e.status==="aligning");
    const aligned = (a: MarketAccount, p: Price) => Math.abs(marketState(a).price-p.mid)*100 <= c.band+0.5;
    for (const [i,e] of legs.entries()) {
      let m = markets[i], ref: number | null = null;
      if (!m) continue;
      const key = new PublicKey(e.m);
      await guard(e.m,async()=>{
        const p = await source(e);
        if (p.closed || m!.resolved) throw new Error("Group leg closed");
        let price = await pm.usable(p.token); ref=price.mid;
        while (!ch.stopping && (!aligning || !aligned(m!,price))) {
          if (!await trade(e,m!,price,aligning,sum()) || c.dry) break;
          markets[i] = m = await pool(key);
          if (!aligning) break;
          price = await pm.usable(p.token); ref=price.mid;
        }
      });
      await guard(e.m,async()=>maintain(e,await pool(key),ref));
    }
    if (!aligning || ch.stopping) return;
    const quotes: Price[] = [];
    for (const [i,e] of legs.entries()) await guard(e.m,async()=>{
      const p = await source(e);
      if (p.closed) throw new Error("Group leg closed");
      markets[i] = await pool(new PublicKey(e.m));
      quotes[i] = await pm.usable(p.token);
    });
    function fundingGate(prices: Price[]) {
      const total = sum();
      return total !== undefined && legs.every((_,i)=>prices[i] && !quality(prices[i],c) && aligned(markets[i]!,prices[i]) &&
          !markets[i]!.resolved && !marketState(markets[i]!).expired) &&
        Math.abs(total-prices.reduce((s,p)=>s+p.mid,0))*100 <= c.band+0.5;
    }
    if (!fundingGate(quotes)) { log("aligning",{g,reason:"individual or aggregate gap outside funding band"}); return; }
    let funded = 0;
    for (const [i,e] of legs.entries()) await guard(e.m,async()=>{
      const market = new PublicKey(e.m), lp = await client.fetchLpPosition(market,signer);
      if (!lp) throw new Error("Missing opening seed");
      const deposited = lp.collateralDeposited.toNumber();
      if (deposited !== c.openSeed+c.seed) {
        if (deposited !== c.openSeed) throw new Error("Unexpected group LP deposit total");
        const p = marketState(markets[i]!).price;
        await ch.send(action("deposit",e.m,"fund aligned group leg",quotes[i].mid,p,p),
          [await client.ix.depositLiquidity({signer,market,amount:c.seed})],{cost:c.seed,beforeSubmit:async()=>{
            const latest = await Promise.all(legs.map((leg,j)=>fresh(leg,quotes[j])));
            if (!fundingGate(latest)) throw new Error("Group moved outside funding band");
          }});
      }
      funded++;
    });
    if (!c.dry && funded===legs.length) await registry.status(legs.map(e=>e.m),"tracking");
  }
  const live = registry.entries.filter(e=>e.status==="tracking" || e.status==="aligning");
  for (const e of live.filter(e=>!e.g)) await guard(e.m,()=>binary(e));
  for (const g of new Set(live.map(e=>e.g).filter((g):g is string => !!g)))
    await guard(g,()=>group(g,registry.entries.filter(e=>e.g===g)));
}

async function run() {
  const c = config(), ch = new Chain(c,await loadWallet(c.keypair)), pm = new Polymarket(c);
  const registry = new Registry(c.registry,c.dry), signal = new AbortController();
  const signer = ch.signer;
  // A local IPC name is exclusive and released by the OS when the owner exits.
  const writer = createServer(socket=>socket.destroy());
  const stop = () => { ch.stopping = true; signal.abort(); pm.close(); };
  process.once("SIGINT",stop); process.once("SIGTERM",stop);
  try {
    if (!c.dry) {
      const name = "pricekeeper-" + signer.toBase58();
      const address = process.platform === "win32" ? "\\\\.\\pipe\\"+name :
        process.platform === "linux" ? "\0"+name : join(root,"keeper","."+name+".sock");
      await new Promise<void>((ok,fail)=>{ writer.once("error",fail); writer.listen(address,ok); });
    }
    await ch.load(); await registry.load();
    if (!c.dry) {
      const path = join(root,"shared","config.json");
      let publicConfig: Record<string,unknown> = {};
      try { publicConfig = await readJson(path); } catch(e) { if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e; }
      if (publicConfig.keeperWallet && publicConfig.keeperWallet !== signer.toBase58()) throw new Error("Published keeper wallet mismatch");
      if (!publicConfig.keeperWallet) await atomicJson(path,{...publicConfig,keeperWallet:signer.toBase58()});
    }
    log("started",{wallet:signer.toBase58(),dryRun:c.dry});
    while (!ch.stopping) {
      const start = Date.now();
      const live = () => registry.entries.filter(e=>e.status==="tracking" || e.status==="aligning");
      pm.subscribe(live().map(e=>e.pm.token));
      try { await refreshMirrors(ch,pm,registry); } catch (e) { log("mirror_skip",{reason:message(e)}); }
      pm.subscribe(live().map(e=>e.pm.token));
      await track(ch,pm,registry);
      if (!ch.stopping) await sleep(Math.max(0,c.loopSecs*1000-(Date.now()-start)),undefined,{signal:signal.signal})
        .catch(e=>{ if (!signal.signal.aborted) throw e; });
    }
  } finally { stop(); if (writer.listening) writer.close(); process.off("SIGINT",stop); process.off("SIGTERM",stop); }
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
