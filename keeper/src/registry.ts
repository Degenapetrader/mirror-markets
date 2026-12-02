import { readFile, rename, writeFile, unlink } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import type { Entry, Status, StatusMemo } from "./memo.ts";

export async function readJson<T>(path: string): Promise<T> {
  return JSON.parse(await readFile(path, "utf8"));
}
export async function atomicJson(path: string, value: unknown) {
  const temp = path + "." + randomUUID() + ".tmp";
  try {
    await writeFile(temp, JSON.stringify(value, null, 2) + "\n", { flag: "wx" });
    await rename(temp, path);
  } finally {
    await unlink(temp).catch(e => { if (e.code !== "ENOENT") throw e; });
  }
}
export class Registry {
  entries: Entry[] = [];
  onChange?:()=>void;
  private publish?: (memo:StatusMemo)=>Promise<void>;
  constructor(path: string, dry: boolean, publish?: (memo:StatusMemo)=>Promise<void>) {
    this.path = path; this.dry = dry; this.publish=publish;
  }
  private path: string;
  private dry: boolean;
  private pending = Promise.resolve();
  async load() {
    try {
      this.entries = (await readJson<Entry[]>(this.path)).map(e => ({ ...e, status: e.status ?? "tracking" }));
    } catch (e) { if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e; this.entries = []; }
  }
  private update(change: (current: Entry[]) => Entry[]) {
    const write = this.pending.then(async () => {
      const entries = change(this.entries);
      if (entries === this.entries) return;
      if (!this.dry) await atomicJson(this.path, entries);
      this.entries = entries;
      this.onChange?.();
    });
    this.pending = write.catch(() => {});
    return write;
  }
  private transition(entry:Entry,status:Status,why:string):Entry {
    return {...entry,status,...(this.publish ? {statusMemo:{v:1,k:"status",m:entry.m,status,why}} : {})};
  }
  async flush(m:string) {
    const memo=this.entries.find(e=>e.m===m)?.statusMemo;
    if (!memo || !this.publish) return;
    await this.publish(memo);
    await this.update(entries=>entries.map(e=>{
      if (e.statusMemo!==memo) return e;
      const {statusMemo,...record}=e;
      return record;
    }));
  }
  async append(...records: Entry[]) {
    await this.update(entries => {
      const missing = records.filter(r=>!entries.some(e=>e.m===r.m));
      return missing.length ? [...entries,...missing.map(e=>this.transition(e,e.status,"mirror opening planned"))] : entries;
    });
    for (const r of records) await this.flush(r.m);
  }
  async openingLabel(m:string,label:string) {
    await this.update(entries=>entries.map(e=>e.m===m && e.status==="opening" ? {...e,label} : e));
  }
  async status(markets: string[], status: Status, why:string) {
    for (const m of markets) await this.flush(m);
    await this.update(entries => entries.some(e => markets.includes(e.m) && e.status !== status)
      ? entries.map(e => {
        if (!markets.includes(e.m) || e.status===status) return e;
        const {opening,...mapping} = e;
        return this.transition(mapping,status,why);
      }) : entries);
    for (const m of markets) await this.flush(m);
  }
}
