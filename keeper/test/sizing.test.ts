import test from "node:test";
import assert from "node:assert/strict";
import { capitalPhi, phi, marketState, quoteSwap } from "../../shared/quote.ts";
import { sizeTrade } from "../src/sizing.ts";
const clock = 1000, scale = 2**48, l = 20e6;
const field = (n:number) => ({toNumber:()=>n});
const fixed = (n:number) => BigInt(Math.round(n*scale));
function market(z=0) {
  const y = l*(z*capitalPhi(z)+phi(z));
  return {endTs:field(clock+10000),lastAccrualTs:field(clock),lZero:fixed(l/100),reserveYes:fixed(y-l*z),
    reserveNo:fixed(y),resolved:false,winningSide:0};
}
const inv = {yes:0,no:0,usdc:150e6,exposure:100e6};
const limits = {paidGap:3,freeGap:.75,band:.5,maxTrade:25e6,maxExposure:150e6};
test("both USDC directions reach the band without crossing, including extreme reference prices",()=>{
  for (const ref of [.02,.17,.46,.54,.83,.98]) {
    const m = market(), t = sizeTrade(m,ref,inv,{...limits,maxTrade:50e6},clock).trade!;
    const s = Math.sign(ref-t.pool), target = ref-s*.005;
    assert.equal(t.direction,s>0?"usdcToYes":"usdcToNo");
    assert.ok(s*(target-t.quote.priceAfter)>=0); assert.ok(Math.abs(t.quote.priceAfter-target)<1e-6);
    assert.ok(s*(quoteSwap(m,t.direction,t.amountIn+1,clock).priceAfter-target)>0);
    assert.ok(t.minOutput>=Math.floor(t.quote.out*.99) && t.minOutput<=t.quote.out);
  }
});
test("inventory gets the fee-free direction including gaps below the paid threshold",()=>{
  for (const ref of [.48,.52,.1,.9]) {
    const t = sizeTrade(market(),ref,{...inv,yes:20000,no:20000,exposure:limits.maxExposure},limits,clock).trade!;
    assert.equal(t.direction,ref>.5?"noToYes":"yesToNo"); assert.ok(t.amountIn<=20000);
    assert.equal(t.quote.fee,0); assert.ok(Math.abs(ref-t.quote.priceAfter)<Math.abs(ref-t.pool));
  }
  assert.equal(sizeTrade(market(),.52,{...inv,yes:20000},limits,clock).trade,null);
});
test("cash, per trade, per market, alignment and face-value inventory caps bind",()=>{
  for (const [wallet,exposure,trade,expected] of [[15,0,90,15],[50,149999970,90,30],[50,0,17,17]]) {
    const t = sizeTrade(market(),.98,{...inv,usdc:wallet,exposure},{...limits,maxTrade:trade},clock).trade!;
    assert.equal(t.amountIn,expected);
  }
  assert.equal(sizeTrade(market(),.6,{...inv,no:1000},{...limits,maxTrade:20},clock).trade?.amountIn,20);
  const a = sizeTrade(market(),.52,{...inv,no:1000},limits,clock,100).trade!;
  assert.equal(a.direction,"usdcToYes"); assert.equal(a.amountIn,100);
  assert.equal(sizeTrade(market(),.98,inv,limits,clock,0).trade,null);
  assert.equal(sizeTrade(market(),.98,{...inv,exposure:150e6},limits,clock).trade,null);
});
test("exhausted paid alignment and low-SOL cash budgets permit inventory repricing in both directions",()=>{
  for (const ref of [.3,.7]) {
    const wallet={...inv,exposure:limits.maxExposure+1,yes:35000,no:35000};
    for (const [remaining,usdc] of [[0,1e6],[10e6,0]]) {
      const t=sizeTrade(market(),ref,{...wallet,usdc},{...limits,maxTrade:12000},clock,remaining).trade!;
      assert.equal(t.amountIn,12000);assert.equal(t.direction,ref>.5?"noToYes":"yesToNo");
      assert.equal(t.quote.fee,0);assert.ok(t.free);
    }
    assert.equal(sizeTrade(market(),ref,{...wallet,yes:0,no:0},limits,clock,0).trade,null);
  }
});
test("no trade below thresholds, inside band, at expiry or with unusable inputs",()=>{
  for (const r of [.50,.506,.494]) {
    const d = sizeTrade(market(),r,{...inv,yes:1e6,no:1e6},limits,clock);
    assert.equal(d.trade,null); assert.ok(d.reason);
  }
  for (const r of [.475,.525,NaN,-1,2]) assert.equal(sizeTrade(market(),r,inv,limits,clock).trade,null);
  for (const at of [clock+10000,clock+10001]) {
    const {lEff,x,y} = marketState(market(),at);
    assert.deepEqual([lEff,x,y],[0,0,0]);
  }
  assert.equal(sizeTrade(market(),.7,inv,limits,clock+9910).trade,null);
  assert.equal(sizeTrade({...market(),resolved:true},.7,inv,limits,clock).trade,null);
  assert.equal(sizeTrade(market(),.7,{...inv,usdc:NaN},limits,clock).trade,null);
});
test("an execution just across the reference fails its output floor in each direction",()=>{
  for (const ref of [.55,.45]) for (const free of [true,false]) {
    const holdings = {...inv,yes:free?25e6:0,no:free?25e6:0}, sign=ref>.5?1:-1;
    const t = sizeTrade(market(),ref,holdings,{...limits,band:.01},clock).trade!;
    let low=0,high=.5;
    for(let i=0;i<42;i++) {
      const mid=(low+high)/2;
      const q=quoteSwap(market(sign*mid),t.direction,t.amountIn,clock+90);
      if(sign*(q.priceAfter-ref)>0) high=mid; else low=mid;
    }
    const crossed=quoteSwap(market(sign*(high+.000001)),t.direction,t.amountIn,clock+90);
    assert.ok(crossed.out>=Math.floor(t.quote.out*.99)); assert.ok(crossed.out<t.minOutput);
  }
});
test("rounded crossing floor backs off the price-limited input in a thin pool",()=>{
  const depth=20, m={...market(),lZero:fixed(depth/100),reserveYes:fixed(depth*phi(0)),reserveNo:fixed(depth*phi(0))};
  for (const ref of [.75,.25]) {
    const sign=ref>.5?1:-1, t=sizeTrade(m,ref,inv,{...limits,band:0},clock).trade!;
    assert.equal(t.amountIn,7); assert.equal(t.quote.out,11); assert.equal(t.minOutput,11);
    const larger=quoteSwap(m,t.direction,8,clock+90);
    assert.ok(sign*(larger.priceAfter-ref)<0);
    assert.ok(t.minOutput>=Math.floor(t.quote.out*.99));
    assert.ok(sign*(quoteSwap(m,t.direction,t.amountIn,clock+90).priceAfter-ref)<0);
  }
});
test("positive elapsed time reconstructs in-range reserves from price even for an off-curve starting pair",()=>{
  const m=market(1), extra=fixed(5e6); m.reserveYes+=extra; m.reserveNo+=extra;
  const before=marketState(m,clock), after=marketState(m,clock+1);
  assert.ok(Math.abs(after.price-before.price)<1e-12);
  const z=(after.y-after.x)/after.lEff;
  assert.ok(Math.abs(after.y-after.lEff*(z*after.price+phi(z)))<1e-6);
  assert.ok(before.y-after.y>4.9e6);
});
test("accrual clamps both extreme prices and rebuilds on-curve reserves; zero depth has no quote",()=>{
  for (const z of [-5,5]) {
    const m=market(z), before=marketState(m,clock), after=marketState(m,clock+60);
    const bound=z<0?.0001:.9999;
    assert.ok(Math.abs(after.price-bound)<1e-12);
    assert.ok(Math.abs(before.price-bound)>1e-5);
    const u=(after.y-after.x)/after.lEff;
    assert.ok(Math.abs(after.y/after.lEff-(u*bound+phi(u)))<1e-12);
  }
  assert.throws(()=>quoteSwap({...market(),lZero:0n},"noToYes",100,clock),/zero effective liquidity/);
});
test("dust inventory falls through to an eligible paid buy",()=>{
  assert.equal(sizeTrade(market(),.8,{...inv,no:1},limits,clock).trade?.direction,"usdcToYes");
  assert.equal(sizeTrade(market(),.52,{...inv,no:1},limits,clock).trade,null);
});
test("rescaling idle pools preserves price and sizes against the current depth",()=>{
  for (const z of [-2.05,2.05]) {
    const m = market(z), old = marketState(m,clock), current = marketState(m,clock+7500);
    assert.equal(current.lEff,old.lEff/2); assert.ok(Math.abs(current.price-old.price)<1e-12);
    const ref = z>0?.91:.09, t = sizeTrade(m,ref,inv,limits,clock+7500).trade!;
    assert.ok(Math.abs(Math.abs(t.quote.priceAfter-ref)-.005)<1e-6);
  }
});
