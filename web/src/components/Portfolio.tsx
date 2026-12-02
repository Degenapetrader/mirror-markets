import { useState } from "react";
import { PublicKey } from "@solana/web3.js";
import { mapAnchorError } from "@pm-amm/sdk";
import { explorer } from "../config";
import { pct, raw6, shortKey, usd } from "../lib/format";
import type { AppData, MarketView } from "../lib/useAppData";
import type { BurnerWallet } from "../lib/useBurnerWallet";
import { ExtLink } from "./ui";

interface Position {
  m: MarketView;
  side: "yes" | "no";
  raw: number;
}

function ClaimButton({ p, burner, data }: { p: Position; burner: BurnerWallet; data: AppData }) {
  const [state, setState] = useState<"idle" | "sending" | "done" | "error">("idle");
  const [sig, setSig] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  if (state === "done" && sig)
    return (
      <span className="claimed">
        Claimed <ExtLink href={explorer.tx(sig)}>Transaction</ExtLink>
      </span>
    );
  return (
    <span className="claim">
      <button
        className="btn btn-small btn-yes"
        disabled={state === "sending" || !burner.client}
        onClick={async () => {
          if (!burner.client) return;
          setState("sending");
          setErr(null);
          try {
            const s = await burner.client.send.claimWinnings(new PublicKey(p.m.pubkey));
            setSig(s);
            setState("done");
            void data.refreshAfterTrade(p.m.pubkey);
          } catch (e) {
            const mapped = mapAnchorError(e);
            setErr(mapped?.msg ?? mapped?.name ?? (e instanceof Error ? e.message : String(e)));
            setState("error");
          }
        }}
      >
        {state === "sending" ? "Claiming…" : `Claim ${raw6(p.raw)} mUSDC`}
      </button>
      {err && (
        <span className="trade-error" role="alert">
          {err}
        </span>
      )}
    </span>
  );
}

export function Portfolio({ data, burner }: { data: AppData; burner: BurnerWallet }) {
  const w = data.wallet;
  const positions: Position[] = [];
  if (w)
    for (const m of data.markets) {
      const t = w.tokens.get(m.pubkey);
      if (!t) continue;
      if (t.yes > 0) positions.push({ m, side: "yes", raw: t.yes });
      if (t.no > 0) positions.push({ m, side: "no", raw: t.no });
    }
  const usdc = w?.usdc ?? burner.balances?.usdc ?? null;
  const sol = w?.sol ?? burner.balances?.sol ?? null;
  const openValue = positions.reduce((s, p) => {
    if (p.m.status === "settled") return s + (p.m.winner === p.side ? p.raw / 1e6 : 0);
    const price = p.side === "yes" ? p.m.pool : 1 - p.m.pool;
    return s + (p.raw / 1e6) * price;
  }, 0);

  return (
    <section className="panel portfolio" id="portfolio" aria-labelledby="pf-h">
      <div className="panel-head">
        <h2 id="pf-h">Your portfolio</h2>
        {burner.publicKey && (
          <ExtLink href={explorer.account(burner.publicKey.toBase58())}>
            Wallet {shortKey(burner.publicKey.toBase58())}
          </ExtLink>
        )}
      </div>
      <dl className="pf-figs">
        <div>
          <dt>Cash</dt>
          <dd className="num">{usdc == null ? "—" : `${usd(usdc)} mUSDC`}</dd>
        </div>
        <div>
          <dt>Positions at pool prices</dt>
          <dd className="num">{`${usd(openValue)} mUSDC`}</dd>
        </div>
        <div>
          <dt>Network fees balance</dt>
          <dd className="num">{sol == null ? "—" : `${sol.toFixed(4)} SOL`}</dd>
        </div>
      </dl>
      {positions.length === 0 ? (
        <p className="empty-small">
          No positions yet. Buy Yes or No on any market and it shows up here; winning shares pay 1 mUSDC each once the
          keeper settles the market.
        </p>
      ) : (
        <div className="table-wrap">
          <table className="pf-table">
            <thead>
              <tr>
                <th scope="col">Market</th>
                <th scope="col">Side</th>
                <th scope="col" className="num-cell">
                  Shares
                </th>
                <th scope="col" className="num-cell">
                  Price
                </th>
                <th scope="col" className="num-cell">
                  Value
                </th>
                <th scope="col">
                  <span className="sr-only">Action</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {positions.map((p) => {
                const settled = p.m.status === "settled";
                const won = settled && p.m.winner === p.side;
                const price = settled ? (won ? 1 : 0) : p.side === "yes" ? p.m.pool : 1 - p.m.pool;
                return (
                  <tr key={`${p.m.pubkey}-${p.side}`}>
                    <th scope="row">
                      <a href={`#/m/${p.m.pubkey}`}>{p.m.group && p.m.label ? `${p.m.label}: ${p.m.name}` : p.m.name}</a>
                    </th>
                    <td>
                      <span className={`side-tag side-${p.side}`}>{p.side === "yes" ? p.m.yesName : p.m.noName}</span>
                    </td>
                    <td className="num-cell num">{raw6(p.raw)}</td>
                    <td className="num-cell num">{pct(price)}</td>
                    <td className="num-cell num">{usd((p.raw / 1e6) * price)}</td>
                    <td className="pf-action">
                      {won ? (
                        <ClaimButton p={p} burner={burner} data={data} />
                      ) : settled ? (
                        <span className="muted">Lost</span>
                      ) : p.m.tradable ? (
                        <a className="btn btn-small btn-ghost" href={`#/m/${p.m.pubkey}`}>
                          Sell
                        </a>
                      ) : (
                        <span className="muted">Awaiting result</span>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
      <p className="fine">
        This wallet was created in your browser and funded with devnet test money. Anyone with access to this browser
        can use it; it holds nothing of real value.
      </p>
    </section>
  );
}
