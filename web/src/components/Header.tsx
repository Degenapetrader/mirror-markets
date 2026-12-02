import { useEffect, useRef } from "react";
import { APP_NAME, explorer } from "../config";
import { shortKey, usd } from "../lib/format";
import type { WalletSnapshot } from "../lib/chain";
import type { BurnerWallet } from "../lib/useBurnerWallet";
import { LOW } from "../lib/burner";
import { ExtLink } from "./ui";

export function Mark() {
  return (
    <svg className="mark" viewBox="0 0 32 32" width="26" height="26" aria-hidden="true">
      <line x1="4" y1="16" x2="28" y2="16" className="mark-track" strokeWidth="2" strokeLinecap="round" />
      <line x1="11" y1="16" x2="20" y2="16" className="mark-tether" strokeWidth="3" strokeLinecap="round" />
      <circle cx="20" cy="16" r="5.5" fill="none" className="mark-pm" strokeWidth="2.5" />
      <circle cx="11" cy="16" r="4.2" className="mark-pool" />
    </svg>
  );
}

function WalletChip({ burner, wallet }: { burner: BurnerWallet; wallet: WalletSnapshot | null }) {
  const ref = useRef<HTMLDetailsElement>(null);
  // Close the popover on outside click / Escape.
  useEffect(() => {
    const close = (e: MouseEvent | KeyboardEvent) => {
      const d = ref.current;
      if (!d?.open) return;
      if (e instanceof KeyboardEvent ? e.key === "Escape" : !d.contains(e.target as Node)) d.open = false;
    };
    document.addEventListener("click", close);
    document.addEventListener("keydown", close);
    return () => {
      document.removeEventListener("click", close);
      document.removeEventListener("keydown", close);
    };
  }, []);

  const usdc = wallet?.usdc ?? burner.balances?.usdc ?? null;
  const sol = wallet?.sol ?? burner.balances?.sol ?? null;
  const { status } = burner;
  const hasCash = usdc != null && usdc > 0;
  const label = hasCash
    ? `${usd(usdc)} mUSDC`
    : status === "loading"
      ? "Creating wallet…"
      : status === "funding"
        ? "Funding wallet…"
        : status === "error"
          ? "Wallet not funded"
          : `${usd(usdc)} mUSDC`;
  const low = usdc != null && sol != null && (usdc < LOW.usdc || sol < LOW.sol);
  const settingUp = status === "loading" || status === "funding";
  const noFees = hasCash && !settingUp && sol != null && sol < LOW.sol;
  const cls = noFees ? "wallet-nofees" : status === "error" && hasCash ? "wallet-ready" : `wallet-${status}`;
  const fund = burner.lastFund;

  return (
    <details className={`wallet ${cls}`} ref={ref}>
      <summary>
        <span className="wallet-dot" aria-hidden="true" />
        <span className="wallet-label num">{label}</span>
        <span className="sr-only">{noFees ? ": no devnet SOL for fees" : ""}: test wallet details</span>
      </summary>
      <div className="wallet-pop">
        <p className="wallet-title">Test wallet</p>
        {burner.publicKey ? (
          <p className="wallet-addr">
            <ExtLink href={explorer.account(burner.publicKey.toBase58())}>{shortKey(burner.publicKey.toBase58())}</ExtLink>
            <span className="wallet-full num">{burner.publicKey.toBase58()}</span>
          </p>
        ) : (
          <p className="muted">Creating…</p>
        )}
        <dl className="wallet-bal">
          <div>
            <dt>mUSDC</dt>
            <dd className="num">{usd(usdc)}</dd>
          </div>
          <div>
            <dt>Devnet SOL (fees)</dt>
            <dd className="num">{sol == null ? "–" : sol.toFixed(4)}</dd>
          </div>
        </dl>
        {status === "error" && !hasCash && <p className="trade-error">The faucet didn't fund this wallet: {burner.error}</p>}
        {noFees && (
          <p className="trade-error">
            No devnet SOL for network fees yet, so trades can't be sent. The pm-AMM faucet only sometimes includes
            SOL; ask it again below, or send this address a little devnet SOL from{" "}
            <ExtLink href="https://faucet.solana.com">faucet.solana.com</ExtLink>.
          </p>
        )}
        {fund?.funded && <p className="muted">Funded by the devnet faucet just now.</p>}
        {fund && !fund.funded && (status !== "error" || hasCash) && (
          <p className="muted">Faucet top-up not available yet: {fund.reason}</p>
        )}
        {(status === "error" || low) && (
          <button className="btn btn-small" onClick={burner.fund}>
            Ask the faucet again
          </button>
        )}
        <p className="fine">
          Made in this browser and funded with devnet test money (the faucet allows one top-up per hour). No value,
          no sign-up.
        </p>
      </div>
    </details>
  );
}

export function Header({ burner, wallet }: { burner: BurnerWallet; wallet: WalletSnapshot | null }) {
  return (
    <header className="top">
      <div className="top-inner">
        <a className="brand" href="#/">
          <Mark />
          <span>{APP_NAME}</span>
        </a>
        <nav className="nav" aria-label="Sections">
          <a href="#markets">Markets</a>
          <a href="#activity">Keeper activity</a>
          <a href="#portfolio">Portfolio</a>
          <a href="#how">How it works</a>
        </nav>
        <span className="net" title="Solana devnet: test money only">
          Devnet
        </span>
        <WalletChip burner={burner} wallet={wallet} />
      </div>
    </header>
  );
}
