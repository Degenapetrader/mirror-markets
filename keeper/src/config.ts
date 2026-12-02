import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";

export const root = fileURLToPath(new URL("../../", import.meta.url));
export const mint = "3WQ8hCqTNwjrh8WzE2XyoZoUrd1miPcwWfMkmFPUMEWZ";
export const program = "GV1FMGHRYBjQLaghE5fnGuYCuCcpdt3GD5xEX3TwN16y";
export const devnet = "https://api.devnet.solana.com";

export function externalKeyPath(path: string, creating = false) {
  const absolute = resolve(path);
  const actual = creating ? join(realpathSync(dirname(absolute)), relative(dirname(absolute), absolute))
    : realpathSync(absolute);
  const rel = relative(realpathSync(root), actual);
  if (!(rel.startsWith(".." + sep) || isAbsolute(rel))) throw new Error("Keypair must be outside the repo");
  return actual;
}

export function config(env: NodeJS.ProcessEnv = process.env) {
  const rpc = env.RPC_URL ?? devnet;
  const url = new URL(rpc);
  const official = url.hostname === new URL(devnet).hostname;
  if (url.protocol !== "https:" || url.username || url.password || url.hash ||
      (official ? url.origin !== devnet || url.pathname !== "/" || !!url.search :
        !url.hostname.split(/[.-]/).includes("devnet") || url.hostname.startsWith("api.devnet.solana.com.")))
    throw new Error("RPC_URL must identify an HTTPS devnet RPC");
  if ((env.USDC_MINT ?? mint) !== mint) throw new Error("USDC_MINT must be devnet mUSDC");
  if ((env.PROGRAM_ID ?? program) !== program) throw new Error("PROGRAM_ID must match the pm-AMM deployment");
  const ws = new URL(env.WS_URL || rpc.replace(/^https:/,"wss:"));
  if (ws.protocol!=="wss:" || ws.username || ws.password || ws.hash ||
      (ws.host!==url.host && !ws.hostname.split(/[.-]/).includes("devnet")) ||
      ws.hostname.startsWith("api.devnet.solana.com.")) throw new Error("WS_URL must identify the RPC host or a devnet WSS host");
  if (env.FAST_PATH!==undefined && !["true","false"].includes(env.FAST_PATH)) throw new Error("FAST_PATH must be true or false");
  if (env.DRY_RUN !== undefined && !["true", "false"].includes(env.DRY_RUN))
    throw new Error("DRY_RUN must be true or false");
  function num(key: string, fallback: number, max = Number.MAX_SAFE_INTEGER, positive = false) {
    const raw = env[key]?.trim();
    const n = Number(raw ?? fallback);
    if (raw === "" || !Number.isFinite(n) || n < 0 || n > max || (positive && n === 0))
      throw new Error("Invalid " + key);
    return n;
  }
  function amount(key: string, fallback: number, positive = false) {
    const raw = Math.round(num(key, fallback, Number.MAX_SAFE_INTEGER / 1e6, positive) * 1e6);
    if (!Number.isSafeInteger(raw) || (positive && !raw) || (env[key] && Number(env[key]) !== raw / 1e6))
      throw new Error("Expected raw mUSDC precision for " + key);
    return raw;
  }
  const c = {
    rpc, ws:ws.href, fast:env.FAST_PATH!=="false", program: env.PROGRAM_ID ?? program, mint,
    sendUrls:(env.SEND_URLS ?? (official ? "" : devnet)).split(",").map(s=>s.trim()).filter(Boolean),
    keypair: env.KEEPER_KEYPAIR || join(homedir(), ".pricekeeper-devnet.keypair.json"),
    loopSecs: num("LOOP_SECS", 15, 2147483, true),
    paidGap: num("USDC_TRADE_GAP_PTS", 3, 100), freeGap: num("FREE_SWAP_GAP_PTS", 0.75, 100),
    band: num("TARGET_BAND_PTS", 0.5, 100),
    maxTrade: amount("MAX_TRADE_USDC", 25), maxExposure: amount("MAX_MARKET_EXPOSURE_USDC", 1000),
    faucetBelow: amount("FAUCET_BELOW_USDC", 2000), reserve: amount("RESERVE_USDC", 300),
    targetLiquidity: amount("TARGET_LIQUIDITY_USDC", 600), topupChunk: amount("TOPUP_CHUNK_USDC", 200),
    seed: amount("SEED_LIQUIDITY_USDC", 100, true), openSeed: amount("GROUP_OPEN_SEED_USDC", 5, true),
    alignMax: amount("ALIGN_MAX_USDC", 40), maxSpread: num("MAX_SPREAD", 0.06, 1),
    staleSecs: num("STALE_PRICE_SECS", 120, Number.MAX_SAFE_INTEGER, true),
    mirrors: resolve(root, env.MIRRORS_FILE ?? "keeper/mirrors.json"),
    registry: resolve(root, env.REGISTRY_FILE ?? "shared/registry.json"),
    dry: env.DRY_RUN === "true"
  };
  if (c.seed < 1000 || c.openSeed < 1000) throw new Error("Liquidity deposits require at least 1000 raw mUSDC");
  return c;
}
export type Config = ReturnType<typeof config>;
