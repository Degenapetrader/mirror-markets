import { APP_NAME } from "../config";
import { ExtLink } from "./ui";

const STEPS: { title: string; body: string }[] = [
  {
    title: "Copy a market",
    body: "The keeper picks a market on Polymarket and opens a matching pool on Solana, starting at Polymarket's price.",
  },
  {
    title: "Watch the price",
    body: "It keeps reading Polymarket's live odds. Polymarket is only read: nothing is ever traded there.",
  },
  {
    title: "Pull the pool back",
    body: "When trades push the pool away and the gap is worth more than the 2% fee, the keeper trades it back. For events with several outcomes it keeps them adding up to 100%.",
  },
  {
    title: "Show its work",
    body: "Every keeper action is a Solana transaction with a memo that gives the reason. You see them live in the activity feed.",
  },
  {
    title: "Settle from the result",
    body: "When Polymarket publishes the result, the keeper settles the pool to match. Winning shares pay 1 mUSDC each; claim them from your portfolio.",
  },
];

export function HowItWorks() {
  return (
    <section className="panel how" id="how" aria-labelledby="how-h">
      <div className="panel-head">
        <h2 id="how-h">How {APP_NAME} works</h2>
      </div>

      <div className="flow" role="img" aria-label="Polymarket prices and results go to the keeper bot, which trades and settles the pm-AMM pool on Solana devnet, where you trade with your test wallet.">
        <div className="node">
          <strong>Polymarket</strong>
          <span>Live odds and results, read only</span>
        </div>
        <div className="edge">
          <span>prices, results</span>
        </div>
        <div className="node node-keeper">
          <strong>Keeper bot</strong>
          <span>Compares, trades, settles</span>
        </div>
        <div className="edge">
          <span>trades + memo</span>
        </div>
        <div className="node node-pool">
          <strong>pm-AMM pool</strong>
          <span>Solana devnet</span>
        </div>
        <div className="edge edge-back">
          <span>buy, sell, claim</span>
        </div>
        <div className="node">
          <strong>You</strong>
          <span>Test wallet in this browser</span>
        </div>
      </div>

      <ol className="steps">
        {STEPS.map((s) => (
          <li key={s.title}>
            <h3>{s.title}</h3>
            <p>{s.body}</p>
          </li>
        ))}
      </ol>

      <div className="credits">
        <p>
          Pools run on pm-AMM, the prediction-market AMM from{" "}
          <ExtLink href="https://www.paradigm.xyz/writing/pm-amm">Paradigm's pm-AMM paper</ExtLink>, as built for
          Solana by <ExtLink href="https://github.com/sparkfun-labs/pm-amm">sparkfun-labs/pm-amm</ExtLink>. The quote
          math and the test wallet come from the same project (MIT licence).
        </p>
        <p>
          <strong>Test money only.</strong> Everything here runs on Solana devnet with mock USDC (mUSDC), which has no
          value. Polymarket is only read; this site never trades on Polymarket and is not affiliated with it.
        </p>
      </div>
    </section>
  );
}
