import { capitalPhi, phi, marketState, quoteSwap, minOutput, type MarketLike } from "../../shared/quote.ts";
import type { Config } from "./config.ts";

type Limits = Pick<Config, "paidGap" | "freeGap" | "band" | "maxTrade" | "maxExposure">;
export interface Inventory { yes: number; no: number; usdc: number; exposure: number }
export function sizeTrade(m: MarketLike, ref: number, inv: Inventory, limits: Limits,
  now: number, alignRemaining?: number) {
  const none = (reason: string) => ({ trade: null, reason } as const);
  const pool = marketState(m, now);
  if (pool.expired || pool.resolved || !(pool.lEff > 0)) return none("inactive pool");
  if (!Number.isFinite(ref) || ref < 0 || ref > 1) return none("invalid reference");
  if (![...Object.values(inv), limits.maxTrade, limits.maxExposure, alignRemaining ?? 0]
      .every(n => Number.isSafeInteger(n) && n >= 0)) return none("invalid balance or cap");
  const depth = marketState(m,now+90).lEff;
  if (!(depth > 0)) return none("market expires within execution horizon");
  const sign = ref > pool.price ? 1 : -1;
  const gap = Math.abs(ref - pool.price) * 100;
  if (gap <= limits.band) return none("within target band");
  const inventory = sign > 0 ? inv.no : inv.yes;
  function candidate(free: boolean) {
    const direction = free ? (sign > 0 ? "noToYes" : "yesToNo") : (sign > 0 ? "usdcToYes" : "usdcToNo");
    // Outcome tokens are capped at face value. Recycling inventory deploys no new collateral.
    const available = free ? inventory : Math.min(inv.usdc, limits.maxExposure - inv.exposure);
    let hi = Math.min(limits.maxTrade, available);
    if (!free && alignRemaining!==undefined) hi=Math.min(hi,alignRemaining);
    if (hi < 1 || (!free && inv.exposure > limits.maxExposure)) return none("inventory or cap exhausted");
    let lo = 0;
    const target = ref - sign * limits.band / 100;
    while (lo < hi) {
      const mid = lo + Math.ceil((hi - lo) / 2);
      const q = quoteSwap(m, direction, mid, now);
      if (sign * (q.priceAfter - target) <= 0 && sign*(quoteSwap(m,direction,mid,now+90).priceAfter-ref)<0) lo = mid;
      else hi = mid - 1;
    }
    if (!lo) return none("below raw-unit precision");
    function floors(amount:number) {
      const quote = quoteSwap(m, direction, amount, now);
      // For this fixed input, solve the two curve states whose ending YES (or NO) price is ref.
      // A worse starting price delivers less output. Round upward to reject that execution.
      const p = sign > 0 ? ref : 1-ref;
      let boundary = 0;
      if (p < capitalPhi(6)) {
        const inverse = (value: (z:number)=>number, target:number) => {
          let low = -6, high = 6;
          for (let i=0;i<52;i++) {
            const z = (low+high)/2;
            if (value(z)<target) low=z; else high=z;
          }
          return (low+high)/2;
        };
        const reserve = (z:number) => depth*(z*capitalPhi(z)+phi(z));
        const finish = inverse(capitalPhi,p), net = amount-quote.fee;
        const begin = inverse(reserve,reserve(finish)-net);
        if (reserve(finish)-net <= reserve(-6)) return {quote, minimum:Infinity};
        boundary = Math.floor(depth*(finish-begin) - (free ? net : 0)) + 1;
      }
      return {quote, minimum:Math.max(minOutput(quote),boundary)};
    }
    let {quote,minimum}=floors(lo);
    if (minimum>quote.out) {
      hi=lo-1; lo=0;
      while (lo<hi) {
        const mid=lo+Math.ceil((hi-lo)/2), q=floors(mid);
        if (q.minimum<=q.quote.out) lo=mid; else hi=mid-1;
      }
      if (!lo) return none("no executable improvement");
      ({quote,minimum}=floors(lo));
    }
    if (!minOutput(quote) || minimum > quote.out || !(sign * (quote.priceAfter - pool.price) > 0)) return none("no executable improvement");
    return { reason: free ? "reprice with fee-free inventory" : "buy underpriced outcome with mUSDC",
      trade: { direction, amountIn: lo, minOutput: minimum, quote, pool: pool.price, free } } as const;
  }
  if (alignRemaining!==undefined && (alignRemaining===0 || inv.usdc===0) && inventory>0) return candidate(true);
  if (alignRemaining === undefined && inventory > 0 && gap >= limits.freeGap) {
    const swap = candidate(true);
    if (swap.trade || gap < limits.paidGap) return swap;
  }
  if (alignRemaining === undefined && gap < limits.paidGap) return none("below trade threshold");
  return candidate(false);
}
