import { writeFile } from "node:fs/promises";
import { Keypair } from "@solana/web3.js";
import { externalKeyPath } from "../src/config.ts";
const target = process.argv[2];
if (!target) throw new Error("Supply the external keypair filename");
const path = externalKeyPath(target, true);
const key = Keypair.generate();
await writeFile(path, JSON.stringify(Array.from(key.secretKey)), { flag: "wx", mode: 0o600 });
console.log(key.publicKey.toBase58());
