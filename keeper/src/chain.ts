import { createRequire } from "node:module";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { LAMPORTS_PER_SOL, Connection, ComputeBudgetProgram, Keypair, PublicKey, SendTransactionError, SolanaJSONRPCError, Transaction, VersionedTransaction, type AccountInfo, type TransactionInstruction } from "@solana/web3.js";
import type { MarketAccount, GroupMarketAccount, LpPositionAccount } from "@pm-amm/sdk";
import { getAssociatedTokenAddressSync, createAssociatedTokenAccountIdempotentInstruction, unpackAccount } from "@solana/spl-token";
import { createMemoInstruction } from "@solana/spl-memo";
import { devnet, root, type Config } from "./config.ts";
import { atomicJson, readJson } from "./registry.ts";
import { encodeMemo, type Action, type Entry, type Mapping, type StatusMemo, type Status } from "./memo.ts";
import type { Polymarket, Price } from "./polymarket.ts";

const require = createRequire(import.meta.url);
// SDK 0.2.0's ESM build imports BN as a named export of the CommonJS Anchor package.
const sdk: typeof import("@pm-amm/sdk") = require("@pm-amm/sdk");
const anchor: typeof import("@anchor-lang/core") = require("@anchor-lang/core");
export const {decodeName}=sdk;
function providerReason(error:unknown,endpoint:string) {
  const host=new URL(endpoint).host;
  const status=message(error).match(/\b(HTTP \d{3}|RPC -?\d+)\b/i)?.[1];
  return status ? host+" "+status : host;
}
export const log = (event: string, fields: Record<string, unknown> = {}) =>
  console.log(JSON.stringify({ time: new Date().toISOString(), event, ...fields },(key,v)=>{
    if (typeof v!=="string") return v;
    if ((key==="reason" || key==="error") && /(?:https?|wss?):\/\/|(?:^|\s)\/\S|(?:api[-_]?key|access_token)=/i.test(v)) {
      const host=v.match(/(?:https?|wss?):\/\/([^\s/?#@]+)/i)?.[1];
      const status=v.match(/\b(?:HTTP \d{3}|RPC -?\d+)\b/i)?.[0];
      return [host,status].filter(Boolean).join(" ") || "provider error";
    }
    return v.replace(/((?:https?|wss?):\/\/[^\s?"'<>]+)\?[^\s"'<>]*/gi,"$1");
  }));
export const message = (error: unknown) => error instanceof Error ? error.message : String(error);

function historyUnavailable(error:unknown) {
  const e=error as {code?:unknown;message?:unknown}|null;
  return e?.code===-32011 || (typeof e?.message==="string" &&
    /\b(?:transaction history(?: search)?|searchTransactionHistory) (?:is )?(?:not available|unavailable|disabled|not enabled|not supported)\b/i.test(e.message));
}
async function rpcFetch(input: RequestInfo | URL, init: RequestInit|undefined, throttled:(retry:string|null)=>void) {
  const limit=AbortSignal.timeout(20_000);
  const host=new URL(input instanceof Request ? input.url : input.toString()).host;
  let response:Response;
  try { response=await fetch(input,{...init,redirect:"error",signal:init?.signal ? AbortSignal.any([init.signal,limit]) : limit}); }
  catch { throw new Error(host); }
  if (response.status===429) throttled(response.headers.get("retry-after"));
  if (!response.ok) throw new Error(host+" HTTP "+response.status);
  const reply=await response.clone().json().catch(()=>{throw new Error(host+" HTTP "+response.status);});
  const error=(Array.isArray(reply) ? reply.find(item=>item?.error) : reply)?.error;
  if (error) {
    const code=Number.isSafeInteger(error.code) ? error.code : undefined;
    if (code===429) throttled(response.headers.get("retry-after"));
    const request=typeof init?.body==="string" ? JSON.parse(init.body) : undefined;
    const rejection=request?.method==="sendTransaction" && request.id===reply.id &&
      (code===-32002 || (Array.isArray(error.data?.logs) && error.data.logs.length>0));
    const reason=host+(code===undefined ? " HTTP "+response.status : " RPC "+code);
    if (rejection) throw new SolanaJSONRPCError({code:-32002,message:reason});
    if (request?.method==="getSignatureStatuses" && request.params?.[1]?.searchTransactionHistory && request.id===reply.id &&
        historyUnavailable(error)) throw new SolanaJSONRPCError({code:-32011,message:reason});
    throw new Error(reason);
  }
  return response;
}
type FastTiming = {triggerSlot:number;receivedAt:number;decidedAt:number;sentAt?:number};
type Blockhash = Awaited<ReturnType<Connection["getLatestBlockhashAndContext"]>>;
type PoolContext = {slot:number;generation:number;lostAtGeneration?:number;hash?:string|null};
export const poolHash=(data:Buffer|undefined)=>data ? createHash("sha256").update(data).digest("hex") : "absent";
type Pending = { signature: string; slot: number; lastValidBlockHeight: number; cost: number; align: number; fast?:FastTiming;
  expectedDeposit?:number; kind?:Action["k"]|"status"; status?:Status };
interface Account { exposure: number; alignedSpend: number; confirmedSlot?: number; pending?: Pending; failedSignature?:string; status?:Status;
  landedSignature?:string; // Older journals have no expiry for this signature.
  landedSignatures?:Record<string,number>; signingExpiry?:number;
  deposit_infeasible?:{price:number;outside:boolean} }
type Journal = { wallet: string; program: string; accounts: Record<string,Account>; expiredThrough?:number; finalizedHeight?:number; faucet?:{lastClaim:number;nextClaim:number} };
interface SendOptions {
  finalCheck?:()=>undefined; // A Promise cannot satisfy the broadcast gate.
  keepCash?:number;
  createsMarket?:boolean; mapping?: Mapping; cost?: number; align?: number; validUntil?: number; beforeSubmit?: ()=>Promise<void>; expectedDeposit?:number;
  followupPrice?:()=>number|undefined;
  prepareDepositMemo?:()=>Promise<Action>;
  prepareSwap?:()=>Promise<{memo:Action;ixs:TransactionInstruction[];cost:number;align:number;validUntil:number}>;
  fast?:{hash:Blockhash;timing:FastTiming;availableCash:()=>number};
}
export const depositPriceInBand=(price:number)=>price>=0.15 && price<=0.85;
export function requestFaucet(wallet:string) {
  return fetch("https://pm-amm-devnet.vercel.app/api/faucet",{method:"POST",redirect:"error",
    headers:{"content-type":"application/json"},body:JSON.stringify({wallet}),signal:AbortSignal.timeout(20_000)});
}
export function buildTransaction(signer: PublicKey, ixs: TransactionInstruction[], memos: (Action|Mapping|StatusMemo)[]) {
  if (!memos.length) throw new Error("Missing transaction memo");
  const tx=new Transaction({feePayer:signer});
  if (ixs.length) tx.add(ComputeBudgetProgram.setComputeUnitLimit({units:sdk.CU.HEAVY}),...ixs);
  return tx.add(...memos.map(m=>createMemoInstruction(encodeMemo(m))));
}

export class Chain {
  c: Config;
  client: InstanceType<typeof sdk.PmAmmClient>;
  rpc: Connection;
  signer: PublicKey;
  stopping = false;
  canSpend = true;
  solSlot=-1;
  solAt=0;
  devnetVerified = false;
  readonly sending=new Set<string>();
  onUnlock?:(m:string)=>void;
  onFinished?:(m:string,slot:number,landed:boolean)=>void;
  onBalances?:(m:string,b:{yes:number;no:number;usdc:number},minSlot:number)=>void;
  onMarket?:(m:string,pool:MarketAccount,slot:number)=>void;
  onDiscard?:(m:string)=>void;
  onCashReleased?:()=>void;
  private poolHeads=new Map<string,PoolContext>();
  private contexts=new WeakMap<MarketAccount,PoolContext>();
  private loopAccounts=new Map<string,Error|{context:PoolContext;market:MarketAccount|null;
    lp:AccountInfo<Buffer>|null;balances:()=>{yes:number;no:number;usdc:number}}>();
  private finalizedHeight=0;
  private key: Keypair;
  private file: string;
  private state: Journal;
  private writes = Promise.resolve();
  private active=new Set<Promise<unknown>>();
  private reconciliations=new Map<string,Promise<void>>();
  private solRequest=0;
  private solFailure=0;
  private solApplied=0;
  private extraSenders:Connection[]=[];
  rpcCalls=0;
  private resumeRpcAt=0;
  private probingRpc=false;
  // A 429 empties the shared bucket. One request probes after cooldown before normal traffic resumes.
  private fetchRpc=async(input:RequestInfo|URL,init?:RequestInit)=>{
    const resumeAt=this.resumeRpcAt,probe=resumeAt!==0;
    if (this.probingRpc || Date.now()<resumeAt)
      throw new Error(new URL(input instanceof Request ? input.url : input.toString()).host+" HTTP 429");
    if (probe) this.probingRpc=true;
    let limited=false;
    try {
      this.rpcCalls++;
      return await rpcFetch(input,init,retry=>{
        limited=true;
        const now=Date.now(),at=retry && /^\d+$/.test(retry) ? now+Number(retry)*1000 : Date.parse(retry ?? "");
        this.resumeRpcAt=Math.max(this.resumeRpcAt,Number.isFinite(at) ? Math.max(at,now) : now+this.c.loopSecs*1000);
      });
    } finally {
      if (probe) {
        this.probingRpc=false;
        if (!limited && this.resumeRpcAt===resumeAt) this.resumeRpcAt=0;
      }
    }
  };
  constructor(c: Config, key: Keypair, file = join(root, "keeper", ".keeper-state.json")) {
    this.c = c; this.key = key; this.signer = key.publicKey; this.file = file;
    this.rpc = new Connection(c.rpc, {commitment:"confirmed", disableRetryOnRateLimit:true,fetch:this.fetchRpc});
    this.client = sdk.PmAmmClient.readOnly(this.rpc, new PublicKey(c.program), new PublicKey(c.mint));
    this.state = {wallet: this.signer.toBase58(), program:c.program, accounts:{}};
  }
  async load(verifyForPush=false) {
    if (verifyForPush || new URL(this.c.rpc).origin !== devnet) {
      const [actual,expected] = await Promise.all([this.rpc.getGenesisHash(),new Connection(devnet,{fetch:this.fetchRpc,disableRetryOnRateLimit:true}).getGenesisHash()]);
      if (actual !== expected) throw new Error("RPC genesis hash differs from Solana devnet");
      this.devnetVerified=true;
      if (verifyForPush) {
        this.extraSenders=[];
        await Promise.all(this.c.sendUrls.map(async endpoint=>{
          let host:string|undefined;
          try {
            const url=new URL(endpoint);
            host=url.host;
            if (url.protocol!=="https:" || url.username || url.password || url.hash) throw new Error();
            const sender=new Connection(endpoint,{fetch:this.fetchRpc,disableRetryOnRateLimit:true});
            if (await sender.getGenesisHash()!==expected) throw new Error();
            this.extraSenders.push(sender);
          } catch (error) { log("send_endpoint_dropped",{host,reason:host ? providerReason(error,endpoint) : "invalid endpoint"}); }
        }));
      }
    }
    try {
      const state = await readJson<Journal>(this.file);
      if (state.wallet !== this.state.wallet || state.program !== this.c.program) throw new Error("Journal identity mismatch");
      this.state = state;
      this.finalizedHeight=Math.max(this.finalizedHeight,state.finalizedHeight ?? 0);
    } catch (e) { if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e; }
  }
  private async watch<T>(work:Promise<T>) {
    this.active.add(work);
    try { return await work; } finally { this.active.delete(work); }
  }
  async drain() {
    this.stopping=true;
    while (this.active.size) await Promise.allSettled([...this.active]);
    await this.writes;
  }
  private update(change:(state:Journal)=>Journal|Promise<Journal>) {
    const write = this.writes.then(async()=>{
      const next = await change(this.state);
      if (!this.c.dry) await atomicJson(this.file,next);
      this.state = next;
    });
    this.writes = write.catch(()=>{});
    return write;
  }
  private save(m: string, update: (current: Account | undefined)=>Account|Promise<Account>, expiredThrough?:number) {
    return this.update(async s=>({...s,accounts:{...s.accounts,[m]:await update(s.accounts[m])},
      ...(this.finalizedHeight>(s.finalizedHeight ?? 0) ? {finalizedHeight:this.finalizedHeight} : {}),
      ...(expiredThrough===undefined ? {} : {expiredThrough:Math.max(s.expiredThrough ?? 0,expiredThrough)})}));
  }
  private async recoverExposure(m:string) {
    if (this.state.accounts[m]) return;
    let lp;
    try { lp=await this.lp(new PublicKey(m)); } catch (error) {
      log("spending_blocked",{m,reason:"keeper LP accounting unavailable",error:message(error)});
      throw error;
    }
    if (!lp) return;
    const exposure=lp.collateralDeposited.toNumber();
    if (!Number.isSafeInteger(exposure) || exposure<0) throw new Error("Invalid keeper LP deposit total");
    await this.save(m,a=>a ?? {exposure,alignedSpend:this.c.alignMax});
    log("accounting_reconstructed",{m,exposure});
  }
  account(m: string): Account {
    const a = this.state.accounts[m];
    if (!a || ![a.exposure, a.alignedSpend].every(n => Number.isSafeInteger(n) && n >= 0))
      throw new Error("Missing or invalid keeper accounting for " + m);
    return a;
  }
  async depositBlocked(m:string,price:number) {
    const flag=this.account(m).deposit_infeasible;
    if (!flag) return false;
    if (depositPriceInBand(price)) return !flag.outside;
    if (!flag.outside) await this.save(m,a=>({...a!,deposit_infeasible:{...flag,outside:true}}));
    return true;
  }
  private async finish(m: string, p: Pending, success: boolean, slot?: number,expired=false,height?:number) {
    let settled:Pending|undefined;
    const landed=!expired && slot!==undefined;
    if (height!==undefined) this.finalizedHeight=Math.max(this.finalizedHeight,height);
    const prune=landed && !!this.state.accounts[m]?.landedSignatures;
    await this.save(m,a=>{
      if (!a) throw new Error("Missing pending account");
      if (a.pending !== p) return a;
      const {pending,failedSignature,...rest} = a; // Discard the legacy marker, which recorded processed errors.
      settled=pending;
      const signingExpiry=Math.max(this.signingWindow(a),p.lastValidBlockHeight,height ?? 0);
      const signatures=this.windowSignatures(a,signingExpiry);
      if (landed && p.lastValidBlockHeight===signingExpiry && signingExpiry>=this.finalizedHeight) signatures[p.signature]=signingExpiry;
      return {...rest,exposure: Math.max(0,a.exposure + (success ? p.cost : 0)),
        alignedSpend:a.alignedSpend + (success ? p.align : 0),signingExpiry,
        ...(landed || a.landedSignatures ? {landedSignatures:signatures} : {}),
        ...(success && p.status ? {status:p.status} : {}),
        ...(slot !== undefined ? {confirmedSlot:Math.max(a.confirmedSlot ?? 0,slot)} : {})};
    },height);
    if (settled && slot!==undefined) {
      this.loopAccounts.delete(m);
      if (expired) log("unobserved_confirmation",{m,signature:p.signature,reserved:success?p.cost:0});
      if (settled.fast) log("fast_trade",{m,signature:p.signature,...settled.fast,sentAt:settled.fast.sentAt ?? null,
        landingSlot:expired ? null : slot,slotsToLand:expired ? null : slot-settled.fast.triggerSlot,
        outcome:expired ? "expired_or_unobserved" : success ? "confirmed" : "failed"});
      this.onFinished?.(m,slot,!expired);
      if (prune) void this.watch(this.rpc.getBlockHeight("finalized").then(finalized=>{
        this.finalizedHeight=Math.max(this.finalizedHeight,finalized);
      }).catch(error=>log("signature_prune_deferred",{m,reason:message(error)})));
    }
    if (settled && !success && settled.cost>0) this.onCashReleased?.();
  }
  private signingWindow(a:Account) {
    return a.signingExpiry ?? Math.max(0,...Object.values(a.landedSignatures ?? {}));
  }
  private blockhashExpired(lastValidBlockHeight:number) {
    return lastValidBlockHeight<this.finalizedHeight || lastValidBlockHeight<=(this.state.expiredThrough ?? 0);
  }
  private windowSignatures(a:Account,window:number) {
    return Object.fromEntries(Object.entries(a.landedSignatures ?? {}).filter(([,end])=>end===window && end>=this.finalizedHeight));
  }
  // Reconcile before reading positions or making a new decision, including after a crash.
  async ready(m: string, recoverExposure=false) {
    if (this.stopping) throw new Error("Keeper stopping");
    return this.watch(this.reconcile(m,recoverExposure));
  }
  private async reconcile(m:string,recoverExposure:boolean) {
    if (this.sending.has(m)) throw new Error("Market transaction in flight");
    if (recoverExposure && !this.state.accounts[m]) await this.recoverExposure(m);
    const p = this.state.accounts[m]?.pending;
    if (!p) return;
    const active=this.reconciliations.get(p.signature);
    if (active) return active;
    const work=this.reconcilePending(m,p);
    this.reconciliations.set(p.signature,work);
    try { await work; } finally { this.reconciliations.delete(p.signature); }
  }
  private async reconcilePending(m:string,p:Pending) {
    const lookup = (searchTransactionHistory:boolean) => this.rpc.getSignatureStatuses([p.signature],{searchTransactionHistory});
    let s = (await lookup(false)).value[0];
    let expiredThrough:number|undefined;
    if (!s || !["confirmed","finalized"].includes(s.confirmationStatus ?? "")) {
      const root = await this.rpc.getEpochInfo("finalized");
      if (root.blockHeight === undefined || root.blockHeight <= p.lastValidBlockHeight)
        throw new Error("Confirmation pending " + p.signature);
      expiredThrough=root.blockHeight;
      const seen = await lookup(true).catch(error=>{
        if (!historyUnavailable(error)) throw error;
        return null;
      });
      s = seen?.value[0] ?? null;
      if (!s && (!seen || seen.context.slot >= root.absoluteSlot)) {
        await this.finish(m,p,p.cost>0,root.absoluteSlot,true,root.blockHeight);
        return;
      }
    }
    if (!s || !["confirmed","finalized"].includes(s.confirmationStatus ?? "")) throw new Error("Confirmation pending " + p.signature);
    await this.finish(m,p,!s.err,s.slot,false,expiredThrough);
  }
  async send(memo: Action | StatusMemo, ixs: TransactionInstruction[], options:SendOptions = {}) {
    if (this.stopping) throw new Error("Keeper stopping");
    if (this.sending.has(memo.m)) throw new Error("Market transaction in flight");
    this.sending.add(memo.m);
    try { return await this.watch(this.submit(memo,ixs,options)); }
    finally { this.sending.delete(memo.m); this.onUnlock?.(memo.m); }
  }
  private checkSubmission(m:string,pending:Pending,options:SendOptions,opens:boolean,depositPrice?:number,validUntil?:number) {
    if ((pending.kind==="trade" || pending.kind==="claim" || pending.kind==="redeem" ||
        (pending.cost>0 && (pending.kind==="deposit" || opens))) && !options.finalCheck)
      throw new Error("Missing signed quote inputs");
    options.finalCheck?.();
    if (this.stopping || this.state.accounts[m]?.pending!==pending) throw new Error("Submission reservation no longer active");
    if (this.blockhashExpired(pending.lastValidBlockHeight)) throw new Error("Waiting for fresh signing blockhash");
    if (this.probingRpc || Date.now()<this.resumeRpcAt) throw new Error("RPC rate limit before submission");
    if ((pending.cost>0 || opens) && (!this.canSpend || this.solSlot<this.walletSlot() || Date.now()-this.solAt>this.c.staleSecs*1000))
      throw new Error("SOL balance awaiting refresh");
    if (depositPrice===undefined && options.followupPrice?.()!==undefined) throw new Error("Pool bootstrapped before deposit submission");
    if (validUntil!==undefined && Date.now()>=validUntil) throw new Error("Trade decision expired before submission");
  }
  private async submit(memo:Action|StatusMemo,ixs:TransactionInstruction[],options:SendOptions) {
    const m = memo.m;
    if (memo.k==="status" && memo.status==="opening") await this.recoverExposure(m);
    let original = this.state.accounts[m];
    const a = original ? this.account(m) : {exposure:0, alignedSpend:0};
    if (memo.k==="status" && !a.pending && a.status===memo.status) return a.confirmedSlot;
    if (!this.c.dry && memo.k !== "create" && !(memo.k==="status" && (memo.status==="opening" || memo.status==="manual")) && !this.state.accounts[m])
      throw new Error("Missing keeper accounting for " + m);
    if (a.pending) throw new Error("Previous transaction pending");
    const opens=options.createsMarket || (memo.k==="status" && memo.status==="opening");
    let previous = "";
    for (let attempt = 0; attempt < 2; attempt++) {
      if (this.stopping) throw new Error("Keeper stopping");
      // Recheck before each funded attempt: earlier creations in this loop can consume rent.
      if (!options.fast && this.canSpend && (opens || (options.cost ?? 0)>0 || options.prepareSwap)) {
        try { await this.refreshSol(); } catch (e) { log("sol_balance_error",{reason:message(e)}); }
      }
      if (!this.canSpend && (opens || (options.cost ?? 0)>0)) throw new Error("SOL balance too low or unavailable for spending");
      const latest = this.c.dry ? undefined : options.fast?.hash ?? await this.rpc.getLatestBlockhashAndContext({
        commitment:"confirmed",minContextSlot:this.confirmationSlot(m)});
      const swap=await options.prepareSwap?.();
      if (swap) { memo=swap.memo; ixs=swap.ixs; }
      if (options.prepareDepositMemo) memo=await options.prepareDepositMemo();
      const cost=swap?.cost ?? options.cost ?? 0, align=swap?.align ?? options.align ?? 0;
      if (!this.canSpend && cost>0) throw new Error("SOL balance too low or unavailable for spending");
      const validUntil=swap?.validUntil ?? options.validUntil;
      if (!Number.isSafeInteger(cost) || !Number.isSafeInteger(align) || align < 0 ||
          (cost > 0 && a.exposure + cost > this.c.maxExposure) || (align > 0 && a.alignedSpend + align > this.c.alignMax) ||
          (memo.k === "trade" && cost > this.c.maxTrade)) throw new Error("Market capital cap");
      const tx = buildTransaction(this.signer, ixs, options.mapping ? [options.mapping,memo] : [memo]);
      log(this.c.dry ? "dry_run" : "decision", {memo, mapping:options.mapping, cost, align});
      if (!latest) { await options.beforeSubmit?.();options.finalCheck?.();return; }
      const b = latest.value;
      if (b.blockhash === previous) throw new Error("Fresh retry blockhash unavailable");
      previous = b.blockhash;
      tx.recentBlockhash = b.blockhash;
      tx.sign(this.key);
      const bytes = tx.serialize();
      const signature = anchor.utils.bytes.bs58.encode(tx.signature!);
      if (signature===original?.landedSignature || original?.landedSignatures?.[signature]!==undefined)
        throw new Error("Waiting for fresh signing blockhash");
      const depositPrice=options.followupPrice?.();
      if (depositPrice!==undefined) {
        if (await this.depositBlocked(m,depositPrice)) return;
        const {value}=await this.rpc.simulateTransaction(VersionedTransaction.deserialize(bytes),{
          commitment:"confirmed",sigVerify:true,minContextSlot:Math.max(latest.context.slot,a.confirmedSlot ?? 0)});
        if (value.err) {
          const details=JSON.stringify(value.err);
          const computeFailure=/ProgramFailedToComplete|ComputationalBudgetExceeded|exceeded (?:CUs? meter|compute units?|computational budget)/i;
          if (!computeFailure.test(details) && !value.logs?.some(line=>computeFailure.test(line)))
            throw new Error("Deposit simulation failed "+details);
          await this.save(m,current=>{
            if (current!==original) throw new Error("Market journal changed during simulation");
            return {...a,deposit_infeasible:{price:depositPrice,outside:!depositPriceInBand(depositPrice)}};
          });
          if (!a.deposit_infeasible) log("deposit_infeasible",{m,price:depositPrice});
          return;
        }
      }
      const pending = {signature, slot:latest.context.slot, lastValidBlockHeight:b.lastValidBlockHeight, cost, align,fast:options.fast?.timing,
        expectedDeposit:options.expectedDeposit,kind:memo.k,status:memo.k==="status"?memo.status:undefined};
      await this.save(m,async current=>{
        if (current !== original) throw new Error("Market journal changed during decision");
        if (cost>0 && cost+(options.keepCash ?? 0)>(options.fast ? options.fast.availableCash() : await this.freeCash()))
          throw new Error("Wallet cash exhausted");
        if (b.lastValidBlockHeight<this.signingWindow(current ?? a) || this.blockhashExpired(b.lastValidBlockHeight))
          throw new Error("Waiting for fresh signing blockhash");
        const reserved={...(current ?? a),pending,signingExpiry:b.lastValidBlockHeight};
        if (reserved.landedSignatures) reserved.landedSignatures=this.windowSignatures(reserved,reserved.signingExpiry);
        if (depositPrice!==undefined) delete reserved.deposit_infeasible;
        return reserved;
      });
      const fast=options.fast && {...options.fast.timing,sentAt:0};
      const sendOptions=fast ? {skipPreflight:true,maxRetries:2} : {maxRetries:0,preflightCommitment:"confirmed" as const};
      try {
        await options.beforeSubmit?.();
        this.checkSubmission(m,pending,options,opens,depositPrice,validUntil);
      } catch (e) {
        await this.finish(m,pending,false); // The signed bytes have never been submitted.
        this.onDiscard?.(m);
        if (!attempt && !options.fast && options.prepareSwap && message(e)==="Contributing book changed before submission") {
          original=this.state.accounts[m];previous="";continue;
        }
        throw e;
      }
      if (fast) fast.sentAt=Date.now();
      const submission=this.rpc.sendRawTransaction(bytes,sendOptions);
      if (fast) {
        for (const sender of this.extraSenders) {
          void this.watch(sender.sendRawTransaction(bytes,sendOptions).catch(error=>{
            log("extra_send_error",{m,signature,host:new URL(sender.rpcEndpoint).host,
              reason:providerReason(error,sender.rpcEndpoint)});
          }));
        }
        const recorded=this.save(m,current=>current?.pending?.signature===signature ?
          {...current,pending:{...current.pending,fast}} : current!);
        const results=await Promise.allSettled([submission,recorded]);
        for (const result of results) if (result.status==="rejected") throw result.reason;
        return;
      }
      let confirmed;
      try {
        await submission;
        let delay = 500, timer: NodeJS.Timeout | undefined;
        const deadline = Date.now()+60_000;
        const timeout = new Promise<null>(resolve=>{timer=setTimeout(()=>resolve(null),60_000);});
        try {
          while (!this.stopping && Date.now()<deadline) {
            try {
              const reply = await Promise.race([timeout,this.rpc.getSignatureStatuses([signature],{searchTransactionHistory:false})]);
              if (!reply) break;
              const s = reply.value[0];
              if (s && ["confirmed","finalized"].includes(s.confirmationStatus ?? "")) { confirmed=s; break; }
            } catch (e) { log("confirmation_rpc_error",{signature,reason:providerReason(e,this.c.rpc)}); }
            try {
              const height = await Promise.race([timeout,this.rpc.getBlockHeight("confirmed")]);
              if (height === null || height > b.lastValidBlockHeight) break;
            } catch (e) { log("confirmation_rpc_error",{signature,reason:providerReason(e,this.c.rpc)}); }
            await sleep(Math.min(delay,Math.max(0,deadline-Date.now())));
            delay = Math.min(delay*2,4000);
          }
        } finally { clearTimeout(timer); }
        if (!confirmed) throw new Error("Confirmation pending " + signature);
      } catch (e) {
        // A timeout may have landed. Leave the signature reserved until the next chain read.
        if (!(e instanceof SolanaJSONRPCError && e.code===-32002) &&
            !(e instanceof SendTransactionError && e.transactionError.logs?.length)) throw e;
        await this.finish(m,pending,false);
        original = this.state.accounts[m];
        if (attempt) throw e;
        continue;
      }
      await this.finish(m,pending,!confirmed.err,confirmed.slot);
      original = this.state.accounts[m];
      if (!confirmed.err) { log("confirmed",{m, signature}); return confirmed.slot; }
      if (attempt) throw new Error("Transaction failed " + signature);
    }
  }
  confirmationSlot(...markets:string[]) {
    return Math.max(0,...markets.map(m=>this.state.accounts[m]?.confirmedSlot ?? 0));
  }
  walletSlot() { return Math.max(0,...Object.values(this.state.accounts).map(a=>a.confirmedSlot ?? 0)); }
  reservedCash() { return Object.values(this.state.accounts).reduce((n,a)=>n+Math.max(0,a.pending?.cost ?? 0),0); }
  fastPending() { return Object.keys(this.state.accounts).filter(m=>this.state.accounts[m].pending?.fast); }
  private async pinned<T>(name:string,key:PublicKey,minContextSlot:number):Promise<T|null> {
    const info=await this.rpc.getAccountInfo(key,{commitment:"confirmed",minContextSlot});
    return this.decode<T>(name,info);
  }
  private decode<T>(name:string,info:AccountInfo<Buffer>|null):T|null {
    if (!info) return null;
    if (!info.owner.equals(this.client.programId)) throw new Error("Unexpected pm-AMM account owner");
    return this.client.program.coder.accounts.decode<T>(name,info.data);
  }
  async lp(market:PublicKey, minContextSlot=this.confirmationSlot(market.toBase58())) {
    return minContextSlot ? this.pinned<LpPositionAccount>("lpPosition",this.client.lpPosition(market,this.signer),minContextSlot)
      : this.client.fetchLpPosition(market,this.signer);
  }
  poolContext(m:string):PoolContext { return {...(this.poolHeads.get(m) ?? {slot:-1,generation:0})}; }
  resetPool(m:string,lostActive=false) {
    const head=this.poolContext(m);
    head.generation++;
    if (lostActive) head.lostAtGeneration=head.generation;
    this.poolHeads.set(m,head);
  }
  observePool(m:string,pool:MarketAccount|null,slot:number,hash?:string,generation=this.poolContext(m).generation) {
    const head=this.poolContext(m);
    if (slot>head.slot) {head.slot=slot;head.hash=hash;}
    else if (slot===head.slot && hash!==undefined) {
      if (head.hash===undefined) head.hash=hash;
      else if (head.hash!==null && hash!==head.hash) {head.hash=null;head.generation++;}
    }
    this.poolHeads.set(m,head);
    if (pool) this.contexts.set(pool,{slot,generation,hash});
    return generation===head.generation && head.hash!==null;
  }
  quoteCheck(pm:Polymarket,entries:Entry[],books:Price[]|null,pools:(MarketAccount|PoolContext)[],bookEntries=entries) {
    const contexts=pools.map(p=>"generation" in p ? p : this.contexts.get(p));
    return ():undefined=>{
      if (books) for (const [i,e] of bookEntries.entries()) {
        const current=pm.cached(e.pm.token),quote=books[i];
        if (!quote || current.time!==quote.time || current.mid!==quote.mid || current.bid!==quote.bid || current.ask!==quote.ask)
          throw new Error("Contributing book changed before submission");
      }
      for (const [i,e] of entries.entries()) {
        const context=contexts[i],head=this.poolContext(e.m);
        if (!context || context.generation<(head.lostAtGeneration ?? 0) || head.hash===null || (context.slot===head.slot && context.hash!==head.hash) ||
            context.slot<Math.max(head.slot,this.confirmationSlot(e.m)))
          throw new Error("Contributing pool awaits current snapshot");
      }
    };
  }
  async market(key: PublicKey,context=this.poolContext(key.toBase58()),minSlot=0) {
    const m=key.toBase58();
    const reply=await this.rpc.getAccountInfoAndContext(key,{commitment:"confirmed",minContextSlot:Math.max(minSlot,this.confirmationSlot(m))});
    return this.readMarket(m,context,reply.context.slot,reply.value);
  }
  private readMarket(m:string,context:PoolContext,slot:number,info:AccountInfo<Buffer>|null) {
    context.slot=slot;
    context.hash=poolHash(info?.data);
    const current=this.observePool(m,null,context.slot,context.hash,context.generation);
    const a=this.decode<MarketAccount>("market",info);
    if (a && (!a.authority.equals(this.signer) || !a.collateralMint.equals(this.client.collateralMint)))
      throw new Error("Market authority or collateral mismatch");
    if (a) {
      this.contexts.set(a,context);
      if (current) this.onMarket?.(m,a,context.slot);
    }
    return a;
  }
  async batchTracked(entries:Entry[]) {
    this.loopAccounts.clear();
    const cashAta=getAssociatedTokenAddressSync(this.client.collateralMint,this.signer);
    const markets=[];
    for (const e of entries) if (e.status==="tracking" || e.status==="aligning") {
      try {
        const key=new PublicKey(e.m),yes=this.client.yesMint(key),no=this.client.noMint(key);
        markets.push({m:e.m,yes,no,keys:[key,this.client.lpPosition(key,this.signer),
          getAssociatedTokenAddressSync(yes,this.signer),getAssociatedTokenAddressSync(no,this.signer)]});
      } catch (error) {this.loopAccounts.set(e.m,new Error(message(error)));}
    }
    // Keep each market, LP position and inventory in one context. The cash ATA is shared within the batch.
    const perBatch=Math.floor((100-1)/4);
    for (let start=0;start<markets.length;start+=perBatch) {
      if (this.stopping) break;
      const batch=markets.slice(start,start+perBatch),contexts=batch.map(b=>this.poolContext(b.m));
      try {
        const minContextSlot=Math.max(this.walletSlot(),...contexts.map(c=>c.slot));
        const keys=[cashAta,...batch.flatMap(b=>b.keys)];
        const {context:{slot},value}=await this.rpc.getMultipleAccountsInfoAndContext(keys,{commitment:"confirmed",minContextSlot});
        if (slot<minContextSlot || value.length!==keys.length) throw new Error("Incomplete or stale RPC batch");
        for (const [i,b] of batch.entries()) try {
          const j=1+i*4,context=contexts[i],market=this.readMarket(b.m,context,slot,value[j]);
          const balances=()=>({yes:this.tokenAmount(b.keys[2],b.yes,value[j+2]),no:this.tokenAmount(b.keys[3],b.no,value[j+3]),
            usdc:this.tokenAmount(cashAta,this.client.collateralMint,value[0])});
          this.loopAccounts.set(b.m,{context,market,lp:value[j+1],balances});
          try {this.onBalances?.(b.m,balances(),slot);} catch (error) {log("skip",{m:b.m,reason:message(error)});}
        } catch (error) {this.loopAccounts.set(b.m,new Error(message(error)));}
      } catch (error) {for (const b of batch) this.loopAccounts.set(b.m,new Error(message(error)));}
    }
  }
  private loopAccount(key:PublicKey,minSlot:number) {
    const batch=this.loopAccounts.get(key.toBase58());
    if (batch instanceof Error) throw batch;
    return batch && batch.context.slot>=minSlot ? batch : undefined;
  }
  async loopMarket(key:PublicKey) {
    const m=key.toBase58(),head=this.poolContext(m),minSlot=Math.max(head.slot,this.confirmationSlot(m));
    const batch=this.loopAccount(key,minSlot);
    if (batch && batch.context.generation>=(head.lostAtGeneration ?? 0) && batch.context.hash===head.hash) return batch.market;
    return this.market(key,head,minSlot);
  }
  async loopLp(key:PublicKey) {
    const batch=this.loopAccount(key,this.confirmationSlot(key.toBase58()));
    return batch ? this.decode<LpPositionAccount>("lpPosition",batch.lp) : this.lp(key);
  }
  async loopBalances(key:PublicKey) {
    const batch=this.loopAccount(key,this.walletSlot());
    return batch ? batch.balances() : this.balances(key,this.walletSlot() || undefined);
  }
  async fundingSnapshot(keys:PublicKey[],destination?:PublicKey) {
    const {markets,positions}=await this.liquiditySnapshot(keys,destination ? [destination] : []);
    return {markets,lp:positions[0] ?? null};
  }
  async liquiditySnapshot(keys:PublicKey[],positionKeys=keys) {
    const accounts=[...keys,...positionKeys.map(k=>this.client.lpPosition(k,this.signer))];
    const contexts=keys.map(k=>this.poolContext(k.toBase58()));
    const reply=await this.rpc.getMultipleAccountsInfoAndContext(accounts,{commitment:"confirmed",
      minContextSlot:this.confirmationSlot(...keys.map(k=>k.toBase58()))});
    const infos=reply.value;
    if (infos.length!==accounts.length) throw new Error("Incomplete funding snapshot");
    const current=keys.map((key,i)=>{
      contexts[i].slot=reply.context.slot;
      const hash=poolHash(infos[i]?.data);contexts[i].hash=hash;
      return this.observePool(key.toBase58(),null,reply.context.slot,hash,contexts[i].generation);
    });
    const markets=keys.map((key,i)=>{
      const m=this.decode<MarketAccount>("market",infos[i]);
      if (!m || !m.authority.equals(this.signer) || !m.collateralMint.equals(this.client.collateralMint))
        throw new Error("Missing or mismatched funding market");
      this.contexts.set(m,contexts[i]);
      if (current[i]) this.onMarket?.(key.toBase58(),m,reply.context.slot);
      return m;
    });
    return {markets,positions:infos.slice(keys.length).map(info=>this.decode<LpPositionAccount>("lpPosition",info))};
  }
  async group(key: PublicKey, minContextSlot=this.confirmationSlot(key.toBase58())) {
    const g = minContextSlot ? await this.pinned<GroupMarketAccount>("groupMarket",key,minContextSlot) : await this.client.fetchGroup(key);
    if (g && !g.authority.equals(this.signer)) throw new Error("Group authority mismatch");
    return g;
  }
  async balances(m: PublicKey, minContextSlot = this.state.accounts[m.toBase58()]?.confirmedSlot) {
    if (this.onBalances) minContextSlot=Math.max(minContextSlot ?? 0,this.walletSlot());
    const mints = [this.client.yesMint(m), this.client.noMint(m), this.client.collateralMint];
    const atas = mints.map(mint => getAssociatedTokenAddressSync(mint,this.signer));
    const reply = await this.rpc.getMultipleAccountsInfoAndContext(atas,{commitment:"confirmed",minContextSlot});
    if (reply.value.length!==atas.length) throw new Error("Unexpected balance account count");
    const [yes,no,usdc] = reply.value.map((info,i) => this.tokenAmount(atas[i],mints[i],info));
    const balances={yes,no,usdc};
    this.onBalances?.(m.toBase58(),balances,reply.context.slot);
    return balances;
  }
  private tokenAmount(ata:PublicKey,mint:PublicKey,info:AccountInfo<Buffer>|null) {
    if (!info) return 0;
    const a=unpackAccount(ata,info);
    if (!a.mint.equals(mint) || !a.owner.equals(this.signer) || a.amount>BigInt(Number.MAX_SAFE_INTEGER))
      throw new Error("Unexpected token account");
    return Number(a.amount);
  }
  async freeCash() {
    const accounts=Object.values(this.state.accounts), mint=this.client.collateralMint;
    const ata=getAssociatedTokenAddressSync(mint,this.signer);
    const info=await this.rpc.getAccountInfo(ata,{commitment:"confirmed",
      minContextSlot:Math.max(0,...accounts.map(a=>a.confirmedSlot ?? 0))});
    if (!info) return 0;
    const balance=unpackAccount(ata,info);
    if (!balance.owner.equals(this.signer) || !balance.mint.equals(mint) || balance.amount>BigInt(Number.MAX_SAFE_INTEGER))
      throw new Error("Unexpected keeper collateral account");
    return Math.max(0,Number(balance.amount)-accounts.reduce((n,a)=>n+Math.max(0,a.pending?.cost ?? 0),0));
  }
  async refreshSol(report=false) {
    const minContextSlot=this.walletSlot();
    const request=++this.solRequest;
    let reply;
    try { reply=await this.rpc.getBalanceAndContext(this.signer,{commitment:"confirmed",minContextSlot}); }
    catch (error) {
      if (request===this.solRequest) {this.canSpend=false;this.solAt=0;this.solFailure=request;}
      throw error;
    }
    if ((reply.context.slot>this.solSlot || (reply.context.slot===this.solSlot && request>=this.solApplied)) && request>this.solFailure) {
      this.solApplied=request;this.solSlot=reply.context.slot;this.solAt=Date.now();this.canSpend=reply.value>=0.1*LAMPORTS_PER_SOL;
      if (report && reply.value<0.3*LAMPORTS_PER_SOL) log("low_sol",{sol:reply.value/LAMPORTS_PER_SOL});
    }
    return this.canSpend;
  }
  async claimFaucet(lowSol=false) {
    if (this.stopping || Date.now()<(this.state.faucet?.nextClaim ?? 0) || (!lowSol && await this.freeCash()>=this.c.faucetBelow)) return;
    if (this.c.dry) {log("dry_run",{action:"claim devnet faucet"});return;}
    const lastClaim=Date.now(), nextClaim=lastClaim+61*60_000;
    // Reserve the attempt before POST so a crash or unknown response cannot trigger an extra claim.
    let reserved=false;
    await this.update(s=>{
      if (lastClaim<(s.faucet?.nextClaim ?? 0)) return s;
      reserved=true;return {...s,faucet:{lastClaim,nextClaim}};
    });
    if (!reserved) return;
    const response=await requestFaucet(this.signer.toBase58());
    const retry=response.headers.get("retry-after");
    if (response.status===429 && retry) {
      const at=/^\d+$/.test(retry) ? Date.now()+Number(retry)*1000 : Date.parse(retry);
      if (Number.isFinite(at) && at>nextClaim) await this.update(s=>({...s,faucet:{lastClaim,nextClaim:at}}));
    }
    log("faucet_result",{host:"pm-amm-devnet.vercel.app",status:response.status,result:response.ok ? await response.text() : undefined,nextClaim:this.state.faucet?.nextClaim});
  }
  atas(m: PublicKey, dao = false) {
    const pairs = [this.client.yesMint(m),this.client.noMint(m),this.client.collateralMint].map(mint => ({mint,owner:this.signer}));
    if (dao) pairs.push({mint:this.client.collateralMint,owner:sdk.PROTOCOL_DAO});
    return pairs.map(({mint,owner}) => createAssociatedTokenAccountIdempotentInstruction(this.signer,
      getAssociatedTokenAddressSync(mint,owner,true),owner,mint));
  }
}
