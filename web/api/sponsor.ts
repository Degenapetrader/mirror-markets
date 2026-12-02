import type { IncomingHttpHeaders } from "node:http";
import { Connection, Keypair, LAMPORTS_PER_SOL, PublicKey, SystemProgram, Transaction } from "@solana/web3.js";

const DEVNET = "EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG";
const MINT = new PublicKey("3WQ8hCqTNwjrh8WzE2XyoZoUrd1miPcwWfMkmFPUMEWZ");
const GRANT = 10_000_000;
const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

let rpc: Connection | undefined;
let genesis: string | undefined;
let grants: { ip: string; time: number }[] = [];
let previous = Promise.resolve();
let confirmedSlot = 0;

type Request = { method?: string; headers: IncomingHttpHeaders; body: unknown };
type Response = {
  setHeader(name: string, value: string): void;
  status(code: number): { json(body: object): void };
};

export default async function handler(req: Request, res: Response): Promise<void> {
  if (req.method !== "POST") {
    res.setHeader("Allow", "POST");
    return res.status(405).json({ error: "POST required" });
  }
  const { origin, host } = req.headers;
  const protocol = req.headers["x-forwarded-proto"] ?? "https";
  if (origin !== undefined && (!host || origin !== `${protocol}://${host}`)) {
    return res.status(403).json({ error: "foreign origin" });
  }
  if (req.headers["content-type"]?.split(";")[0].trim().toLowerCase() !== "application/json") {
    return res.status(415).json({ error: "JSON required" });
  }
  let wallet: PublicKey;
  try {
    const body = req.body;
    if (!body || typeof body !== "object" || !("wallet" in body)
      || typeof body.wallet !== "string" || body.wallet.length > 44) {
      return res.status(400).json({ error: "invalid wallet" });
    }
    wallet = new PublicKey(body.wallet);
  } catch {
    return res.status(400).json({ error: "invalid wallet" });
  }

  // Concurrent requests on this instance must see the preceding grant before checking balances and limits.
  const pending = previous;
  let release!: () => void;
  previous = new Promise<void>((resolve) => { release = resolve; });
  await pending;
  try {
    rpc ??= new Connection(process.env.RPC_URL || "https://api.devnet.solana.com", "confirmed");
    genesis ??= await rpc.getGenesisHash();
    if (genesis !== DEVNET) return res.status(503).json({ error: "devnet required" });

    const forwarded = req.headers["x-forwarded-for"];
    const ip = (Array.isArray(forwarded) ? forwarded[0] : forwarded)?.split(",")[0].trim() || "unknown";
    const now = Date.now();
    grants = grants.filter((grant) => grant.time + DAY > now);
    const hourly = grants.filter((grant) => grant.ip === ip && grant.time + HOUR > now);
    const retryAt = Math.max(
      hourly.length >= 5 ? hourly[0].time + HOUR : 0,
      grants.length >= 200 ? grants[0].time + DAY : 0,
    );
    if (retryAt > now) {
      res.setHeader("Retry-After", String(Math.ceil((retryAt - now) / 1000)));
      return res.status(429).json({ error: "sponsorship limit reached" });
    }

    const read = { commitment: "confirmed" as const, minContextSlot: confirmedSlot };
    if (await rpc.getBalance(wallet, read) >= 0.003 * LAMPORTS_PER_SOL) {
      return res.status(200).json({ ok: true, sent: 0, reason: "wallet has SOL" });
    }
    const accounts = await rpc.getTokenAccountsByOwner(wallet, { mint: MINT }, read);
    if (accounts.value.length === 0) {
      return res.status(200).json({ ok: true, sent: 0, reason: "no mUSDC account" });
    }

    const secret: unknown = JSON.parse(process.env.SPONSOR_KEYPAIR ?? "");
    if (!Array.isArray(secret) || secret.length !== 64
      || !secret.every((byte) => Number.isInteger(byte) && byte >= 0 && byte <= 255)) {
      return res.status(503).json({ error: "sponsor unavailable" });
    }
    const sponsor = Keypair.fromSecretKey(Uint8Array.from(secret));
    const block = await rpc.getLatestBlockhash(read);
    const tx = new Transaction({ feePayer: sponsor.publicKey, ...block }).add(
      SystemProgram.transfer({ fromPubkey: sponsor.publicKey, toPubkey: wallet, lamports: GRANT }),
    );
    const fee = await rpc.getFeeForMessage(tx.compileMessage(), "confirmed");
    if (fee.value === null) return res.status(503).json({ error: "fee unavailable" });
    const balance = await rpc.getBalance(sponsor.publicKey, read);
    if (balance - GRANT - fee.value <= 0.05 * LAMPORTS_PER_SOL) {
      return res.status(503).json({ error: "sponsor empty" });
    }

    tx.sign(sponsor);
    const raw = tx.serialize();
    // A transport failure can hide a landed transfer. Charge the attempt once it goes to the RPC.
    grants.push({ ip, time: Date.now() });
    const signature = await rpc.sendRawTransaction(raw, { preflightCommitment: "confirmed" });
    const result = await rpc.confirmTransaction({ ...block, signature }, "confirmed");
    confirmedSlot = Math.max(confirmedSlot, result.context.slot);
    if (result.value.err) {
      grants.pop();
      return res.status(503).json({ error: "transfer failed" });
    }
    return res.status(200).json({ ok: true, sent: GRANT / LAMPORTS_PER_SOL, signature });
  } catch {
    return res.status(503).json({ error: "sponsor unavailable" });
  } finally {
    release();
  }
}
