export type Status = "opening" | "aligning" | "tracking" | "settled" | "manual";
export interface Mapping {
  v: 1; k: "mirror"; m: string;
  pm: { slug: string; token: string; cond: string };
  g: string | null; label: string;
}
export interface StatusMemo { v:1; k:"status"; m:string; status:Status; why:string }
export interface Entry extends Mapping {
  statusMemo?: StatusMemo;
  status: Status;
  opening?: {end:number; ref:number; group?:{slug:string; name:string; index:number; count:number}};
}
export interface Action {
  v: 1; k: "create" | "trade" | "settle" | "claim" | "deposit" | "redeem";
  m: string; why: string; ref: number | null; pool: number; after: number | null;
}
export function action(k: Action["k"], m: string, why: string, ref: number | null, pool: number, after: number | null): Action {
  if (ref===null && k!=="claim" && k!=="redeem" && k!=="settle") throw new Error("Missing action reference");
  const round = (p: number) => {
    if (!Number.isFinite(p) || p < 0 || p > 1) throw new Error("Invalid memo probability");
    return Number(p.toFixed(4));
  };
  return { v: 1, k, m, why, ref: ref === null ? null : round(ref), pool: round(pool), after: after === null ? null : round(after) };
}
export function encodeMemo(m: Mapping | Action | StatusMemo) {
  const json = JSON.stringify(m);
  if (Buffer.byteLength(json) > 566) throw new Error("Memo exceeds 566 UTF-8 bytes");
  return json;
}
export function shortName(s: string, bytes = 64) {
  let out = "";
  for (const char of s) {
    if (Buffer.byteLength(out + char) > bytes) break;
    out += char;
  }
  return out;
}
