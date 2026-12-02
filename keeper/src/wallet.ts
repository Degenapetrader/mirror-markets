import { readFile } from "node:fs/promises";
import { Keypair } from "@solana/web3.js";
import { externalKeyPath } from "./config.ts";

export async function loadWallet(path: string) {
  const external = externalKeyPath(path);
  try {
    const bytes: unknown = JSON.parse(await readFile(external, "utf8"));
    if (!Array.isArray(bytes) || bytes.length !== 64 ||
      !bytes.every(b => Number.isInteger(b) && b >= 0 && b <= 255)) throw new Error();
    return Keypair.fromSecretKey(Uint8Array.from(bytes));
  } catch { throw new Error("Cannot load keeper keypair"); }
}
