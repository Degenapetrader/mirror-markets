/**
 * The one config module: product name, devnet constants, keeper wallet, RPC.
 *
 * Sources, first match wins:
 *   1. VITE_KEEPER_WALLET / VITE_RPC_URL (env, for local testing)
 *   2. src/snapshot/config.json (copy of ../shared/config.json, written by the
 *      keeper; refreshed by `npm run snapshot`, imported at build time)
 *   3. the fallback constants below
 *
 * Devnet only: a non-devnet RPC or collateral mint is refused here (and the
 * cluster's genesis hash is checked at runtime before anything is shown).
 */
import { PublicKey } from "@solana/web3.js";

/** Working name: change it here only. */
export const APP_NAME = "Mirror Markets";

export const DEVNET_RPC = "https://api.devnet.solana.com";
/** `getGenesisHash` on api.devnet.solana.com (checked 2 Dec 2026). */
export const DEVNET_GENESIS_HASH = "EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG";
export const PROGRAM_ID = new PublicKey("GV1FMGHRYBjQLaghE5fnGuYCuCcpdt3GD5xEX3TwN16y");
/** mUSDC, 6 decimals (devnet mock USDC). */
export const USDC_MINT = new PublicKey("3WQ8hCqTNwjrh8WzE2XyoZoUrd1miPcwWfMkmFPUMEWZ");
export const FAUCET_URL = "https://pm-amm-devnet.vercel.app/api/faucet";
/** Same-origin Vercel function (web/api/sponsor.ts): 0.01 devnet SOL for a burner's fees. Absent in vite dev. */
export const SPONSOR_URL = "/api/sponsor";
/** Current `Market` account size; older layouts are skipped. */
export const MARKET_ACCOUNT_SIZE = 443;

export const POLYMARKET_CLOB = "https://clob.polymarket.com";
/** Market questions (titles); the on-chain name is only 64 bytes. */
export const POLYMARKET_GAMMA = "https://gamma-api.polymarket.com";
export const POLYMARKET_SITE = "https://polymarket.com";

/** Fallback until shared/config.json exists: empty = "keeper not live yet". */
const KEEPER_WALLET_FALLBACK = "";

/** One refresh every 15 s at most; backs off to 2 min on 429s. */
export const POLL_MS = 15_000;
export const POLL_MAX_MS = 120_000;
/** Trade quotes: 1% slippage tolerance on minOutput. */
export const SLIPPAGE_BPS = 100;
export const SWAP_FEE_BPS = 200;
/** Gap colours, in probability points: below OK = in line, below WIDE = drifting. */
export const GAP_OK_PTS = 1;
export const GAP_WIDE_PTS = 3;

type SharedConfig = { keeperWallet?: unknown; rpc?: unknown; rpcUrl?: unknown; usdcMint?: unknown };
const sharedFiles = import.meta.glob<SharedConfig>("./snapshot/config.json", {
  eager: true,
  import: "default",
});
const shared: SharedConfig = Object.values(sharedFiles)[0] ?? {};

function str(v: unknown): string | undefined {
  return typeof v === "string" && v.trim() ? v.trim() : undefined;
}

/** Devnet RPCs only: https and a "devnet" host (genesis hash checked at runtime too). */
export function isDevnetRpc(url: string): boolean {
  try {
    const u = new URL(url);
    return u.protocol === "https:" && /(^|[.-])devnet([.-]|$)/.test(u.hostname);
  } catch {
    return false;
  }
}

function load() {
  const env = import.meta.env;
  const rpc = str(env.VITE_RPC_URL) ?? str(shared.rpc) ?? str(shared.rpcUrl) ?? DEVNET_RPC;
  const keeperRaw = str(env.VITE_KEEPER_WALLET) ?? str(shared.keeperWallet) ?? KEEPER_WALLET_FALLBACK;
  const errors: string[] = [];
  if (!isDevnetRpc(rpc)) errors.push(`Refusing to run: ${rpc} is not a Solana devnet RPC.`);
  const mint = str(shared.usdcMint);
  if (mint && mint !== USDC_MINT.toBase58())
    errors.push("Refusing to run: shared/config.json names a collateral mint that is not devnet mUSDC.");
  let keeperWallet: PublicKey | null = null;
  if (keeperRaw) {
    try {
      keeperWallet = new PublicKey(keeperRaw);
    } catch {
      errors.push("The keeper wallet in the config is not a valid Solana address.");
    }
  }
  return { rpc, keeperWallet, errors };
}

export const CONFIG = load();

export const explorer = {
  tx: (sig: string) => `https://solscan.io/tx/${sig}?cluster=devnet`,
  account: (addr: string) => `https://solscan.io/account/${addr}?cluster=devnet`,
};

export const polymarketUrl = (slug: string) => `${POLYMARKET_SITE}/market/${encodeURIComponent(slug)}`;
