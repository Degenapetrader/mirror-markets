import { useEffect, useState } from "react";
import type { PublicKey } from "@solana/web3.js";
import { createRoot } from "react-dom/client";
import { APP_NAME, CONFIG } from "./config";
import { useAppData } from "./lib/useAppData";
import { useBurnerWallet } from "./lib/useBurnerWallet";
import { ActivityFeed } from "./components/Feed";
import { Header } from "./components/Header";
import { Hero } from "./components/Hero";
import { HowItWorks } from "./components/HowItWorks";
import { MarketList } from "./components/Markets";
import { MarketPage } from "./components/MarketPage";
import { Portfolio } from "./components/Portfolio";
import "./styles.css";

function useHash() {
  const [hash, setHash] = useState(() => location.hash);
  useEffect(() => {
    const f = () => setHash(location.hash);
    addEventListener("hashchange", f);
    return () => removeEventListener("hashchange", f);
  }, []);
  return hash;
}

function Blocked({ reason }: { reason: string }) {
  return (
    <main className="blocked">
      <h1>{APP_NAME} only runs on Solana devnet</h1>
      <p>{reason}</p>
      <p className="muted">Nothing was loaded and no wallet was created.</p>
    </main>
  );
}

function App() {
  const hash = useHash();
  // The burner wallet is only created once the RPC is confirmed to be devnet.
  const [owner, setOwner] = useState<PublicKey | null>(null);
  const data = useAppData(owner);
  const devnetOk = !CONFIG.errors.length && data.phase !== "checking" && data.phase !== "blocked";
  const burner = useBurnerWallet({ storageKey: "pricekeeper-burner", enabled: devnetOk });
  useEffect(() => setOwner(burner.publicKey), [burner.publicKey]);
  // Fee SOL just arrived: re-read balances now so trading unlocks without waiting for the next refresh.
  const sponsorSig = burner.sponsor.phase === "sent" ? burner.sponsor.signature : null;
  const { refreshWallet } = data;
  useEffect(() => {
    if (sponsorSig) void refreshWallet();
  }, [sponsorSig, refreshWallet]);
  const marketKey = hash.startsWith("#/m/") ? decodeURIComponent(hash.slice(4)) : null;

  // Section anchors (#markets, #portfolio…) after coming back from a market page.
  useEffect(() => {
    if (marketKey) {
      scrollTo(0, 0);
      return;
    }
    const id = hash.replace(/^#\/?/, "");
    if (id) requestAnimationFrame(() => document.getElementById(id)?.scrollIntoView());
  }, [hash, marketKey]);

  if (data.phase === "blocked") return <Blocked reason={data.blockedReason ?? "Unknown network."} />;

  return (
    <>
      <a className="skip" href="#main">
        Skip to content
      </a>
      <Header burner={burner} wallet={data.wallet} />
      <main id="main">
        {marketKey ? (
          <MarketPage pubkey={marketKey} data={data} burner={burner} />
        ) : (
          <>
            <Hero />
            <div className="board">
              <MarketList data={data} />
              <ActivityFeed data={data} />
            </div>
            <Portfolio data={data} burner={burner} />
            <HowItWorks />
          </>
        )}
      </main>
      <footer className="foot">
        <p>
          {APP_NAME} runs on Solana devnet with mock USDC. Prices from Polymarket's public order book, read only. Not
          affiliated with Polymarket.
        </p>
        {data.error && <p className="muted">Last read error: {data.error}</p>}
      </footer>
    </>
  );
}

export function mount() {
  createRoot(document.getElementById("root")!).render(<App />);
}
