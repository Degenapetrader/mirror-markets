import { capitalPhi, inversePhi, marketState } from "../../shared/quote.ts";
import { createHash } from "node:crypto";
import { PACKET_DATA_SIZE, PublicKey } from "@solana/web3.js";
import { buildTransaction, Chain, decodeName, log, message } from "./chain.ts";
import { action, shortName, type Mapping, type Entry } from "./memo.ts";
import { Polymarket, dailySlugs, type PMMarket } from "./polymarket.ts";
import { Registry, readJson } from "./registry.ts";

interface Mirrors { binary: {slug:string}[]; group:{eventSlug:string;maxLegs:number}[]; daily:{asset:string}[] }
function id(...parts: string[]) {
  return createHash("sha256").update(JSON.stringify(parts)).digest().readBigUInt64LE();
}
function eligible(p: PMMarket) {
  if (p.closed || p.end <= Math.floor(Date.now()/1000)+300) throw new Error("Market closed or too near expiry");
}
export async function refreshMirrors(ch: Chain, pm: Polymarket, registry: Registry) {
  const client = ch.client, authority = ch.signer;
  async function plan(p: PMMarket, group?: NonNullable<Entry["opening"]>["group"]): Promise<Entry> {
    const g = group ? client.groupPda(id(authority.toBase58(),"group",group.slug)).toBase58() : null;
    const marketId = id(authority.toBase58(),g ?? "",p.cond), m = client.marketPda(marketId).toBase58();
    await ch.ready(m);
    const existing=await ch.market(new PublicKey(m));
    if (existing && (existing.endTs.toNumber()!==p.end || (!existing.group.equals(PublicKey.default) && existing.group.toBase58()!==g)))
      throw new Error("Existing market mapping mismatch");
    const mapping: Mapping = {v:1,k:"mirror",m,pm:{slug:p.slug,token:p.token,cond:p.cond},g,
      label:existing ? decodeName(existing.name) : shortName(p.label)};
    let ref: number;
    // Group opening memos use a raw reference. A recovered standalone seed obtains its own fresh book.
    if (existing) ref=group ? (await pm.usable(p.token)).mid : (existing.initialPriceBps || 5000)/10000;
    else {
      if (ch.c.seed+(group ? ch.c.openSeed : 0)>ch.c.maxExposure) throw new Error("Opening deposits exceed exposure cap");
      eligible(p);
      ref=(await pm.usable(p.token)).mid;
      await fitOpening(mapping,marketId,p.end,ref,group?.count);
    }
    return {...mapping,status:"opening",opening:{end:p.end,ref,group}};
  }
  async function fitOpening(mapping:Mapping,marketId:bigint,end:number,ref:number,legCount?:number) {
    const bps=legCount ? Math.floor(10000/legCount) : Math.max(100,Math.min(9900,Math.round(ref*10000)));
    const price=bps/10000, label=mapping.label;
    const seed=legCount ? undefined : await client.ix.depositLiquidity({signer:authority,market:new PublicKey(mapping.m),amount:ch.c.seed});
    for (const deposit of seed ? [seed,undefined] : [undefined]) {
      mapping.label=label;
      const memo=action("create",mapping.m,deposit ? "open and seed mirror" : "open mirror",ref,price,price);
      while (mapping.label) {
        let excess=Buffer.byteLength(JSON.stringify(mapping))-566;
        if (excess<=0) {
          const init=await client.ix.initializeMarket({authority,marketId,endTs:end,name:mapping.label,initialPriceBps:bps});
          const ixs=deposit ? [init,deposit] : [init];
          const tx=buildTransaction(authority,ixs,[mapping,memo]);
          tx.recentBlockhash=PublicKey.default.toBase58();
          excess=tx.compileMessage().serialize().length+65-PACKET_DATA_SIZE;
          if (excess<=0) return {memo,ixs,atomic:!!deposit};
        }
        const shorter=shortName(mapping.label,Buffer.byteLength(mapping.label)-Math.max(1,Math.ceil(excess/2)));
        const first=Array.from(mapping.label)[0];
        mapping.label=shorter || (mapping.label===first ? "" : first);
      }
    }
    throw new Error("Mapping identifiers exceed creation packet budget");
  }
  async function resume(e: Entry, slots?: PublicKey[]) {
    const {opening,status,statusMemo,...mapping} = e;
    if (!opening) throw new Error("Missing opening plan");
    const {end,group} = opening, key = new PublicKey(e.m);
    await ch.ready(e.m,true);
    const context=ch.poolContext(e.m),existing = await ch.market(key,context);
    const marketId = id(authority.toBase58(),e.g ?? "",e.pm.cond);
    if (!client.marketPda(marketId).equals(key) || (existing && (existing.endTs.toNumber() !== end ||
        (!existing.group.equals(PublicKey.default) && existing.group.toBase58() !== e.g))))
      throw new Error("Existing market mapping mismatch");
    const expired=end<=Math.floor(Date.now()/1000);
    if (expired && !existing) {
      const why="expired before market slot was created";
      log("manual",{m:e.m,why});
      await registry.status([e.m],"manual",why); return;
    }
    const openingBook=!existing && !group ? await pm.usable(e.pm.token,true) : undefined;
    const ref=openingBook?.mid ?? opening.ref;
    const bps = existing?.initialPriceBps ?? (group ? Math.floor(10000/group.count) : Math.max(100,Math.min(9900,Math.round(ref*10000))));
    const price = bps/10000;
    if (!existing) {
      if (end <= Math.floor(Date.now()/1000)+300) throw new Error("Market too near expiry");
      if (!ch.canSpend) return;
      const packet=await fitOpening(mapping,marketId,end,ref,group?.count);
      if (mapping.label!==e.label) await registry.openingLabel(e.m,mapping.label);
      await ch.send(packet.memo,packet.ixs,{
        mapping,createsMarket:true,cost:packet.atomic ? ch.c.seed : 0,expectedDeposit:packet.atomic ? ch.c.seed : undefined,
        finalCheck:openingBook && ch.quoteCheck(pm,[e],[openingBook],[context]),beforeSubmit:openingBook && (async()=>{
          const source=await pm.market(e.pm.slug);
          eligible(source);
          if (source.cond!==e.pm.cond || source.token!==e.pm.token || source.end!==end) throw new Error("Gamma opening identity changed");
          const latest=await pm.usable(e.pm.token);
          if (Math.round(latest.mid*10000)!==Math.round(ref*10000) ||
              Math.abs(latest.mid-price)*100>ch.c.band+0.5+1e-12) throw new Error("Standalone opening odds changed");
        })});
      if (packet.atomic) {
        if (!ch.c.dry) await registry.status([e.m],"tracking","opening seed confirmed");
        return;
      }
    } else {
      ch.account(e.m);
      const label=decodeName(existing.name);
      if (label!==e.label) await registry.openingLabel(e.m,label);
    }
    const lp = existing && !expired ? await ch.lp(key) : null;
    const amount = group ? ch.c.openSeed : ch.c.seed;
    const deposited = lp?.collateralDeposited.toNumber() ?? 0;
    if (deposited > 0 && deposited < amount) throw new Error("Unexpected partial opening deposit");
    let slot = group && slots?.[group.index];
    if (group && existing && !slot?.equals(key)) {
      const header=await ch.group(new PublicKey(e.g!),ch.confirmationSlot(e.g!,e.m));
      slot=header?.legs[group.index];
    }
    if (slot && !slot.equals(PublicKey.default) && !slot.equals(key)) throw new Error("Group slot mismatch");
    const ixs = [];
    let settlement=expired;
    if (!settlement && !deposited) {
      const p=await pm.market(e.pm.slug);
      if (p.cond!==e.pm.cond || p.token!==e.pm.token) throw new Error("Gamma identity differs from opening plan");
      settlement=p.closed || end<=Math.floor(Date.now()/1000);
      if (!settlement) ixs.push(await client.ix.depositLiquidity({signer:authority,market:key,amount}));
    }
    if (group && !slot?.equals(key)) ixs.push(await client.ix.attachLegToGroup({authority,market:key,
      group:new PublicKey(e.g!),legIndex:group.index}));
    const cost=deposited || settlement ? 0 : amount;
    let followupPrice:number|undefined;
    let finalCheck:()=>undefined;
    let recheckSeed:()=>Promise<void>;
    if (cost && existing && !existing.lZero.isZero() && await ch.depositBlocked(e.m,marketState(existing).price)) return;
    async function seedMemo() {
      const context=ch.poolContext(e.m),m=await ch.market(key,context),book=await pm.usable(e.pm.token,true),observed=book.mid;
      let quoteCheck=ch.quoteCheck(pm,[e],[book],[context]);
      recheckSeed=async()=>{
        await pm.usable(e.pm.token);
        const verified=ch.poolContext(e.m);
        await ch.market(key,verified,context.slot);
        if (!context.hash || verified.hash!==context.hash || verified.generation!==context.generation || verified.slot<context.slot)
          throw new Error("Standalone seed pool changed after reservation");
        quoteCheck=ch.quoteCheck(pm,[e],[book],[verified]);
      };
      function projectedPrice() {
        const at=Math.floor(Date.now()/1000);
        if ((!m && !ch.c.dry) || m?.resolved || end<=at) throw new Error("Standalone seed market unavailable");
        const boot=(m?.initialPriceBps || bps || 5000)/10000;
        // Bootstrap sets reserves using today's depth but leaves lastAccrualTs at its stored value.
        const p=m && !m.lZero.isZero() ? marketState(m,at).price : m
          ? capitalPhi(inversePhi(boot)*Math.sqrt((end-at)/(end-m.lastAccrualTs.toNumber()))) : boot;
        if (!Number.isFinite(p) || Math.abs(observed-p)*100>ch.c.band+0.5+1e-12)
          throw new Error("Standalone seed deferred: reference outside projected pool band");
        return p;
      }
      finalCheck=()=>{quoteCheck();projectedPrice();};
      const projected=projectedPrice();
      followupPrice=m && !m.lZero.isZero() ? projected : undefined;
      return action("deposit",e.m,"seed mirror",observed,projected,projected);
    }
    if (ixs.length) {
      const memo=action(settlement?"create":"deposit",e.m,settlement ? "attach expired leg (no deposit)" :
        group ? "seed and attach group leg" : "seed mirror",settlement?opening.ref:ref,price,price);
      const prepareDepositMemo=group ? async()=>{
        const context=ch.poolContext(e.m),m=await ch.market(key,context);
        finalCheck=ch.quoteCheck(pm,[e],null,[context]); // Equal opening seed uses the stored group plan.
        followupPrice=m && !m.lZero.isZero() ? marketState(m).price : undefined;
        return memo;
      } : seedMemo;
      const confirmed=await ch.send(memo,ixs,{cost,expectedDeposit:cost ? deposited+cost : undefined,
        validUntil:cost ? end*1000 : undefined,prepareDepositMemo:cost ? prepareDepositMemo : undefined,
        beforeSubmit:cost && !group ? ()=>recheckSeed() : undefined,
        finalCheck:cost ? ()=>finalCheck() : undefined,followupPrice:()=>followupPrice});
      if (cost && !ch.c.dry && confirmed===undefined) return;
    }
    if (!ch.c.dry) await registry.status([e.m],settlement || !group ? "tracking" : "aligning",
      settlement ? "opening ended; awaiting settlement" : "opening seed confirmed");
  }
  async function resumeGroup(g: string) {
    const legs = registry.entries.filter(e=>e.g===g).sort((a,b)=>a.pm.cond < b.pm.cond ? -1 : a.pm.cond > b.pm.cond ? 1 : 0);
    const opening = legs.find(e=>e.status==="opening")?.opening;
    if (!opening?.group) throw new Error("Missing group opening plan");
    const {slug,name,count} = opening.group, groupId = id(authority.toBase58(),"group",slug);
    const key = client.groupPda(groupId);
    if (key.toBase58()!==g || legs.length!==count) throw new Error("Incomplete group opening plan");
    await ch.ready(g); // Includes headers journaled by the previous keeper.
    let header = await ch.group(key,ch.confirmationSlot(g,...legs.map(e=>e.m)));
    if (!header) {
      await ch.ready(legs[0].m);
      header=await ch.group(key,ch.confirmationSlot(g,...legs.map(e=>e.m)));
    }
    if (header && (header.legCount!==count || header.endTs.toNumber()!==opening.end)) throw new Error("Group definition mismatch");
    if (!header) {
      if (opening.end<=Math.floor(Date.now()/1000)) {
        await registry.status(legs.map(e=>e.m),"manual","group expired before header creation"); return;
      }
      const equal = Math.floor(10000/count)/10000;
      await ch.send(action("create",legs[0].m,"open group at equal odds",opening.ref,equal,equal),
        [await client.ix.initializeGroupMarket({authority,groupId,endTs:opening.end,name,legCount:count})],{createsMarket:true});
    }
    for (const e of legs) if (e.status==="opening") await guard(e.m,()=>resume(e,header?.legs));
  }
  async function binary(slug: string) {
    const p = await pm.market(slug);
    if (registry.entries.some(e => e.g === null && e.pm.cond === p.cond)) return;
    const e = await plan(p);
    if (!ch.canSpend || !await ch.refreshSol()) return;
    await registry.append(e);
    await resume(e);
  }
  async function group(eventSlug: string, maxLegs: number) {
    const groupId = id(authority.toBase58(),"group",eventSlug), key = client.groupPda(groupId), g = key.toBase58();
    const records = registry.entries.filter(e=>e.g===g);
    if (records.some(e=>e.status==="opening")) return;
    const existing = await ch.group(key,ch.confirmationSlot(g,...records.map(e=>e.m)));
    if (existing && records.length===existing.legCount) return;
    const e = await pm.event(eventSlug);
    const legs = e.markets.sort((a,b) => a.cond < b.cond ? -1 : a.cond > b.cond ? 1 : 0);
    if (!Number.isInteger(maxLegs) || legs.length > maxLegs || legs.length < 2 || legs.length > 32 ||
        !legs.every(p => p.negRisk && p.end === legs[0].end) || new Set(legs.map(p => p.cond)).size !== legs.length)
      throw new Error("Group needs the complete mutually exclusive event with one expiry within maxLegs");
    if (existing && (existing.endTs.toNumber() !== legs[0].end || existing.legCount !== legs.length))
      throw new Error("Gamma group definition changed while opening");
    if (existing && legs.some((p,i) => {
      const slot = existing.legs[i], expected = client.marketPda(id(authority.toBase58(),g,p.cond));
      return !slot.equals(PublicKey.default) && !slot.equals(expected);
    }))
      throw new Error("Polymarket outcome no longer matches its attached group slot");
    const recordsToOpen = await Promise.all(legs.map((p,index)=>plan(p,
      {slug:eventSlug,name:shortName(e.name),index,count:legs.length})));
    if (!ch.canSpend || !await ch.refreshSol()) return;
    await registry.append(...recordsToOpen);
    await resumeGroup(g);
  }
  async function guard(source:string, f:()=>Promise<void>) {
    if (ch.stopping) return;
    try { await f(); } catch (e) { log("mirror_skip",{source,reason:message(e)}); }
  }
  const opening = registry.entries.filter(e=>e.status==="opening");
  for (const e of opening.filter(e=>!e.g)) await guard(e.m,()=>resume(e));
  for (const g of new Set(opening.map(e=>e.g).filter((g):g is string=>!!g))) await guard(g,()=>resumeGroup(g));
  if (!ch.canSpend) return;
  const list = await readJson<Mirrors>(ch.c.mirrors);
  for (const b of list.binary) await guard(b.slug,()=>binary(b.slug));
  for (const d of list.daily) await guard(d.asset,async () => {
    for (const slug of dailySlugs(d.asset)) await guard(slug,()=>binary(slug));
  });
  for (const g of list.group) await guard(g.eventSlug,()=>group(g.eventSlug,g.maxLegs));
}
