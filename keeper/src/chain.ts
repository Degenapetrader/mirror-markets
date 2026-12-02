import { createRequire } from "node:module";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { Connection, ComputeBudgetProgram, Keypair, PublicKey, SendTransactionError, Transaction, type TransactionInstruction } from "@solana/web3.js";
import { getAssociatedTokenAddressSync, createAssociatedTokenAccountIdempotentInstruction, unpackAccount } from "@solana/spl-token";
import { createMemoInstruction } from "@solana/spl-memo";
import { devnet, root, type Config } from "./config.ts";
import { atomicJson, readJson } from "./registry.ts";
import { encodeMemo, type Action, type Mapping } from "./memo.ts";

const require = createRequire(import.meta.url);
// SDK 0.2.0's ESM build imports BN as a named export of the CommonJS Anchor package.
const sdk: typeof import("@pm-amm/sdk") = require("@pm-amm/sdk");
const anchor: typeof import("@anchor-lang/core") = require("@anchor-lang/core");
export const log = (event: string, fields: Record<string, unknown> = {}) =>
  console.log(JSON.stringify({ time: new Date().toISOString(), event, ...fields }));
export const message = (error: unknown) => error instanceof Error ? error.message : String(error);

type Pending = { signature: string; slot: number; lastValidBlockHeight: number; cost: number; align: number };
interface Account { exposure: number; alignedSpend: number; confirmedSlot?: number; pending?: Pending }
type Journal = { wallet: string; program: string; accounts: Record<string,Account> };
export function buildTransaction(signer: PublicKey, ixs: TransactionInstruction[], memos: (Action|Mapping)[]) {
  if (!memos.length) throw new Error("Missing transaction memo");
  return new Transaction({feePayer: signer}).add(ComputeBudgetProgram.setComputeUnitLimit({units:sdk.CU.HEAVY}),
    ...ixs, ...memos.map(m => createMemoInstruction(encodeMemo(m))));
}

export class Chain {
  c: Config;
  client: InstanceType<typeof sdk.PmAmmClient>;
  rpc: Connection;
  signer: PublicKey;
  stopping = false;
  private key: Keypair;
  private file: string;
  private state: Journal;
  private writes = Promise.resolve();
  constructor(c: Config, key: Keypair, file = join(root, "keeper", ".keeper-state.json")) {
    this.c = c; this.key = key; this.signer = key.publicKey; this.file = file;
    this.rpc = new Connection(c.rpc, {commitment:"confirmed", disableRetryOnRateLimit:true});
    this.client = sdk.PmAmmClient.readOnly(this.rpc, new PublicKey(c.program), new PublicKey(c.mint));
    this.state = {wallet: this.signer.toBase58(), program:c.program, accounts:{}};
  }
  async load() {
    if (new URL(this.c.rpc).origin !== devnet) {
      const [actual,expected] = await Promise.all([this.rpc.getGenesisHash(),new Connection(devnet).getGenesisHash()]);
      if (actual !== expected) throw new Error("RPC genesis hash differs from Solana devnet");
    }
    try {
      const state = await readJson<Journal>(this.file);
      if (state.wallet !== this.state.wallet || state.program !== this.c.program) throw new Error("Journal identity mismatch");
      this.state = state;
    } catch (e) { if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e; }
  }
  private save(m: string, update: (current: Account | undefined)=>Account) {
    const write = this.writes.then(async()=>{
      const next = {...this.state, accounts:{...this.state.accounts,[m]:update(this.state.accounts[m])}};
      if (!this.c.dry) await atomicJson(this.file,next);
      this.state = next;
    });
    this.writes = write.catch(()=>{});
    return write;
  }
  account(m: string): Account {
    const a = this.state.accounts[m];
    if (!a || ![a.exposure, a.alignedSpend].every(n => Number.isSafeInteger(n) && n >= 0))
      throw new Error("Missing or invalid keeper accounting for " + m);
    return a;
  }
  private finish(m: string, p: Pending, success: boolean, slot?: number) {
    return this.save(m,a=>{
      if (!a) throw new Error("Missing pending account");
      if (a.pending?.signature !== p.signature) return a;
      const {pending,...rest} = a;
      return {...rest,exposure: Math.max(0,a.exposure + (success ? p.cost : 0)),
        alignedSpend:a.alignedSpend + (success ? p.align : 0),
        ...(success && slot !== undefined ? {confirmedSlot:Math.max(a.confirmedSlot ?? 0,slot)} : {})};
    });
  }
  // Reconcile before reading positions or making a new decision, including after a crash.
  async ready(m: string) {
    const p = this.state.accounts[m]?.pending;
    if (!p) return;
    const lookup = () => this.rpc.getSignatureStatuses([p.signature],{searchTransactionHistory:true});
    let s = (await lookup()).value[0];
    if (!s) {
      const root = await this.rpc.getEpochInfo("finalized");
      if (root.blockHeight === undefined || root.blockHeight <= p.lastValidBlockHeight)
        throw new Error("Confirmation pending " + p.signature);
      const seen = await lookup();
      s = seen.value[0];
      if (!s && seen.context.slot >= root.absoluteSlot) {
        const pruned = await this.rpc.getFirstAvailableBlock() > p.slot;
        // Pruned history cannot prove a buy was dropped. Retain its gross debit, never an uncertain credit.
        await this.finish(m,p,pruned && p.cost > 0);
        if (pruned) log("pruned_confirmation",{m,signature:p.signature,reserved:Math.max(0,p.cost)});
        return;
      }
    }
    if (!s || !["confirmed","finalized"].includes(s.confirmationStatus ?? "")) throw new Error("Confirmation pending " + p.signature);
    await this.finish(m,p,!s.err,s.slot);
  }
  async send(memo: Action, ixs: TransactionInstruction[], options: {
    mapping?: Mapping; cost?: number; align?: number; validUntil?: number; beforeSubmit?: ()=>Promise<void>
  } = {}) {
    const m = memo.m, cost = options.cost ?? 0, align = options.align ?? 0;
    let original = this.state.accounts[m];
    const a = original ? this.account(m) : {exposure:0, alignedSpend:0};
    if (!this.c.dry && memo.k !== "create" && !this.state.accounts[m])
      throw new Error("Missing keeper accounting for " + m);
    if (a.pending) throw new Error("Previous transaction pending");
    if (!Number.isSafeInteger(cost) || !Number.isSafeInteger(align) || align < 0 ||
        (cost > 0 && a.exposure + cost > this.c.maxExposure) || (align > 0 && a.alignedSpend + align > this.c.alignMax) ||
        (memo.k === "trade" && cost > this.c.maxTrade)) throw new Error("Market capital cap");
    const tx = buildTransaction(this.signer, ixs, options.mapping ? [options.mapping,memo] : [memo]);
    log(this.c.dry ? "dry_run" : "decision", {memo, mapping:options.mapping, cost, align});
    if (this.c.dry) { await options.beforeSubmit?.(); return; }
    let previous = "";
    for (let attempt = 0; attempt < 2; attempt++) {
      if (this.stopping) throw new Error("Keeper stopping");
      const latest = await this.rpc.getLatestBlockhashAndContext("confirmed");
      const b = latest.value;
      if (b.blockhash === previous) throw new Error("Fresh retry blockhash unavailable");
      previous = b.blockhash;
      tx.recentBlockhash = b.blockhash;
      tx.sign(this.key);
      const bytes = tx.serialize();
      const signature = anchor.utils.bytes.bs58.encode(tx.signature!);
      const pending = {signature, slot:latest.context.slot, lastValidBlockHeight:b.lastValidBlockHeight, cost, align};
      await this.save(m,current=>{
        if (current !== original) throw new Error("Market journal changed during decision");
        return {...a,pending};
      });
      try {
        await options.beforeSubmit?.();
        if (options.validUntil !== undefined && Date.now() >= options.validUntil)
          throw new Error("Trade decision expired before submission");
      } catch (e) {
        await this.finish(m,pending,false); // The signed bytes have never been submitted.
        throw e;
      }
      let confirmed;
      try {
        await this.rpc.sendRawTransaction(bytes, {maxRetries:0, preflightCommitment:"confirmed"});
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
            } catch (e) { log("confirmation_rpc_error",{signature,reason:message(e)}); }
            try {
              const height = await Promise.race([timeout,this.rpc.getBlockHeight("confirmed")]);
              if (height === null || height > b.lastValidBlockHeight) break;
            } catch (e) { log("confirmation_rpc_error",{signature,reason:message(e)}); }
            await sleep(Math.min(delay,Math.max(0,deadline-Date.now())));
            delay = Math.min(delay*2,4000);
          }
        } finally { clearTimeout(timer); }
        if (!confirmed) throw new Error("Confirmation pending " + signature);
      } catch (e) {
        // A timeout may have landed. Leave the signature reserved until the next chain read.
        if (!(e instanceof SendTransactionError && /^simulation failed/i.test(e.message))) throw e;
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
  async market(key: PublicKey) {
    const a = await this.client.fetchMarket(key);
    if (a && (!a.authority.equals(this.signer) || !a.collateralMint.equals(this.client.collateralMint)))
      throw new Error("Market authority or collateral mismatch");
    return a;
  }
  async group(key: PublicKey) {
    const g = await this.client.fetchGroup(key);
    if (g && !g.authority.equals(this.signer)) throw new Error("Group authority mismatch");
    return g;
  }
  async balances(m: PublicKey, minContextSlot = this.state.accounts[m.toBase58()]?.confirmedSlot) {
    const mints = [this.client.yesMint(m), this.client.noMint(m), this.client.collateralMint];
    const atas = mints.map(mint => getAssociatedTokenAddressSync(mint,this.signer));
    const infos = await this.rpc.getMultipleAccountsInfo(atas,{commitment:"confirmed",minContextSlot});
    const [yes,no,usdc] = infos.map((info,i) => {
      if (!info) return 0;
      const a = unpackAccount(atas[i],info);
      if (!a.mint.equals(mints[i]) || !a.owner.equals(this.signer) || a.amount > BigInt(Number.MAX_SAFE_INTEGER))
        throw new Error("Unexpected token account");
      return Number(a.amount);
    });
    return {yes,no,usdc};
  }
  atas(m: PublicKey, dao = false) {
    const pairs = [this.client.yesMint(m),this.client.noMint(m),this.client.collateralMint].map(mint => ({mint,owner:this.signer}));
    if (dao) pairs.push({mint:this.client.collateralMint,owner:sdk.PROTOCOL_DAO});
    return pairs.map(({mint,owner}) => createAssociatedTokenAccountIdempotentInstruction(this.signer,
      getAssociatedTokenAddressSync(mint,owner,true),owner,mint));
  }
}
