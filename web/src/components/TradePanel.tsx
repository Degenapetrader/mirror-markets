import { useEffect, useMemo, useState } from "react";
import { PublicKey } from "@solana/web3.js";
import { mapAnchorError } from "@pm-amm/sdk";
import { SLIPPAGE_BPS, SWAP_FEE_BPS, explorer } from "../config";
import { gapPts, pct, pts, raw6, usd } from "../lib/format";
import { minOutput, quoteSwap, type QuoteDirection, type SwapQuote } from "../lib/pmMath";
import type { BurnerWallet } from "../lib/useBurnerWallet";
import type { MarketView } from "../lib/useAppData";
import type { WalletSnapshot } from "../lib/chain";
import { ExtLink } from "./ui";

export interface TradeResult {
  sig: string;
  at: number;
  text: string;
  poolBefore: number;
  poolAfter: number;
}

type Mode = "buy" | "sell";
type Side = "yes" | "no";

const PRESETS = [5, 10, 25, 50];

function direction(mode: Mode, side: Side): QuoteDirection {
  if (mode === "buy") return side === "yes" ? "usdcToYes" : "usdcToNo";
  return side === "yes" ? "yesToUsdc" : "noToUsdc";
}

function errorText(e: unknown): string {
  const mapped = mapAnchorError(e);
  const raw = e instanceof Error ? e.message : String(e);
  if (mapped && /slippage/i.test(mapped.name + (mapped.msg ?? "")))
    return "The price moved more than 1% after the quote, so the trade was stopped. Check the new quote and try again.";
  if (mapped) return mapped.msg ?? mapped.name;
  if (/insufficient (funds|lamports)|0x1\b/i.test(raw))
    return "Not enough balance for this trade and its network fee.";
  if (/429|too many requests/i.test(raw)) return "The public devnet RPC is busy. Wait a few seconds and try again.";
  if (/blockhash|expired|timeout|not confirmed/i.test(raw))
    return "The network didn't confirm the trade in time. Check your portfolio before trying again.";
  return raw.length > 180 ? `${raw.slice(0, 180)}…` : raw;
}

export function TradePanel({
  market,
  burner,
  wallet,
  onTraded,
}: {
  market: MarketView;
  burner: BurnerWallet;
  wallet: WalletSnapshot | null;
  onTraded: (r: TradeResult) => void;
}) {
  const [mode, setMode] = useState<Mode>("buy");
  const [side, setSide] = useState<Side>("yes");
  const [amount, setAmount] = useState("10");
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<TradeResult | null>(null);
  // Reserves decay with time: re-quote every 5 s.
  const [clock, setClock] = useState(() => Math.floor(Date.now() / 1000));
  useEffect(() => {
    const t = setInterval(() => setClock(Math.floor(Date.now() / 1000)), 5000);
    return () => clearInterval(t);
  }, []);

  const held = wallet?.tokens.get(market.pubkey) ?? { yes: 0, no: 0 };
  const heldRaw = side === "yes" ? held.yes : held.no;
  const usdcBal = wallet?.usdc ?? burner.balances?.usdc ?? 0;
  const solBal = wallet?.sol ?? burner.balances?.sol ?? 0;

  const amt = Number(amount);
  const rawIn = Number.isFinite(amt) && amt > 0 ? Math.floor(amt * 1e6) : 0;
  const dir = direction(mode, side);

  const quote: SwapQuote | null = useMemo(() => {
    if (!rawIn || !market.tradable) return null;
    try {
      const q = quoteSwap(market.account, dir, rawIn, clock);
      return q.out > 0 ? q : null;
    } catch {
      return null;
    }
  }, [market.account, market.tradable, dir, rawIn, clock]);
  const minOut = quote ? minOutput(quote, SLIPPAGE_BPS) : 0;

  let problem: string | null = null;
  if (!market.tradable) problem = "Trading is closed on this market.";
  else if (!burner.client || burner.status === "loading" || burner.status === "funding")
    problem =
      burner.sponsor.phase === "requesting"
        ? "Getting a little devnet SOL for network fees…"
        : "Your test wallet is still being set up.";
  else if (usdcBal === 0 && solBal === 0)
    problem = "Your test wallet isn't funded yet. Open the wallet menu (top right) to ask the faucet again.";
  else if (!rawIn) problem = mode === "buy" ? "Enter an amount of mUSDC." : "Enter a number of shares.";
  else if (mode === "buy" && amt > usdcBal) problem = `You have ${usd(usdcBal)} mUSDC.`;
  else if (mode === "sell" && rawIn > heldRaw) problem = `You hold ${raw6(heldRaw)} ${side === "yes" ? market.yesName : market.noName} shares.`;
  else if (solBal <= 0)
    problem = "Your test wallet has no devnet SOL for network fees yet. Open the wallet menu (top right) to top it up.";
  else if (!quote) problem = "No quote for this amount.";

  const sideWord = side === "yes" ? market.yesName : market.noName;
  const sidePrice = side === "yes" ? market.pool : 1 - market.pool;
  const gapAfter = quote ? gapPts(quote.priceAfter, market.pm) : null;
  const outcomeHint =
    market.yesName !== "Yes"
      ? `${market.yesName} shares pay 1 mUSDC each if the result is ${market.yesName}; ${market.noName} shares pay if it is ${market.noName}.`
      : market.label && market.label.toLowerCase() !== "yes" && market.label !== market.name
        ? `Yes pays 1 mUSDC per share if “${market.label}” happens; No pays if it doesn't.`
        : null;

  async function send() {
    if (!quote || !burner.client || problem) return;
    setSending(true);
    setError(null);
    setDone(null);
    try {
      const sig = await burner.client.send.swap(new PublicKey(market.pubkey), dir, rawIn, minOut);
      const text =
        mode === "buy"
          ? `Bought ${raw6(quote.out)} ${sideWord} shares for ${usd(amt)} mUSDC.`
          : `Sold ${usd(amt)} ${sideWord} shares for ${raw6(quote.out)} mUSDC.`;
      const r: TradeResult = {
        sig,
        at: Math.floor(Date.now() / 1000),
        text,
        poolBefore: market.pool,
        poolAfter: quote.priceAfter,
      };
      setDone(r);
      onTraded(r);
    } catch (e) {
      setError(errorText(e));
    } finally {
      setSending(false);
    }
  }

  const fee = quote ? quote.fee : 0;
  return (
    <section className="trade" aria-labelledby="trade-h">
      <h2 id="trade-h" className="sr-only">
        Trade
      </h2>
      <div className="seg" role="group" aria-label="Buy or sell">
        {(["buy", "sell"] as const).map((m) => (
          <button
            key={m}
            aria-pressed={mode === m}
            className={mode === m ? "on" : ""}
            onClick={() => {
              setMode(m);
              setError(null);
              setAmount(m === "buy" ? "10" : heldRaw > 0 ? String(Math.floor(heldRaw / 1e4) / 100) : "");
            }}
          >
            {m === "buy" ? "Buy" : "Sell"}
          </button>
        ))}
      </div>

      <div className="sides" role="group" aria-label="Outcome">
        {(["yes", "no"] as const).map((s) => (
          <button
            key={s}
            aria-pressed={side === s}
            className={`side side-${s} ${side === s ? "on" : ""}`}
            onClick={() => {
              setSide(s);
              setError(null);
              if (mode === "sell") {
                const h = s === "yes" ? held.yes : held.no;
                setAmount(h > 0 ? String(Math.floor(h / 1e4) / 100) : "");
              }
            }}
          >
            <span className="side-name">{s === "yes" ? market.yesName : market.noName}</span>
            <span className="num">{pct(s === "yes" ? market.pool : 1 - market.pool)}</span>
          </button>
        ))}
      </div>
      {outcomeHint && <p className="hint">{outcomeHint}</p>}
      {(market.status === "opening" || market.status === "aligning") && (
        <p className="hint">This market is still opening with little liquidity, so small trades move its price a lot.</p>
      )}

      <label className="amount">
        <span>{mode === "buy" ? "Amount (mUSDC)" : `${sideWord} shares to sell`}</span>
        <input
          inputMode="decimal"
          value={amount}
          onChange={(e) => setAmount(e.target.value.replace(",", "."))}
          aria-describedby="trade-balance"
        />
      </label>
      <div className="amount-row">
        {mode === "buy" ? (
          PRESETS.map((p) => (
            <button key={p} className="chip" onClick={() => setAmount(String(p))}>
              {p}
            </button>
          ))
        ) : (
          <button className="chip" disabled={heldRaw === 0} onClick={() => setAmount(String(heldRaw / 1e6))}>
            Max
          </button>
        )}
        <span id="trade-balance" className="balance num">
          {mode === "buy" ? `${usd(usdcBal)} mUSDC` : `${raw6(heldRaw)} held`}
        </span>
      </div>

      <dl className="quote" aria-live="polite">
        {mode === "buy" ? (
          <>
            <QRow k="You pay" v={`${usd(rawIn / 1e6)} mUSDC`} />
            <QRow k={`Fee (${SWAP_FEE_BPS / 100}%)`} v={quote ? `${raw6(fee)} mUSDC` : "—"} />
            <QRow k="You get" v={quote ? `${raw6(quote.out)} ${sideWord} shares` : "—"} strong />
            <QRow k="Average price" v={quote ? `${usd(rawIn / quote.out, 3)} mUSDC per share` : "—"} />
            <QRow k={`Pays if ${sideWord} wins`} v={quote ? `${raw6(quote.out)} mUSDC` : "—"} />
            <QRow k="Minimum accepted (1% slippage)" v={quote ? `${raw6(minOut)} shares` : "—"} />
          </>
        ) : (
          <>
            <QRow k="You sell" v={`${raw6(rawIn)} ${sideWord} shares`} />
            <QRow k={`Fee (${SWAP_FEE_BPS / 100}%)`} v={quote ? `${raw6(fee)} mUSDC` : "—"} />
            <QRow k="You get" v={quote ? `${raw6(quote.out)} mUSDC` : "—"} strong />
            <QRow k="Average price" v={quote ? `${usd(quote.out / rawIn, 3)} mUSDC per share` : "—"} />
            <QRow k="Minimum accepted (1% slippage)" v={quote ? `${raw6(minOut)} mUSDC` : "—"} />
          </>
        )}
        <QRow
          k="Pool price after"
          v={quote ? `${pct(market.pool)} › ${pct(quote.priceAfter)}` : "—"}
        />
        <QRow k="Gap to Polymarket after" v={gapAfter != null ? pts(gapAfter) : "—"} />
      </dl>

      <button
        className={`btn btn-block btn-${side}`}
        disabled={!!problem || sending}
        onClick={send}
        aria-describedby="trade-problem"
      >
        {sending
          ? "Sending…"
          : mode === "buy"
            ? `Buy ${sideWord} for ${rawIn ? usd(rawIn / 1e6) : "0.00"} mUSDC`
            : `Sell ${rawIn ? raw6(rawIn) : "0"} ${sideWord} shares`}
      </button>
      <p id="trade-problem" className="trade-note">
        {problem ?? `${sideWord} is at ${pct(sidePrice)} in the pool. Test money on Solana devnet.`}
      </p>
      {error && (
        <p className="trade-error" role="alert">
          {error}
        </p>
      )}
      {done && (
        <div className="trade-done" role="status">
          <p>
            <strong>{done.text}</strong> <ExtLink href={explorer.tx(done.sig)}>View transaction</ExtLink>
          </p>
        </div>
      )}
    </section>
  );
}

function QRow({ k, v, strong }: { k: string; v: string; strong?: boolean }) {
  return (
    <div className={strong ? "q-strong" : undefined}>
      <dt>{k}</dt>
      <dd className="num">{v}</dd>
    </div>
  );
}
