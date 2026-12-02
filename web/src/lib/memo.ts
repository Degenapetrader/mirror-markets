/**
 * The keeper <-> web contract (PLAN.md): mirror records and action memos.
 *
 * Mirror (market creation memo, also in shared/registry.json):
 *   {"v":1,"k":"mirror","m":"<market>","pm":{"slug","token","cond"},"g":"<group>|null","label":"…"}
 *   registry records add "status": "opening" | "aligning" | "tracking" | "settled" | "manual".
 * Action (every keeper transaction):
 *   {"v":1,"k":"create|trade|settle|claim|deposit|redeem","m":"<market>","why":"…",
 *    "ref":<polymarket price|null>,"pool":<pool price before>,"after":<expected pool price after|null>}
 *   ("ref" is null on maintenance memos sent while Polymarket's price was unavailable;
 *   for group legs it is the normalized price, leg ref / sum of refs).
 * Status change (latest one per market wins over the registry snapshot):
 *   {"v":1,"k":"status","m":"<market>","status":"opening|aligning|tracking|settled|manual","why":"…"}
 */
import type { ParsedTransactionWithMeta } from "@solana/web3.js";

export type RegistryStatus = "opening" | "aligning" | "tracking" | "settled" | "manual";
export type ActionKind = "create" | "trade" | "settle" | "claim" | "deposit" | "redeem";

export interface Mirror {
  m: string;
  pm: { slug: string; token: string; cond: string };
  g: string | null;
  label: string;
  status?: RegistryStatus;
}

export interface StatusMemo {
  m: string;
  status: RegistryStatus;
  why: string;
}

export interface ActionMemo {
  k: ActionKind;
  m: string;
  why: string;
  ref: number | null;
  pool: number | null;
  after: number | null;
}

const ACTIONS: readonly string[] = ["create", "trade", "settle", "claim", "deposit", "redeem"];
const STATUSES: readonly string[] = ["opening", "aligning", "tracking", "settled", "manual"];

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null;
const str = (v: unknown): string | null => (typeof v === "string" ? v : null);
const prob = (v: unknown): number | null =>
  typeof v === "number" && Number.isFinite(v) && v >= 0 && v <= 1 ? v : null;

export function parseMirror(v: unknown): Mirror | null {
  if (!isObj(v) || v.v !== 1 || v.k !== "mirror" || !isObj(v.pm)) return null;
  const m = str(v.m);
  const slug = str(v.pm.slug);
  const token = str(v.pm.token);
  if (!m || !slug || !token) return null;
  const status = str(v.status);
  return {
    m,
    pm: { slug, token, cond: str(v.pm.cond) ?? "" },
    g: str(v.g) || null,
    label: str(v.label) ?? "",
    status: status && STATUSES.includes(status) ? (status as RegistryStatus) : undefined,
  };
}

export function parseStatus(v: unknown): StatusMemo | null {
  if (!isObj(v) || v.v !== 1 || v.k !== "status") return null;
  const m = str(v.m);
  const status = str(v.status);
  if (!m || !status || !STATUSES.includes(status)) return null;
  return { m, status: status as RegistryStatus, why: str(v.why) ?? "" };
}

export function parseAction(v: unknown): ActionMemo | null {
  if (!isObj(v) || v.v !== 1) return null;
  const k = str(v.k);
  const m = str(v.m);
  if (!k || !ACTIONS.includes(k) || !m) return null;
  return {
    k: k as ActionKind,
    m,
    why: str(v.why) ?? "",
    ref: prob(v.ref),
    pool: prob(v.pool),
    after: prob(v.after),
  };
}

const MEMO_PROGRAMS = new Set([
  "MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr",
  "Memo1UhkJRfHyvLMcVucJwxXeuD728EqVDDwQDxFMNo",
]);
const MEMO_LOG = /^Program log: Memo \(len \d+\): (".*")$/;

/** Raw memo strings in a transaction: parsed memo instructions, else the Memo program logs. */
export function memoStrings(tx: ParsedTransactionWithMeta): string[] {
  const out: string[] = [];
  const ixs = [
    ...tx.transaction.message.instructions,
    ...(tx.meta?.innerInstructions ?? []).flatMap((i) => i.instructions),
  ];
  for (const ix of ixs) {
    if ("parsed" in ix && MEMO_PROGRAMS.has(ix.programId.toBase58()) && typeof ix.parsed === "string")
      out.push(ix.parsed);
  }
  if (out.length) return out;
  for (const line of tx.meta?.logMessages ?? []) {
    const hit = MEMO_LOG.exec(line);
    if (!hit) continue;
    try {
      // The program logs the memo as a Rust debug string; for ASCII JSON that is a JSON string.
      const s: unknown = JSON.parse(hit[1]);
      if (typeof s === "string") out.push(s);
    } catch {
      // not decodable: skip
    }
  }
  return out;
}

export function memoJson(s: string): unknown {
  try {
    return JSON.parse(s);
  } catch {
    return null;
  }
}
