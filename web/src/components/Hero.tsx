import { useEffect, useState } from "react";
import { pct } from "../lib/format";
import { PriceRail } from "./ui";

/** Example numbers for the one-line demo; not live data. */
const REF = 0.62;
const PUSHED = 0.71;

const CAPTIONS = [
  `Polymarket and the pool agree at ${pct(REF, 0)}.`,
  `Someone buys Yes: the pool jumps to ${pct(PUSHED, 0)}.`,
  `The keeper trades it back to Polymarket's ${pct(REF, 0)}.`,
];

function useReducedMotion() {
  const [reduced, setReduced] = useState(
    () => typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches,
  );
  useEffect(() => {
    if (typeof matchMedia !== "function") return;
    const q = matchMedia("(prefers-reduced-motion: reduce)");
    const f = () => setReduced(q.matches);
    q.addEventListener("change", f);
    return () => q.removeEventListener("change", f);
  }, []);
  return reduced;
}

function Demo() {
  const reduced = useReducedMotion();
  const [step, setStep] = useState(0);
  const [run, setRun] = useState(0);
  useEffect(() => {
    if (reduced) return;
    setStep(0);
    const a = setTimeout(() => setStep(1), 900);
    const b = setTimeout(() => setStep(2), 2900);
    return () => {
      clearTimeout(a);
      clearTimeout(b);
    };
  }, [reduced, run]);
  const pool = step === 1 ? PUSHED : REF;
  return (
    <figure className="demo">
      <PriceRail
        pool={pool}
        pm={REF}
        tone={step === 1 ? "wide" : "ok"}
        size="lg"
        label="Example: a trade pushes the pool from 62% to 71%, then the keeper trades it back to 62%."
      />
      <figcaption>
        <ol className="demo-steps">
          {CAPTIONS.map((c, i) => (
            <li key={c} className={reduced || i === step ? "on" : undefined}>
              {c}
            </li>
          ))}
        </ol>
        <span className="demo-foot">
          <span className="muted">Example numbers</span>
          {!reduced && (
            <button className="linkish" onClick={() => setRun((n) => n + 1)} disabled={step !== 2}>
              Replay
            </button>
          )}
        </span>
      </figcaption>
    </figure>
  );
}

export function Hero() {
  return (
    <section className="hero">
      <div className="hero-copy">
        <h1>Trade Polymarket's odds on Solana.</h1>
        <p className="lede">
          A keeper bot copies Polymarket markets onto Solana pools, holds each pool at Polymarket's live price, and
          settles it from Polymarket's result. You trade with test money from a wallet made for you in this browser:
          no extension, no sign-up.
        </p>
        <div className="hero-actions">
          <a className="btn" href="#markets">
            See the markets
          </a>
          <a className="btn btn-ghost" href="#how">
            How it works
          </a>
        </div>
      </div>
      <Demo />
    </section>
  );
}
