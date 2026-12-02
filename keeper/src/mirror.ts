import { capitalPhi, inversePhi, marketState } from "../../shared/quote.ts";
import { createHash } from "node:crypto";
import { PACKET_DATA_SIZE, PublicKey } from "@solana/web3.js";
import { buildTransaction, Chain, log, message } from "./chain.ts";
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
  async function plan(p: PMMarket, ref: number, group?: NonNullable<Entry["opening"]>["group"]): Promise<Entry> {
    const g = group ? client.groupPda(id(authority.toBase58(),"group",group.slug)).toBase58() : null;
    const marketId = id(authority.toBase58(),g ?? "",p.cond), m = client.marketPda(marketId).toBase58();
    const mapping: Mapping = {v:1,k:"mirror",m,pm:{slug:p.slug,token:p.token,cond:p.cond},g,label:shortName(p.label)};
    await fitLabel(mapping,marketId,p.end);
    return {...mapping,status:"opening",opening:{end:p.end,ref,group}};
  }
  async function fitLabel(mapping:Mapping,marketId:bigint,end:number) {
    const m=mapping.m, seed=mapping.g===null
      ? await client.ix.depositLiquidity({signer:authority,market:new PublicKey(m),amount:ch.c.seed}) : undefined;
    for (;;) {
      let excess = Buffer.byteLength(JSON.stringify(mapping))-566;
      if (excess <= 0) {
        const ix = await client.ix.initializeMarket({authority,marketId,endTs:end,name:mapping.label,initialPriceBps:5000});
        const tx = buildTransaction(authority,seed ? [ix,seed] : [ix],
          [mapping,action("create",m,seed ? "open and seed mirror" : "open mirror",.9999,.9999,.9999)]);
        tx.recentBlockhash = PublicKey.default.toBase58();
        excess = tx.compileMessage().serialize().length+65-PACKET_DATA_SIZE;
      }
      if (excess <= 0) return;
      mapping.label = shortName(mapping.label,Buffer.byteLength(mapping.label)-Math.max(1,Math.ceil(excess/2)));
      if (!mapping.label) throw new Error("Mapping identifiers exceed creation packet budget");
    }
  }
  async function resume(e: Entry, slots?: PublicKey[]) {
    const {opening,status,statusMemo,...mapping} = e;
    if (!opening) throw new Error("Missing opening plan");
    const {end,group} = opening, key = new PublicKey(e.m);
    await ch.ready(e.m,true);
    const existing = await ch.market(key);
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
    let ref = opening.ref;
    if (!existing && !group) ref = (await pm.usable(e.pm.token)).mid;
    const bps = existing?.initialPriceBps ?? (group ? Math.floor(10000/group.count) : Math.max(100,Math.min(9900,Math.round(ref*10000))));
    const price = bps/10000;
    if (!existing) {
      if (end <= Math.floor(Date.now()/1000)+300) throw new Error("Market too near expiry");
      if (!ch.canSpend) return;
      if (!group) {
        // An older opening record can predate both the PDA and the combined packet budget.
        await fitLabel(mapping,marketId,end);
        if (mapping.label!==e.label) await registry.openingLabel(e.m,mapping.label);
      }
      const init=await client.ix.initializeMarket({authority,marketId,endTs:end,name:mapping.label,initialPriceBps:bps});
      if (!group) {
        const seed=await client.ix.depositLiquidity({signer:authority,market:key,amount:ch.c.seed});
        await ch.send(action("create",e.m,"open and seed mirror",ref,price,price),[init,seed],{
          mapping,createsMarket:true,cost:ch.c.seed,expectedDeposit:ch.c.seed,beforeSubmit:async()=>{
            const source=await pm.market(e.pm.slug);
            eligible(source);
            if (source.cond!==e.pm.cond || source.token!==e.pm.token || source.end!==end) throw new Error("Gamma opening identity changed");
            const latest=await pm.usable(e.pm.token);
            if (Math.round(latest.mid*10000)!==Math.round(ref*10000) ||
                Math.abs(latest.mid-price)*100>ch.c.band+0.5+1e-12) throw new Error("Standalone opening odds changed");
          }});
        if (!ch.c.dry) await registry.status([e.m],"tracking","opening seed confirmed");
        return;
      }
      await ch.send(action("create",e.m,"open mirror",ref,price,price),[init],{mapping,createsMarket:true});
    } else ch.account(e.m);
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
    async function seedMemo() {
      const m=await ch.market(key), observed=(await pm.usable(e.pm.token)).mid;
      const at=Math.floor(Date.now()/1000);
      if ((!m && !ch.c.dry) || m?.resolved || end<=at) throw new Error("Standalone seed market unavailable");
      const boot=(m?.initialPriceBps || bps || 5000)/10000;
      // Bootstrap sets reserves using today's depth but leaves lastAccrualTs at its stored value.
      const projected=m && !m.lZero.isZero() ? marketState(m,at).price : m
        ? capitalPhi(inversePhi(boot)*Math.sqrt((end-at)/(end-m.lastAccrualTs.toNumber()))) : boot;
      if (!Number.isFinite(projected) || Math.abs(observed-projected)*100>ch.c.band+0.5+1e-12)
        throw new Error("Standalone seed deferred: reference outside projected pool band");
      return action("deposit",e.m,"seed mirror",observed,projected,projected);
    }
    const standalone=cost && !group ? {prepareDepositMemo:seedMemo,beforeSubmit:async()=>{await seedMemo();}} : {};
    if (ixs.length) await ch.send(action(settlement?"create":"deposit",e.m,settlement ? "attach expired leg (no deposit)" :
      group ? "seed and attach group leg" : "seed mirror",settlement?opening.ref:ref,price,price),ixs,
      {...standalone,cost,expectedDeposit:cost ? deposited+cost : undefined,validUntil:cost ? end*1000 : undefined});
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
    if (ch.c.seed > ch.c.maxExposure) throw new Error("Seed exceeds exposure cap");
    eligible(p);
    const e = await plan(p,(await pm.usable(p.token)).mid);
    await registry.append(e);
    await resume(e);
  }
  async function group(eventSlug: string, maxLegs: number) {
    const groupId = id(authority.toBase58(),"group",eventSlug), key = client.groupPda(groupId), g = key.toBase58();
    const records = registry.entries.filter(e=>e.g===g);
    if (records.some(e=>e.status==="opening")) return;
    const existing = await ch.group(key,ch.confirmationSlot(g,...records.map(e=>e.m)));
    if (existing && records.length===existing.legCount) return;
    if (ch.c.seed + ch.c.openSeed > ch.c.maxExposure) throw new Error("Group deposits exceed exposure cap");
    const e = await pm.event(eventSlug);
    const legs = e.markets.sort((a,b) => a.cond < b.cond ? -1 : a.cond > b.cond ? 1 : 0);
    if (!Number.isInteger(maxLegs) || legs.length > maxLegs || legs.length < 2 || legs.length > 32 ||
        !legs.every(p => p.negRisk && p.end === legs[0].end) || new Set(legs.map(p => p.cond)).size !== legs.length)
      throw new Error("Group needs the complete mutually exclusive event with one expiry within maxLegs");
    legs.forEach(eligible);
    if (existing && (existing.endTs.toNumber() !== legs[0].end || existing.legCount !== legs.length))
      throw new Error("Gamma group definition changed while opening");
    if (existing && legs.some((p,i) => {
      const slot = existing.legs[i], expected = client.marketPda(id(authority.toBase58(),g,p.cond));
      return !slot.equals(PublicKey.default) && !slot.equals(expected);
    }))
      throw new Error("Polymarket outcome no longer matches its attached group slot");
    const refs = await Promise.all(legs.map(p => pm.usable(p.token)));
    const recordsToOpen = await Promise.all(legs.map((p,index)=>plan(p,refs[index].mid,
      {slug:eventSlug,name:shortName(e.name),index,count:legs.length})));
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
