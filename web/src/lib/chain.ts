/**
 * Read-only data: keeper markets and groups (chain), Polymarket midpoints,
 * the keeper activity feed (memo logs) and the burner's positions.
 *
 * The public devnet RPC rate-limits hard: this connection does NOT retry 429s
 * by itself; the poll loop backs off instead (see useAppData).
 */
import { Connection, PublicKey, type AccountInfo } from "@solana/web3.js";
import { getAssociatedTokenAddressSync } from "@solana/spl-token";
import { PmAmmClient, decodeName, type GroupMarketAccount, type MarketAccount } from "@pm-amm/sdk";
import {
  CONFIG,
  DEVNET_GENESIS_HASH,
  MARKET_ACCOUNT_SIZE,
  POLYMARKET_CLOB,
  POLYMARKET_GAMMA,
  PROGRAM_ID,
  USDC_MINT,
} from "../config";
import {
  memoJson,
  memoStrings,
  parseAction,
  parseMirror,
  parseStatus,
  type ActionMemo,
  type Mirror,
  type StatusMemo,
} from "./memo";
import { rememberMirror } from "./registry";

export const readConnection = new Connection(CONFIG.rpc, {
  commitment: "confirmed",
  disableRetryOnRateLimit: true,
});
export const readClient = PmAmmClient.readOnly(readConnection, PROGRAM_ID, USDC_MINT);

export function isRateLimited(e: unknown): boolean {
  const msg = e instanceof Error ? e.message : String(e);
  return /429|too many requests|rate.?limit/i.test(msg);
}

export async function checkDevnet(): Promise<boolean> {
  return (await readConnection.getGenesisHash()) === DEVNET_GENESIS_HASH;
}

const DEFAULT_PUBKEY = PublicKey.default.toBase58();

export interface MarketRow {
  pubkey: string;
  account: MarketAccount;
  name: string;
  group: string | null;
}

/**
 * The keeper's markets: current-layout `Market` accounts whose `authority` is
 * the keeper. Same result as `fetchAllMarkets(443)` filtered on authority, but
 * filtered by the RPC (memcmp at offset 8, right after the discriminator):
 * devnet holds 3,000+ markets and fetching all of them every poll is ~1.4 MB.
 */
export async function fetchKeeperMarkets(keeper: PublicKey): Promise<MarketRow[]> {
  const rows = await readClient.program.account.market.all([
    { dataSize: MARKET_ACCOUNT_SIZE },
    { memcmp: { offset: 8, bytes: keeper.toBase58() } },
  ]);
  return rows
    .map((r) => {
      const account = r.account as unknown as MarketAccount;
      const group = account.group.toBase58();
      return {
        pubkey: r.publicKey.toBase58(),
        account,
        name: decodeName(account.name),
        group: group === DEFAULT_PUBKEY ? null : group,
      };
    })
    .filter((r) => r.account.authority.equals(keeper));
}

export async function fetchMarket(pubkey: string): Promise<MarketAccount | null> {
  return readClient.fetchMarket(new PublicKey(pubkey));
}

export interface GroupRow {
  pubkey: string;
  account: GroupMarketAccount;
  name: string;
}

export async function fetchGroups(keys: string[]): Promise<GroupRow[]> {
  if (!keys.length) return [];
  const accounts = await readClient.program.account.groupMarket.fetchMultiple(
    keys.map((k) => new PublicKey(k)),
  );
  const out: GroupRow[] = [];
  accounts.forEach((a, i) => {
    if (!a) return;
    const account = a as unknown as GroupMarketAccount;
    out.push({ pubkey: keys[i], account, name: decodeName(account.name) });
  });
  return out;
}

// ---- Polymarket -------------------------------------------------------------

/** YES midpoints by CLOB token id (one batched POST; unknown / closed books are omitted). */
export async function fetchMidpoints(tokens: string[]): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  const unique = [...new Set(tokens)];
  for (let i = 0; i < unique.length; i += 100) {
    const chunk = unique.slice(i, i + 100);
    const res = await fetch(`${POLYMARKET_CLOB}/midpoints`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(chunk.map((token_id) => ({ token_id }))),
    });
    if (!res.ok) throw new Error(`Polymarket ${res.status}`);
    const body = (await res.json()) as Record<string, unknown>;
    for (const [token, mid] of Object.entries(body)) {
      const n = Number(mid);
      if (Number.isFinite(n) && n >= 0 && n <= 1) out.set(token, n);
    }
  }
  return out;
}

export interface PmTitle {
  question: string;
  event: string | null;
  /** Outcome names and their CLOB token ids, in Polymarket's order (e.g. Up/Down). */
  outcomes?: string[];
  tokens?: string[];
}

function jsonList(v: unknown): string[] | undefined {
  try {
    const list: unknown = typeof v === "string" ? JSON.parse(v) : v;
    return Array.isArray(list) && list.every((x) => typeof x === "string") ? (list as string[]) : undefined;
  } catch {
    return undefined;
  }
}

/** Questions (and event titles) by market slug, from Polymarket's public Gamma API. */
export async function fetchPolymarketTitles(slugs: string[]): Promise<Map<string, PmTitle>> {
  const out = new Map<string, PmTitle>();
  const get = async (list: string[], closed: boolean) => {
    if (!list.length) return;
    const q = list.map((s) => `slug=${encodeURIComponent(s)}`).join("&");
    const res = await fetch(`${POLYMARKET_GAMMA}/markets?${q}&limit=${list.length}${closed ? "&closed=true" : ""}`);
    if (!res.ok) throw new Error(`Polymarket ${res.status}`);
    const body: unknown = await res.json();
    if (!Array.isArray(body)) return;
    for (const m of body as Record<string, unknown>[]) {
      const events = Array.isArray(m?.events) ? (m.events as Record<string, unknown>[]) : [];
      if (typeof m?.slug === "string" && typeof m.question === "string")
        out.set(m.slug, {
          question: m.question,
          event: typeof events[0]?.title === "string" ? (events[0].title as string) : null,
          outcomes: jsonList(m.outcomes),
          tokens: jsonList(m.clobTokenIds),
        });
    }
  };
  const unique = [...new Set(slugs)];
  for (let i = 0; i < unique.length; i += 20) {
    const chunk = unique.slice(i, i + 20);
    await get(chunk, false);
    // Gamma leaves closed markets out unless asked.
    await get(chunk.filter((s) => !out.has(s)), true);
  }
  return out;
}

// ---- keeper activity feed -----------------------------------------------------

export interface FeedEntry {
  sig: string;
  time: number | null;
  failed: boolean;
  action: ActionMemo | null;
  mirror: Mirror | null;
  statuses: StatusMemo[];
}

const FEED_KEY = "pricekeeper.feed.v2";
const FEED_LIMIT = 25;
/**
 * The public devnet RPC allows ~10 getTransaction / getSignaturesForAddress /
 * getProgramAccounts calls per method per window and per IP (x-ratelimit-method-limit: 10,
 * checked 2 Dec 2026); a batch counts each call. When a memo has to be read from
 * the transaction, fetch at most this many per refresh, newest first.
 */
const FEED_TX_PER_REFRESH = 6;

type Cached = Omit<FeedEntry, "sig"> & { sig: string };
const feedCache = new Map<string, Cached>();
try {
  const raw: unknown = JSON.parse(localStorage.getItem(FEED_KEY) ?? "[]");
  if (Array.isArray(raw))
    for (const e of raw as Cached[])
      if (e && typeof e.sig === "string")
        feedCache.set(e.sig, { ...e, statuses: Array.isArray(e.statuses) ? e.statuses : [] });
} catch {
  // ignore a corrupt cache
}

function saveFeedCache() {
  try {
    const recent = [...feedCache.values()].sort((a, b) => (b.time ?? 0) - (a.time ?? 0)).slice(0, 80);
    localStorage.setItem(FEED_KEY, JSON.stringify(recent));
  } catch {
    // storage blocked: memory only
  }
}

function entryFromMemos(sig: string, time: number | null, failed: boolean, memos: string[]): Cached {
  let action: ActionMemo | null = null;
  let mirror: Mirror | null = null;
  const statuses: StatusMemo[] = [];
  for (const s of memos) {
    const json = memoJson(s);
    mirror = mirror ?? parseMirror(json);
    action = action ?? parseAction(json);
    const st = parseStatus(json);
    if (st) statuses.push(st);
  }
  if (mirror && !failed) rememberMirror(mirror);
  return { sig, time, failed, action, mirror, statuses };
}

// ---- live status (status memos over the build-time registry) -------------------

export interface StatusSeen extends StatusMemo {
  time: number;
  sig: string;
}

const statusMap = new Map<string, StatusSeen>();
let statusKeeper: string | null = null;
/** Newest keeper signature already scanned for status memos (stored per keeper). */
let historyUntil: string | null = null;
let statusRev = 0;
const statusKey = (keeper: string) => `pricekeeper.status.v1.${keeper}`;

function loadStatuses(keeper: string) {
  if (statusKeeper === keeper) return;
  statusKeeper = keeper;
  statusMap.clear();
  historyUntil = null;
  try {
    const raw = JSON.parse(localStorage.getItem(statusKey(keeper)) ?? "null") as {
      map?: [string, StatusSeen][];
      until?: unknown;
    } | null;
    for (const [m, v] of raw?.map ?? []) if (v && typeof v.status === "string") statusMap.set(m, v);
    historyUntil = typeof raw?.until === "string" ? raw.until : null;
  } catch {
    // corrupt: rescan
  }
}

function saveStatuses() {
  if (!statusKeeper) return;
  try {
    localStorage.setItem(statusKey(statusKeeper), JSON.stringify({ map: [...statusMap], until: historyUntil }));
  } catch {
    // storage blocked: memory only
  }
}

/** Apply status memos oldest first, so the newest one per market wins. */
function noteStatuses(entries: Cached[]): boolean {
  let changed = false;
  const now = Date.now() / 1000;
  const ordered = [...entries].reverse().sort((a, b) => (a.time ?? now) - (b.time ?? now));
  for (const e of ordered) {
    if (e.failed) continue;
    for (const st of e.statuses) {
      const time = e.time ?? now;
      const cur = statusMap.get(st.m);
      if (cur && time < cur.time) continue;
      if (!cur || cur.status !== st.status || cur.sig !== e.sig) changed = true;
      statusMap.set(st.m, { ...st, time, sig: e.sig });
    }
  }
  if (changed) statusRev++;
  return changed;
}

/** Latest status memo seen for a market, if any. */
export function liveStatus(market: string): StatusSeen | undefined {
  return statusMap.get(market);
}

/** Bumps whenever a status memo changes the live status of a market. */
export function liveStatusRev(): number {
  return statusRev;
}

/**
 * Once per page load: status (and mirror) memos from the keeper's history,
 * up to 1,000 transactions newer than the last scan, in one call. Memo text
 * comes with the signatures, so no transaction is fetched.
 */
export async function scanKeeperHistory(keeper: PublicKey): Promise<void> {
  loadStatuses(keeper.toBase58());
  const sigs = await readConnection.getSignaturesForAddress(keeper, {
    limit: 1000,
    ...(historyUntil ? { until: historyUntil } : {}),
  });
  const entries = sigs.map((s) =>
    entryFromMemos(s.signature, s.blockTime ?? null, s.err !== null, s.memo ? (splitSignatureMemo(s.memo) ?? []) : []),
  );
  noteStatuses(entries);
  if (sigs.length) historyUntil = sigs[0].signature;
  saveStatuses();
}

/**
 * Memos straight from getSignaturesForAddress: the RPC joins them as
 * `[byteLen] memo; [byteLen] memo`. Null when the text doesn't follow that
 * shape (then the transaction's memo logs are read instead).
 */
export function splitSignatureMemo(memo: string): string[] | null {
  const bytes = new TextEncoder().encode(memo);
  const dec = new TextDecoder();
  const out: string[] = [];
  let i = 0;
  while (i < bytes.length) {
    if (bytes[i] !== 0x5b) return null; // "["
    let j = i + 1;
    let n = 0;
    while (j < bytes.length && bytes[j] >= 0x30 && bytes[j] <= 0x39) n = n * 10 + bytes[j++] - 0x30;
    if (j === i + 1 || bytes[j] !== 0x5d || bytes[j + 1] !== 0x20) return null; // "] "
    const end = j + 2 + n;
    if (end > bytes.length) return null;
    out.push(dec.decode(bytes.subarray(j + 2, end)));
    i = end;
    if (i < bytes.length) {
      if (bytes[i] !== 0x3b || bytes[i + 1] !== 0x20) return null; // "; "
      i += 2;
    }
  }
  return out;
}

/**
 * The keeper wallet's latest transactions with their memos: one
 * getSignaturesForAddress call (it carries the memo text). Only memos that
 * can't be split are read from the transaction's Memo logs, a few per refresh.
 */
export async function fetchKeeperFeed(keeper: PublicKey): Promise<FeedEntry[]> {
  loadStatuses(keeper.toBase58());
  const sigs = await readConnection.getSignaturesForAddress(keeper, { limit: FEED_LIMIT });
  const needTx: typeof sigs = [];
  const fresh: Cached[] = [];
  for (const s of sigs) {
    if (feedCache.has(s.signature)) continue;
    const parts = s.memo ? splitSignatureMemo(s.memo) : [];
    if (parts) fresh.push(entryFromMemos(s.signature, s.blockTime ?? null, s.err !== null, parts));
    else needTx.push(s);
  }
  const batch = needTx.slice(0, FEED_TX_PER_REFRESH);
  if (batch.length) {
    const txs = await readConnection.getParsedTransactions(
      batch.map((s) => s.signature),
      { maxSupportedTransactionVersion: 0, commitment: "confirmed" },
    );
    batch.forEach((s, i) => {
      const tx = txs[i];
      fresh.push(entryFromMemos(s.signature, s.blockTime ?? null, s.err !== null, tx ? memoStrings(tx) : []));
    });
  }
  if (fresh.length) {
    for (const e of fresh) feedCache.set(e.sig, e);
    saveFeedCache();
    if (noteStatuses(fresh)) saveStatuses();
  }
  return sigs
    .map((s) => feedCache.get(s.signature))
    .filter((e): e is Cached => !!e && (!!e.action || !!e.mirror || e.statuses.length > 0));
}

/** A market's mirror memo, from its creation (= oldest) transactions. */
export async function findMirrorOnChain(market: string): Promise<Mirror | null> {
  const sigs = await readConnection.getSignaturesForAddress(new PublicKey(market), { limit: 1000 });
  const oldest = sigs.slice(-2);
  if (!oldest.length) return null;
  const found = (memos: string[]) => {
    for (const s of memos) {
      const m = parseMirror(memoJson(s));
      if (m && m.m === market) {
        rememberMirror(m);
        return m;
      }
    }
    return null;
  };
  const fromSigs = found(oldest.flatMap((s) => (s.memo ? (splitSignatureMemo(s.memo) ?? []) : [])));
  if (fromSigs) return fromSigs;
  const txs = await readConnection.getParsedTransactions(
    oldest.map((s) => s.signature),
    { maxSupportedTransactionVersion: 0, commitment: "confirmed" },
  );
  return found(txs.flatMap((tx) => (tx ? memoStrings(tx) : [])));
}

// ---- burner wallet positions ----------------------------------------------------

export interface WalletSnapshot {
  sol: number;
  usdc: number;
  /** Raw 6-dp token balances per market. */
  tokens: Map<string, { yes: number; no: number }>;
}

function tokenAmount(data: Uint8Array | undefined): number {
  // SPL token account: mint(32) owner(32) amount(u64 LE) ...
  if (!data || data.length < 72) return 0;
  const view = new DataView(data.buffer, data.byteOffset + 64, 8);
  return Number(view.getBigUint64(0, true));
}

/** SOL, mUSDC and every YES/NO balance of `owner` on `markets`, in one or two RPC calls. */
export async function fetchWallet(owner: PublicKey, markets: MarketRow[]): Promise<WalletSnapshot> {
  const keys: PublicKey[] = [owner, getAssociatedTokenAddressSync(USDC_MINT, owner)];
  for (const m of markets) {
    keys.push(getAssociatedTokenAddressSync(m.account.yesMint, owner));
    keys.push(getAssociatedTokenAddressSync(m.account.noMint, owner));
  }
  const infos: (AccountInfo<Buffer> | null)[] = [];
  for (let i = 0; i < keys.length; i += 100) {
    infos.push(...(await readConnection.getMultipleAccountsInfo(keys.slice(i, i + 100))));
  }
  const tokens = new Map<string, { yes: number; no: number }>();
  markets.forEach((m, i) => {
    tokens.set(m.pubkey, {
      yes: tokenAmount(infos[2 + 2 * i]?.data),
      no: tokenAmount(infos[3 + 2 * i]?.data),
    });
  });
  return {
    sol: (infos[0]?.lamports ?? 0) / 1e9,
    usdc: tokenAmount(infos[1]?.data) / 1e6,
    tokens,
  };
}
