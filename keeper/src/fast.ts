import WebSocket from "ws";
import { PublicKey, type TransactionInstruction } from "@solana/web3.js";
import type { MarketAccount } from "@pm-amm/sdk";
import { Chain, log, message, poolHash } from "./chain.ts";
import { action } from "./memo.ts";
import { Polymarket } from "./polymarket.ts";
import type { Registry } from "./registry.ts";
import { sizeTrade } from "./sizing.ts";

type Notice={slot:number;at:number;hash:string;pool:MarketAccount};
type Tracked={key:PublicKey;atas:TransactionInstruction[];slot:number;hash?:string;latest?:Notice;replay?:Pick<Notice,"slot"|"at"|"hash">;
  openAt?:number;skipAt?:number;queued?:boolean;preparing?:Notice;discarded?:boolean;subscription:"waiting"|"active"|"rejected";eligibleAfter:number;
  inventory?:{yes:number;no:number;at:number;slot:number}};

export class FastPath {
  private ch:Chain;
  private pm:Polymarket;
  private registry:Registry;
  private tracked=new Map<string,Tracked>();
  private socket?:WebSocket;
  private reconnect?:NodeJS.Timeout;
  private timer?:NodeJS.Timeout;
  private backoff=1000;
  private refreshing=false;
  private reconciling=new Set<string>();
  private hash?:{at:number;value:Awaited<ReturnType<Chain["rpc"]["getLatestBlockhashAndContext"]>>};
  private cash?:{usdc:number;slot:number;at:number};
  constructor(ch:Chain,pm:Polymarket,registry:Registry) {
    this.ch=ch;this.pm=pm;this.registry=registry;
  }
  start() {
    const ch=this.ch;
    if (!ch.c.wsAllowed) {log("fast_disabled",{host:new URL(ch.c.ws).host});return;}
    if (!ch.devnetVerified) throw new Error("Push feed requires verified devnet genesis");
    this.pm.onSource=(slug,source)=>{
      for (const e of this.registry.entries) if (e.g===null && (e.pm.slug===slug || e.pm.cond===source?.cond))
        this.source(e.m,!!source && !source.closed && slug===e.pm.slug && source.slug===e.pm.slug &&
          source.token===e.pm.token && source.cond===e.pm.cond);
    };
    ch.onBalances=(m,b,slot)=>{
      const at=Date.now(), track=this.tracked.get(m);
      if (track && slot>=(track.inventory?.slot ?? 0)) track.inventory={yes:b.yes,no:b.no,at,slot};
      if (slot>=(this.cash?.slot ?? 0)) this.cash={usdc:b.usdc,at,slot};
      if (ch.solSlot>=ch.walletSlot()) for (const id of this.tracked.keys()) this.resume(id);
    };
    ch.onUnlock=m=>{
      const t=this.tracked.get(m);
      if (!t) return;
      if (t.discarded) {t.discarded=false;return;}
      if (ch.fastPending().includes(m)) this.reconcile(m);
      else this.resume(m);
    };
    ch.onDiscard=m=>{const t=this.tracked.get(m);if (t?.latest) {t.queued=true;t.discarded=true;}};
    ch.onCashReleased=()=>{for (const id of this.tracked.keys()) this.resume(id);};
    ch.onMarket=(m,pool,slot)=>{
      const t=this.tracked.get(m),trigger=t?.replay ??
        (t && (t.queued || (t.preparing===t.latest && slot>t.slot)) ? t.latest : undefined);
      if (!t || !trigger || t.subscription!=="active" || this.socket?.readyState!==WebSocket.OPEN ||
          slot<trigger.slot || trigger.slot<=t.eligibleAfter) return;
      const head=ch.poolContext(m);
      if (slot!==head.slot) return;
      t.replay=undefined;
      if (trigger.hash!==head.hash || !pool.group.equals(PublicKey.default)) {t.latest=undefined;t.queued=false;return;}
      t.slot=slot;t.hash=trigger.hash;t.latest={...trigger,pool};t.queued=true;
      this.resume(m);
    };
    ch.onFinished=(m,slot)=>{
      const t=this.tracked.get(m);
      if (t) {
        t.eligibleAfter=Math.max(t.eligibleAfter,slot);
        if (t.replay && t.replay.slot<=t.eligibleAfter) {t.replay=undefined;t.queued=false;}
        if (t.latest && t.latest.slot<=t.eligibleAfter) {t.latest=undefined;t.queued=false;}
      }
      if (t?.latest) t.queued=true;
      void Promise.all([ch.balances(new PublicKey(m),slot),ch.refreshSol()]).then(()=>{
        for (const id of this.tracked.keys()) this.resume(id);
      })
        .catch(e=>this.skip(m,message(e)));
    };
    this.registry.onChange=()=>this.sync();
    this.sync(); void this.refresh();
    this.timer=setInterval(()=>{void this.refresh();},2000);
  }
  private async refresh() {
    for (const m of this.ch.fastPending()) if (this.tracked.has(m)) this.reconcile(m);
    for (const [m,t] of this.tracked) if (t.queued && this.ch.account(m).pending) this.reconcile(m);
    if (this.refreshing || this.ch.stopping) return;
    this.refreshing=true;
    try {
      const value=await this.ch.rpc.getLatestBlockhashAndContext("confirmed");
      this.hash={value,at:Date.now()};
      for (const m of this.tracked.keys()) this.resume(m);
    } catch (error) { for (const m of this.tracked.keys()) this.skip(m,message(error)); }
    finally {this.refreshing=false;}
  }
  private reconcile(m:string) {
    if (this.ch.sending.has(m) || this.reconciling.has(m) || this.ch.stopping) return;
    this.reconciling.add(m);
    void this.ch.ready(m).catch(e=>this.skip(m,message(e))).finally(()=>this.reconciling.delete(m));
  }
  private resume(m:string) {
    const t=this.tracked.get(m);
    if (t?.queued && t.latest && this.socket?.readyState===WebSocket.OPEN && t.subscription==="active" &&
        !this.ch.sending.has(m) && !this.ch.account(m).pending &&
        (t.inventory?.slot ?? -1)>=this.ch.confirmationSlot(m)) {
      t.queued=false; void this.decide(m,t,t.latest);
    }
  }
  source(m:string,open:boolean) {
    const t=this.tracked.get(m);
    if (t) {
      t.openAt=open ? Date.now() : undefined;
      if (open) this.resume(m);
    }
  }
  private skip(m:string,reason:string) {
    const t=this.tracked.get(m), at=Date.now();
    if (!t || (t.skipAt!==undefined && at-t.skipAt<30000)) return;
    t.skipAt=at; log("fast_skip",{m,reason});
  }
  private sync() {
    const entries=this.registry.entries.filter(e=>e.status==="tracking" && e.g===null);
    let changed=false;
    for (const [m,t] of this.tracked) if (!entries.some(e=>e.m===m)) {this.ch.resetPool(m,t.subscription==="active");this.tracked.delete(m);changed=true;}
    for (const e of entries) if (!this.tracked.has(e.m)) {
      try {
        const key=new PublicKey(e.m);
        this.tracked.set(e.m,{key,atas:this.ch.atas(key,true),slot:-1,subscription:"waiting",eligibleAfter:this.ch.confirmationSlot(e.m)});
        changed=true;
      } catch { log("fast_skip",{m:e.m,reason:"invalid market key or token accounts"}); }
    }
    if (changed) {this.disconnect(); this.connect();}
  }
  private disconnect() {
    clearTimeout(this.reconnect);
    const ws=this.socket; this.socket=undefined; ws?.terminate();
    for (const [m,t] of this.tracked) this.resetSubscription(m,t);
  }
  private resetSubscription(m:string,t:Tracked) {
    this.ch.resetPool(m,t.subscription==="active");
    if (t.latest && (t.queued || t.preparing===t.latest)) {
      const {slot,hash,at}=t.latest;t.replay={slot,hash,at};
    }
    t.latest=undefined;t.queued=false;
    if (t.subscription!=="rejected") t.subscription="waiting";
  }
  private connect() {
    if (this.ch.stopping || !this.tracked.size) return;
    const ws=new WebSocket(this.ch.c.ws,{handshakeTimeout:20_000});
    this.socket=ws;
    const requests=new Map<number,{m:string;delay:number;ack:NodeJS.Timeout}>(),subscriptions=new Map<number,string>();
    const retries=new Set<NodeJS.Timeout>();
    let heartbeat:NodeJS.Timeout,missed=0,nextId=0;
    const subscribe=(m:string,delay:number)=>{
      if (ws!==this.socket || this.ch.stopping) return;
      const id=++nextId,ack=setTimeout(()=>ws.terminate(),10_000);
      requests.set(id,{m,delay,ack});
      ws.send(JSON.stringify({jsonrpc:"2.0",id,method:"accountSubscribe",params:[m,{commitment:"confirmed",encoding:"base64"}]}));
    };
    ws.on("pong",()=>{missed=0;});
    ws.on("open",()=>{
      if (ws!==this.socket) return;
      for (const [m,t] of this.tracked) if (t.subscription!=="rejected") subscribe(m,this.backoff);
      heartbeat=setInterval(()=>{if (missed>=2) ws.terminate();else {missed++;ws.ping();}},5000);
    });
    ws.on("message",data=>{
      if (ws!==this.socket) return;
      try {
        const msg=JSON.parse(data.toString());
        if (requests.has(msg.id)) {
          const {m,delay,ack}=requests.get(msg.id)!;requests.delete(msg.id);clearTimeout(ack);
          if (msg.error || !Number.isSafeInteger(msg.result)) {
            this.skip(m,new URL(this.ch.c.ws).host+(Number.isSafeInteger(msg.error?.code) ? " RPC "+msg.error.code : ""));
            if (msg.error && ![-32700,-32600,-32601,-32602].includes(msg.error.code)) {
              const retry=setTimeout(()=>{retries.delete(retry);subscribe(m,Math.min(30_000,delay*2));},delay);
              retries.add(retry);
            } else {
              const t=this.tracked.get(m)!;
              this.resetSubscription(m,t);t.subscription="rejected";t.replay=undefined;
            }
          } else {
            subscriptions.set(msg.result,m);
            const t=this.tracked.get(m)!;
            this.resetSubscription(m,t);t.subscription="active";
          }
          if (!requests.size && !retries.size) this.backoff=1000;
        } else if (msg.method==="accountNotification") {
          const m=subscriptions.get(msg.params.subscription);
          if (m) this.notice(m,msg.params.result);
        }
      } catch { /* An invalid frame cannot authorize a trade. */ }
    });
    ws.on("error",()=>ws.terminate());
    ws.on("close",()=>{
      for (const {ack} of requests.values()) clearTimeout(ack);
      for (const retry of retries) clearTimeout(retry);
      clearInterval(heartbeat);
      if (ws!==this.socket) return;
      this.socket=undefined;
      for (const [m,t] of this.tracked) {this.resetSubscription(m,t);this.skip(m,"push feed disconnected");}
      if (!this.ch.stopping) {
        this.reconnect=setTimeout(()=>this.connect(),this.backoff);
        this.backoff=Math.min(30_000,this.backoff*2);
      }
    });
  }
  private notice(m:string,result:{context:{slot:number};value:{owner:string;data:[string,string]}}) {
    const t=this.tracked.get(m)!, at=Date.now(),slot=result.context.slot;
    if (!Number.isSafeInteger(slot) || slot<0) {this.skip(m,"invalid slot");return;}
    try {
      if (result.value.owner!==this.ch.c.program || result.value.data[1]!=="base64") throw new Error("Unexpected market account owner or encoding");
      const data=Buffer.from(result.value.data[0],"base64"),hash=poolHash(data);
      const duplicate=slot===t.slot;
      const consistent=this.ch.observePool(m,null,slot,hash);
      if (slot<t.slot) {this.skip(m,"old slot");return;}
      if (!consistent || (duplicate && hash!==t.hash)) {
        t.hash=undefined;t.latest=undefined;t.replay=undefined;t.queued=false;
        this.skip(m,"conflicting account data at same slot");return;
      }
      if (slot<=t.eligibleAfter) {this.skip(m,"old slot");return;}
      if (duplicate && t.latest) {this.skip(m,"duplicate account update");return;}
      t.slot=slot;t.hash=hash;
      const pool=this.ch.client.program.coder.accounts.decode<MarketAccount>("market",data);
      const e=this.registry.entries.find(e=>e.m===m && e.status==="tracking" && e.g===null);
      if (!e || !pool.authority.equals(this.ch.signer) || !pool.collateralMint.equals(this.ch.client.collateralMint) ||
          !pool.group.equals(PublicKey.default)) throw new Error("Unexpected tracking market");
      this.ch.observePool(m,pool,slot,hash);
      const replay=t.replay?.hash===hash && t.replay.slot<=slot ? t.replay : undefined;
      t.replay=undefined;t.latest={...(replay ?? {slot,at,hash}),pool};
      if (!duplicate || replay) void this.decide(m,t,t.latest);
    } catch (error) {this.ch.observePool(m,null,slot);if (slot>=t.slot) {t.latest=undefined;t.queued=false;}this.skip(m,message(error));}
  }
  private fundedEvidenceFresh() {
    const slot=this.ch.walletSlot(),cutoff=Date.now()-this.ch.c.staleSecs*1000;
    return !!this.cash && this.cash.slot>=slot && this.cash.at>=cutoff && this.ch.solSlot>=slot && this.ch.solAt>=cutoff;
  }
  private availableCash(reserved=this.ch.reservedCash()) {
    return this.cash && this.ch.canSpend && this.fundedEvidenceFresh() ? Math.max(0,this.cash.usdc-reserved) : 0;
  }
  private async decide(m:string,t:Tracked,n:Notice) {
    const ch=this.ch,c=ch.c;
    try {
      if (ch.stopping || t.latest!==n || this.socket?.readyState!==WebSocket.OPEN) return;
      const budget=ch.account(m);
      if (ch.sending.has(m) || budget.pending) {t.queued=true;this.skip(m,"market transaction pending");return;}
      t.queued=false;
      const inv=t.inventory, hash=this.hash,confirmed=ch.confirmationSlot(m);
      if (!inv || inv.slot<confirmed || Date.now()-inv.at>c.staleSecs*1000) {
        t.queued=true;throw new Error("Inventory awaiting refresh");
      }
      if (!hash || Date.now()-hash.at>4000) {t.queued=true;throw new Error("Blockhash awaiting refresh");}
      const e=this.registry.entries.find(e=>e.m===m)!;
      const book=this.pm.cached(e.pm.token),target=book.mid;
      const quoteCheck=ch.quoteCheck(this.pm,[e],[book],[n.pool]);
      const check=()=>{
        if (Date.now()-hash.at>4000) {t.queued=true;throw new Error("Blockhash awaiting refresh");}
        if (t.latest!==n || this.socket?.readyState!==WebSocket.OPEN || ch.stopping ||
            n.slot<=t.eligibleAfter)
          throw new Error("Push snapshot superseded or expired");
        quoteCheck();
        if (!t.openAt || Date.now()-t.openAt>c.staleSecs*1000) {
          t.queued=true;
          throw new Error("Market source awaiting validation");
        }
        if (!this.registry.entries.some(r=>r.m===m && r.g===null && r.status==="tracking" && !r.statusMemo))
          throw new Error("Market no longer tracking");
      };
      check();
      const inventory={yes:inv.yes,no:inv.no,usdc:this.availableCash(),exposure:budget.exposure},at=Math.floor(Date.now()/1000);
      const {trade,reason}=sizeTrade(n.pool,target,inventory,c,at);
      if (!trade) {
        if (reason==="inventory or cap exhausted" && budget.exposure<c.maxExposure && !this.fundedEvidenceFresh()) t.queued=true;
        const unreserved=this.availableCash(0);
        if (unreserved>inventory.usdc && sizeTrade(n.pool,target,{...inventory,usdc:unreserved},c,at).trade) t.queued=true;
        this.skip(m,reason);return;
      }
      const decidedAt=Date.now();
      const memo=action("trade",m,reason,target,trade.pool,trade.quote.priceAfter);
      const cost=trade.free ? 0 : trade.amountIn;
      t.preparing=n;
      await ch.send(memo,[],{fast:{hash:hash.value,timing:{triggerSlot:n.slot,receivedAt:n.at,decidedAt},availableCash:()=>this.availableCash()},
        prepareSwap:async()=>{
          const ix=await ch.client.ix.swap({signer:ch.signer,creatorAuthority:ch.signer,market:t.key,
            direction:trade.direction,amountIn:trade.amountIn,minOutput:trade.minOutput});
          check();
          return {memo,ixs:[...t.atas,ix],cost,align:0,validUntil:Math.min(n.pool.endTs.toNumber()*1000,book.observedAt+c.staleSecs*1000)};
        },finalCheck:()=>{
          check();
          if (cost && !this.fundedEvidenceFresh()) throw new Error("Wallet cash awaiting refresh");
          const current=t.inventory,sellSide=target>trade.pool ? "no" : "yes";
          if (!current || Date.now()-current.at>c.staleSecs*1000 || current.slot<confirmed || ch.confirmationSlot(m)!==confirmed ||
              current[sellSide]!==inventory[sellSide] ||
              (cost && this.availableCash(ch.reservedCash()-(ch.account(m).pending?.cost ?? 0))!==inventory.usdc)) {
            t.queued=true;throw new Error("Inventory awaiting refresh");
          }
        }});
    } catch (error) {
      const reason=message(error);
      if (reason==="Waiting for fresh signing blockhash" || reason==="Contributing book changed before submission" ||
          reason==="Book awaiting validation" || reason==="stale or future price" ||
          (reason==="Wallet cash exhausted" && ch.reservedCash()>0) ||
          ((reason==="Wallet cash exhausted" || reason==="Wallet cash awaiting refresh" || reason==="SOL balance awaiting refresh") &&
            !this.fundedEvidenceFresh())) t.queued=true;
      this.skip(m,message(error));
    } finally {if (t.preparing===n) t.preparing=undefined;}
  }
  close() {
    clearInterval(this.timer);this.disconnect();
    this.pm.onSource=undefined;
    this.registry.onChange=undefined;this.ch.onUnlock=undefined;this.ch.onFinished=undefined;this.ch.onBalances=undefined;this.ch.onMarket=undefined;
    this.ch.onDiscard=undefined;this.ch.onCashReleased=undefined;
  }
}
