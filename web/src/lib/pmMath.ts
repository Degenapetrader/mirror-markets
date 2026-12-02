/**
 * Exact pm-AMM swap quotes (all directions, 2% fee included) and market state
 * accrued to now.
 *
 * Copied from sparkfun-labs/pm-amm upstream PR #7 (packages/sdk/src/math.ts:
 * marketState, quoteSwap, minOutput and the curve helpers they use); source
 * snapshot ../../shared/pr7-math.reference.ts. Changes: unused helpers dropped;
 * `marketState` accrues like the program (accrual.rs: with time elapsed since
 * lastAccrualTs, both reserves are rebuilt from the price clamped to
 * 0.0001..0.9999 at the new effective liquidity; at and after expiry effective
 * liquidity and reserves are zero), as in ../../shared/quote.ts; `quoteSwap`
 * refuses a market with zero effective liquidity; `inversePhi` added.
 *
 * Float64, for display and minOutput sizing only; the program is the authority.
 *
 * MIT License
 *
 * Copyright (c) 2026 MattDgn
 *
 * Permission is hereby granted, free of charge, to any person obtaining a copy
 * of this software and associated documentation files (the "Software"), to deal
 * in the Software without restriction, including without limitation the rights
 * to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
 * copies of the Software, and to permit persons to whom the Software is
 * furnished to do so, subject to the following conditions:
 *
 * The above copyright notice and this permission notice shall be included in all
 * copies or substantial portions of the Software.
 *
 * THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
 * IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
 * FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
 * AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
 * LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
 * OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
 * SOFTWARE.
 */

/** Q64.64 (BN or bigint) to a JS number without losing the high bits. */
export function i80f48ToNumber(raw: { toString(): string } | bigint): number {
  const bn = typeof raw === "bigint" ? raw : BigInt(raw.toString());
  const SCALE = BigInt(1) << BigInt(48);
  const intPart = bn / SCALE;
  const fracPart = bn % SCALE;
  return Number(intPart) + Number(fracPart) / 2 ** 48;
}

/** Standard normal PDF */
export function phi(z: number): number {
  return Math.exp((-z * z) / 2) / Math.sqrt(2 * Math.PI);
}

/** Standard normal CDF (Abramowitz & Stegun approximation) */
export function capitalPhi(z: number): number {
  if (z < -8) return 0;
  if (z > 8) return 1;
  const a1 = 0.254829592,
    a2 = -0.284496736,
    a3 = 1.421413741;
  const a4 = -1.453152027,
    a5 = 1.061405429,
    p = 0.3275911;
  const sign = z < 0 ? -1 : 1;
  const x = Math.abs(z) / Math.SQRT2;
  const t = 1 / (1 + p * x);
  const erf = 1 - ((((a5 * t + a4) * t + a3) * t + a2) * t + a1) * t * Math.exp(-x * x);
  return 0.5 * (1 + sign * erf);
}

function findXFromY(yTarget: number, lEff: number): number {
  let lo = -6,
    hi = 6;
  for (let i = 0; i < 40; i++) {
    const mid = (lo + hi) / 2;
    const yMid = lEff * (mid * capitalPhi(mid) + phi(mid));
    if (yMid < yTarget) lo = mid;
    else hi = mid;
  }
  const u = (lo + hi) / 2;
  return lEff * (u * capitalPhi(u) + phi(u) - u);
}

function findYFromX(xTarget: number, lEff: number): number {
  let lo = -6,
    hi = 6;
  for (let i = 0; i < 40; i++) {
    const mid = (lo + hi) / 2;
    const xMid = lEff * (mid * capitalPhi(mid) + phi(mid) - mid);
    if (xMid > xTarget) lo = mid;
    else hi = mid;
  }
  const u = (lo + hi) / 2;
  return lEff * (u * capitalPhi(u) + phi(u));
}

/**
 * The market fields the quote math needs. Structural, so a decoded
 * `MarketAccount` (BN fields) or any `{ toNumber(), toString() }` works.
 */
export interface MarketLike {
  endTs: { toNumber(): number };
  lastAccrualTs: { toNumber(): number };
  lZero: { toString(): string } | bigint;
  reserveYes: { toString(): string } | bigint;
  reserveNo: { toString(): string } | bigint;
  resolved: boolean;
  winningSide: number;
}

export interface MarketState {
  /** YES / NO reserves accrued to `now` (raw 6-dp units; zero at expiry). */
  x: number;
  y: number;
  lEff: number;
  /** YES price in [0, 1]; 1 or 0 once resolved. */
  price: number;
  secondsLeft: number;
  expired: boolean;
  resolved: boolean;
  /** From `Market.winningSide`: 0 = unresolved, 1 = YES, 2 = NO. */
  winner: "yes" | "no" | null;
}

const nowSecs = () => Math.floor(Date.now() / 1000);

/** Inverse standard normal CDF by bisection (accurate to ~1e-15 on 0.0001..0.9999). */
export function inversePhi(price: number): number {
  let lo = -6,
    hi = 6;
  for (let i = 0; i < 52; i++) {
    const z = (lo + hi) / 2;
    if (capitalPhi(z) < price) lo = z;
    else hi = z;
  }
  return (lo + hi) / 2;
}

/** pm_math::PRICE_LOWER_BOUND / PRICE_UPPER_BOUND */
const PRICE_MIN = 0.0001;
const PRICE_MAX = 0.9999;

/**
 * A market's state as the program sees it at `now`.
 *
 * Stored reserves date from `lastAccrualTs`, and every swap accrues first
 * (L_eff = L_0·√(T−t) shrinks). Like accrual.rs, when time has passed since
 * the last accrual both reserves are rebuilt from the stored price (clamped to
 * 0.0001..0.9999) at the new L_eff; at and after expiry L_eff and the reserves
 * are zero.
 */
export function marketState(m: MarketLike, now = nowSecs()): MarketState {
  const endTs = m.endTs.toNumber();
  const lastTs = m.lastAccrualTs.toNumber();
  const lZero = i80f48ToNumber(m.lZero);
  const secondsLeft = Math.max(endTs - now, 0);
  const lEff = lZero * Math.sqrt(secondsLeft);
  const lLast = lZero * Math.sqrt(Math.max(endTs - lastTs, 1));
  const scale = lLast > 0 ? lEff / lLast : 0;
  const storedX = i80f48ToNumber(m.reserveYes);
  const storedY = i80f48ToNumber(m.reserveNo);
  const storedPrice = lLast > 0 ? capitalPhi((storedY - storedX) / lLast) : 0.5;
  let x = storedX * scale;
  let y = storedY * scale;
  if (lEff > 0 && !m.resolved && now > lastTs) {
    const p = Math.max(PRICE_MIN, Math.min(PRICE_MAX, storedPrice));
    const z = inversePhi(p);
    y = lEff * (z * p + phi(z));
    x = y - lEff * z;
  }
  const winner = m.winningSide === 1 ? "yes" : m.winningSide === 2 ? "no" : null;
  // Display price: from the reserves while there is liquidity; the last pool price once expired.
  const price = winner ? (winner === "yes" ? 1 : 0) : lEff > 0 ? capitalPhi((y - x) / lEff) : storedPrice;
  return {
    x,
    y,
    lEff,
    price,
    secondsLeft,
    expired: secondsLeft === 0,
    resolved: m.resolved,
    winner,
  };
}

export type QuoteDirection =
  | "usdcToYes"
  | "usdcToNo"
  | "yesToUsdc"
  | "noToUsdc"
  | "yesToNo"
  | "noToYes";

const SWAP_FEE_BPS_MATH = 200; // mirrors constants.SWAP_FEE_BPS
const Z_CLAMP = 5.9; // the program clamps the sell-side z to ±5.9

/** Gross curve output for `dIn` raw units, mirroring `pm_math::compute_swap_output`. */
function curveOutput(s: MarketState, dir: QuoteDirection, dIn: number): number {
  const { x, y, lEff: L } = s;
  const base = (u: number) => u * capitalPhi(u) + phi(u);
  const clampZ = (z: number) => Math.max(-Z_CLAMP, Math.min(Z_CLAMP, z));
  switch (dir) {
    case "usdcToYes":
      return dIn + (x - findXFromY(y + dIn, L));
    case "usdcToNo":
      return dIn + (y - findYFromX(x + dIn, L));
    case "yesToUsdc":
      return y - L * base(clampZ((y - x - dIn) / L));
    case "noToUsdc": {
      const z = clampZ((y - x + dIn) / L);
      return x - L * (base(z) - z);
    }
    case "yesToNo":
      return y - findYFromX(x + dIn, L);
    case "noToYes":
      return x - findXFromY(y + dIn, L);
  }
}

export interface SwapQuote {
  /** What the user receives, raw 6-dp units (net of the 2% fee). */
  out: number;
  /** Fee charged on the USDC leg, raw units (0 for YES<->NO). */
  fee: number;
  /** out / amountIn. */
  avgPrice: number;
  /** YES price after the swap. */
  priceAfter: number;
}

/**
 * Exact quote for `send.swap(market, direction, amountIn, minOutput)`, in any of
 * the 6 directions, 2% USDC-leg fee included. `amountIn` in raw 6-dp units.
 */
export function quoteSwap(
  m: MarketLike,
  direction: QuoteDirection,
  amountIn: number,
  now = nowSecs(),
): SwapQuote {
  const s = marketState(m, now);
  if (s.resolved || s.expired) throw new Error("market is resolved or expired: no swaps");
  if (!(s.lEff > 0)) throw new Error("zero effective liquidity: no swaps");
  const usdcIn = direction === "usdcToYes" || direction === "usdcToNo";
  const usdcOut = direction === "yesToUsdc" || direction === "noToUsdc";
  const feeIn = usdcIn ? Math.floor((amountIn * SWAP_FEE_BPS_MATH) / 10_000) : 0;
  const dIn = amountIn - feeIn;
  const gross = Math.max(Math.floor(curveOutput(s, direction, dIn)), 0);
  const feeOut = usdcOut ? Math.floor((gross * SWAP_FEE_BPS_MATH) / 10_000) : 0;
  const out = gross - feeOut;
  const [xAfter, yAfter] = (() => {
    switch (direction) {
      case "usdcToYes":
      case "noToYes":
        return [findXFromY(s.y + dIn, s.lEff), s.y + dIn];
      case "usdcToNo":
      case "yesToNo":
        return [s.x + dIn, findYFromX(s.x + dIn, s.lEff)];
      case "yesToUsdc":
      case "noToUsdc": {
        const d = direction === "yesToUsdc" ? -dIn : dIn;
        const z = Math.max(-Z_CLAMP, Math.min(Z_CLAMP, (s.y - s.x + d) / s.lEff));
        return [0, z * s.lEff]; // only (y - x) matters for the price
      }
    }
  })();
  const priceAfter = capitalPhi((yAfter - xAfter) / s.lEff);
  return { out, fee: feeIn + feeOut, avgPrice: amountIn > 0 ? out / amountIn : 0, priceAfter };
}

/** `minOutput` for a swap with `slippageBps` tolerance (default 1%). */
export function minOutput(quote: SwapQuote, slippageBps = 100): number {
  return Math.floor((quote.out * (10_000 - slippageBps)) / 10_000);
}
