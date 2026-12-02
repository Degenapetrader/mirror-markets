// Copies the keeper's ../shared/registry.json and ../shared/config.json into src/snapshot/,
// so a build made from web/ alone (e.g. Vercel) still ships the Polymarket mappings and
// prices every known market on first load. Newer markets are mapped from chain memos.
// Runs before `dev` and `build`; where ../shared is absent it keeps the committed copy.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const web = join(dirname(fileURLToPath(import.meta.url)), "..");
const outDir = join(web, "src", "snapshot");
mkdirSync(outDir, { recursive: true });

for (const name of ["registry.json", "config.json"]) {
  const src = join(web, "..", "shared", name);
  const dst = join(outDir, name);
  if (!existsSync(src)) {
    console.log(`snapshot: ../shared/${name} not found, keeping ${existsSync(dst) ? "the committed copy" : "no copy"}`);
    continue;
  }
  const data = JSON.parse(readFileSync(src, "utf8").replace(/^﻿/, ""));
  const text = JSON.stringify(data, null, 2) + "\n";
  const same = existsSync(dst) && readFileSync(dst, "utf8") === text;
  if (!same) writeFileSync(dst, text);
  const detail = Array.isArray(data) ? `${data.length} records` : "object";
  console.log(`snapshot: ${name} ${same ? "unchanged" : "updated"} (${detail})`);
}
