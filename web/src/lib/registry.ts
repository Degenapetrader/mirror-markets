/**
 * Market -> Polymarket mapping. First the snapshot shipped with the site
 * (src/snapshot/registry.json, a copy of ../shared/registry.json made by
 * `npm run snapshot`), then mirror memos found on chain for newer markets
 * (cached in localStorage: a market's mapping never changes).
 */
import { parseMirror, type Mirror } from "./memo";

const files = import.meta.glob<unknown>("../snapshot/registry.json", {
  eager: true,
  import: "default",
});

function loadSnapshot(): Map<string, Mirror> {
  const raw = Object.values(files)[0];
  const list: unknown[] = Array.isArray(raw)
    ? raw
    : raw && typeof raw === "object" && Array.isArray((raw as { markets?: unknown }).markets)
      ? (raw as { markets: unknown[] }).markets
      : [];
  const out = new Map<string, Mirror>();
  for (const r of list) {
    const m = parseMirror(r);
    if (m) out.set(m.m, m);
  }
  return out;
}

/** Snapshot shipped with the site (may be empty). */
export const SNAPSHOT = loadSnapshot();

const CACHE_KEY = "pricekeeper.mirrors.v1";

function readCache(): Map<string, Mirror> {
  try {
    const raw: unknown = JSON.parse(localStorage.getItem(CACHE_KEY) ?? "[]");
    const out = new Map<string, Mirror>();
    if (Array.isArray(raw))
      for (const r of raw) {
        const m = parseMirror({ v: 1, k: "mirror", ...(r as object) });
        if (m) out.set(m.m, m);
      }
    return out;
  } catch {
    return new Map();
  }
}

const chainMirrors = readCache();

export function rememberMirror(m: Mirror) {
  if (chainMirrors.has(m.m)) return;
  chainMirrors.set(m.m, m);
  try {
    localStorage.setItem(CACHE_KEY, JSON.stringify([...chainMirrors.values()].slice(-200)));
  } catch {
    // storage full or blocked: the memory copy still works this session
  }
}

/** Every mapping known without the chain: the snapshot plus memos cached in this browser. */
export function knownMirrors(): Mirror[] {
  return [...new Map([...chainMirrors, ...SNAPSHOT]).values()];
}

/** Registry entry first (it carries `status`), then the chain memo. */
export function lookupMirror(market: string): Mirror | null {
  return SNAPSHOT.get(market) ?? chainMirrors.get(market) ?? null;
}
