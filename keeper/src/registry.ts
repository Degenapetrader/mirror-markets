import { readFile, rename, writeFile, unlink } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import type { Entry, Status } from "./memo.ts";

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
  constructor(path: string, dry: boolean) { this.path = path; this.dry = dry; }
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
    });
    this.pending = write.catch(() => {});
    return write;
  }
  append(...records: Entry[]) {
    return this.update(entries => {
      const missing = records.filter(r=>!entries.some(e=>e.m===r.m));
      return missing.length ? [...entries,...missing] : entries;
    });
  }
  status(markets: string[], status: Status) {
    return this.update(entries => entries.some(e => markets.includes(e.m) && e.status !== status)
      ? entries.map(e => {
        if (!markets.includes(e.m)) return e;
        const {opening,...mapping} = e;
        return {...mapping,status};
      }) : entries);
  }
}
