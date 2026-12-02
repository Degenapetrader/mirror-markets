import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { format } from "node:util";
import { Connection, Keypair, PublicKey, SystemInstruction, Transaction } from "@solana/web3.js";
import type handler from "../api/sponsor.js";

const DEVNET = "EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG";
const MINT = "3WQ8hCqTNwjrh8WzE2XyoZoUrd1miPcwWfMkmFPUMEWZ";
const host = "pricekeeper.example";
// Use a PDA as the recipient to exercise valid off-curve input.
const [wallet] = PublicKey.findProgramAddressSync([Buffer.from("burner")], PublicKey.default);

async function fixture(t: TestContext) {
  const sponsor = Keypair.generate();
  const secret = JSON.stringify(Array.from(sponsor.secretKey));
  const oldKey = process.env.SPONSOR_KEYPAIR;
  const oldUrl = process.env.RPC_URL;
  process.env.SPONSOR_KEYPAIR = secret;
  delete process.env.RPC_URL;
  t.after(() => {
    if (oldKey === undefined) delete process.env.SPONSOR_KEYPAIR;
    else process.env.SPONSOR_KEYPAIR = oldKey;
    if (oldUrl === undefined) delete process.env.RPC_URL;
    else process.env.RPC_URL = oldUrl;
  });
  const logs: string[] = [];
  for (const method of ["debug", "info", "log", "warn", "error", "trace"] as const) {
    t.mock.method(console, method, (...args: unknown[]) => logs.push(format(...args)));
  }
  t.after(() => assert.ok(logs.every((line) => !line.includes(secret)), "secret in log"));

  const state = {
    genesis: DEVNET, endpoint: "", walletBalance: 0, sponsorBalance: 100_000_000,
    ownsAccount: true, fee: 7_321 as number | null, confirmError: false,
  };
  const block = { blockhash: PublicKey.unique().toBase58(), lastValidBlockHeight: 400 };
  const proto = Connection.prototype;
  const genesis = t.mock.method(proto, "getGenesisHash", async function (this: Connection) {
    state.endpoint = this.rpcEndpoint;
    return state.genesis;
  });
  const balance = t.mock.method(proto, "getBalance", async (key: PublicKey) =>
    key.equals(sponsor.publicKey) ? state.sponsorBalance : state.walletBalance);
  const accounts = t.mock.method(proto, "getTokenAccountsByOwner", async () => ({
    context: { slot: 5 }, value: state.ownsAccount ? [{ pubkey: PublicKey.unique() }] : [],
  }));
  t.mock.method(proto, "getLatestBlockhash", async () => block);
  const fee = t.mock.method(proto, "getFeeForMessage", async () => ({ context: { slot: 5 }, value: state.fee }));
  const send = t.mock.method(proto, "sendRawTransaction", async () => "mock-signature");
  const confirm = t.mock.method(proto, "confirmTransaction", async () => ({
    context: { slot: 6 }, value: { err: state.confirmError ? "failed" : null },
  }));

  // A fresh module models a cold instance without adding a reset hook to the endpoint.
  const { default: sponsorHandler }: { default: typeof handler } =
    await import(`../api/sponsor.ts?instance=${encodeURIComponent(t.name)}`);
  async function post(overrides: Partial<Parameters<typeof handler>[0]> = {}) {
    const response = { code: 0, headers: {} as Record<string, string>, body: {} as object };
    await sponsorHandler({
      method: "POST", body: { wallet: wallet.toBase58() }, ...overrides,
      headers: { host, origin: `https://${host}`, "content-type": "application/json", ...overrides.headers },
    }, {
      setHeader(name, value) { response.headers[name] = value; },
      status(code) {
        response.code = code;
        return { json(body) { response.body = body; } };
      },
    });
    assert.ok(!JSON.stringify(response).includes(secret), "secret in response");
    return response;
  }
  return { post, state, sponsor, block, genesis, balance, accounts, fee, send, confirm };
}

test("only JSON POSTs from the same origin or without Origin can reach RPC", async (t) => {
  const f = await fixture(t);
  for (const method of ["GET", "OPTIONS"]) {
    const response = await f.post({ method });
    assert.equal(response.code, 405);
    assert.equal(response.headers.Allow, "POST");
  }
  for (const origin of ["https://foreign.example", `http://${host}`, "null"]) {
    const response = await f.post({ headers: { origin } });
    assert.equal(response.code, 403);
    assert.equal(response.headers["Access-Control-Allow-Origin"], undefined);
  }
  assert.equal((await f.post({ headers: { "content-type": "text/plain" } })).code, 415);
  for (const body of [null, [], {}, "bad JSON", { wallet: 7 }, { wallet: "0OIl" }, { wallet: "11" }]) {
    assert.equal((await f.post({ body })).code, 400);
  }
  assert.equal(f.genesis.mock.callCount(), 0);
  f.state.walletBalance = 3_000_000;
  assert.equal((await f.post({ headers: { origin: undefined, "content-type": "application/json; charset=utf-8" } })).code, 200);
});

test("wrong genesis is cached and blocks balance reads and signing on a configured RPC", async (t) => {
  const f = await fixture(t);
  process.env.RPC_URL = "https://rpc.example";
  f.state.genesis = "other cluster";
  assert.equal((await f.post()).code, 503);
  assert.equal((await f.post()).code, 503);
  assert.equal(f.genesis.mock.callCount(), 1);
  assert.equal(f.state.endpoint, process.env.RPC_URL);
  assert.equal(f.balance.mock.callCount(), 0);
  assert.equal(f.send.mock.callCount(), 0);
});

test("sufficient SOL or missing mUSDC account returns a reason without spending quota", async (t) => {
  const f = await fixture(t);
  f.state.walletBalance = 3_000_000;
  assert.deepEqual((await f.post()).body, { ok: true, sent: 0, reason: "wallet has SOL" });
  assert.equal(f.accounts.mock.callCount(), 0);
  f.state.walletBalance--;
  f.state.ownsAccount = false;
  for (let i = 0; i < 6; i++) {
    const response = await f.post();
    assert.equal(response.code, 200);
    assert.deepEqual(response.body, { ok: true, sent: 0, reason: "no mUSDC account" });
  }
  const [owner, filter] = f.accounts.mock.calls[0].arguments;
  assert.ok(owner?.equals(wallet));
  assert.deepEqual(filter, { mint: new PublicKey(MINT) });
  assert.equal(f.send.mock.callCount(), 0);
  assert.equal(f.genesis.mock.callCount(), 1);
  assert.equal(f.state.endpoint, "https://api.devnet.solana.com");
});

test("the exact fee and grant must leave more than the sponsor floor", async (t) => {
  const f = await fixture(t);
  f.state.sponsorBalance = 60_007_321;
  const empty = await f.post();
  assert.equal(empty.code, 503);
  assert.deepEqual(empty.body, { error: "sponsor empty" });
  f.state.sponsorBalance++;
  f.state.fee = null;
  assert.equal((await f.post()).code, 503);
  assert.equal(f.send.mock.callCount(), 0);
  f.state.fee = 7_321;
  f.state.walletBalance = 2_999_999;
  const result = await f.post();
  assert.equal(result.code, 200);
  assert.deepEqual(result.body, { ok: true, sent: 0.01, signature: "mock-signature" });
  const raw = f.send.mock.calls[0].arguments[0];
  assert.ok(raw);
  const tx = Transaction.from(raw);
  assert.ok(tx.verifySignatures());
  assert.ok(tx.feePayer?.equals(f.sponsor.publicKey));
  assert.equal(tx.instructions.length, 1);
  const transfer = SystemInstruction.decodeTransfer(tx.instructions[0]);
  assert.ok(transfer.fromPubkey.equals(f.sponsor.publicKey));
  assert.ok(transfer.toPubkey.equals(wallet));
  assert.equal(transfer.lamports, 10_000_000n);
  assert.deepEqual(tx.compileMessage(), f.fee.mock.calls.at(-1)?.arguments[0]);
  assert.deepEqual(f.confirm.mock.calls[0].arguments, [{ ...f.block, signature: "mock-signature" }, "confirmed"]);
});

test("overlapping requests recheck the wallet balance at the preceding confirmation slot", async (t) => {
  const f = await fixture(t);
  f.confirm.mock.mockImplementation(async () => {
    f.state.walletBalance = 10_000_000;
    return { context: { slot: 20 }, value: { err: null } };
  });
  const [first, second] = await Promise.all([f.post(), f.post()]);
  assert.deepEqual(first.body, { ok: true, sent: 0.01, signature: "mock-signature" });
  assert.deepEqual(second.body, { ok: true, sent: 0, reason: "wallet has SOL" });
  assert.deepEqual(f.balance.mock.calls.at(-1)?.arguments[1], { commitment: "confirmed", minContextSlot: 20 });
  assert.equal(f.send.mock.callCount(), 1);
});

test("first-hop IP has a rolling five-grant limit with Retry-After", async (t) => {
  const f = await fixture(t);
  t.mock.timers.enable({ apis: ["Date"], now: 1 });
  const posts = await Promise.all(Array.from({ length: 6 }, (_, i) =>
    f.post({ headers: { "x-forwarded-for": `192.0.2.1, 192.0.2.${i + 2}` } })));
  assert.deepEqual(posts.map((p) => p.code), [200, 200, 200, 200, 200, 429]);
  assert.equal(posts[5].headers["Retry-After"], "3600");
  assert.equal((await f.post({ headers: { "x-forwarded-for": "192.0.2.2, 192.0.2.1" } })).code, 200);
  t.mock.timers.tick(3_599_999);
  const last = await f.post({ headers: { "x-forwarded-for": "192.0.2.1" } });
  assert.equal(last.code, 429);
  assert.equal(last.headers["Retry-After"], "1");
  t.mock.timers.tick(1);
  assert.equal((await f.post({ headers: { "x-forwarded-for": "192.0.2.1" } })).code, 200);
});

test("the rolling daily instance limit covers all IPs and expires after a day", async (t) => {
  const f = await fixture(t);
  t.mock.timers.enable({ apis: ["Date"], now: 1 });
  for (let i = 1; i <= 200; i++) {
    assert.equal((await f.post({ headers: { "x-forwarded-for": `192.0.2.${i}` } })).code, 200);
  }
  const limited = await f.post();
  assert.equal(limited.code, 429);
  assert.equal(limited.headers["Retry-After"], "86400");
  assert.equal(f.send.mock.callCount(), 200);
  t.mock.timers.tick(86_400_000);
  assert.equal((await f.post()).code, 200);
});

test("configuration, RPC and confirmation failures return small errors and keep secrets private", async (t) => {
  const f = await fixture(t);
  const secret = process.env.SPONSOR_KEYPAIR!;
  for (const badKey of ["invalid-secret-json", "[]", JSON.stringify(Array(64).fill(300))]) {
    process.env.SPONSOR_KEYPAIR = badKey;
    assert.deepEqual((await f.post()).body, { error: "sponsor unavailable" });
  }
  delete process.env.SPONSOR_KEYPAIR;
  assert.equal((await f.post()).code, 503);
  assert.equal(f.send.mock.callCount(), 0);
  process.env.SPONSOR_KEYPAIR = secret;
  f.state.confirmError = true;
  const failed = await f.post();
  assert.equal(failed.code, 503);
  assert.deepEqual(failed.body, { error: "transfer failed" });
  f.send.mock.mockImplementation(async () => { throw new Error(secret); });
  const uncertain = await f.post();
  assert.equal(uncertain.code, 503);
  assert.deepEqual(uncertain.body, { error: "sponsor unavailable" });
});
