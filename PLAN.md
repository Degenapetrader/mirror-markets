# Pricekeeper (working name) — build plan

Solana "Perps and Prediction Markets" hackathon entry (submissions close Tue 8 Dec 2026, 21:00 UTC) and the PREDICT
"Best use of the pm-AMM" bounty. Devnet only (mock USDC); Polymarket is read-only, never traded.

## Pitch
Polymarket-priced prediction markets on Solana. A keeper bot creates pm-AMM markets that mirror Polymarket markets,
keeps each pool at Polymarket's live odds (trading only when the gap beats the 2% fee; YES<->NO swaps are free),
keeps multi-outcome groups summing to 100%, manages the liquidity, and settles every market automatically from
Polymarket's final result (pm-AMM has no oracle today). A web page lets anyone trade in one tap with a burner wallet
and watch the keeper pull prices back. Every keeper action is an on-chain transaction carrying a memo with its reason.

## Parts
- `keeper/` (TypeScript, Node 22, Codex lane): the bot. Runs continuously (later on our API host in Docker).
- `web/` (Vite + React + TypeScript, Opus lane): the public page, deployed as a static site. No backend: it reads the
  chain and Polymarket's public API directly.
- `shared/` contract below, used by both.

## Contract between keeper and web (no server in between)
1. **Which markets are ours:** pm-AMM `Market` accounts whose `authority` is the keeper wallet public key (published in
   `shared/config.json` as `keeperWallet`). Web lists them with `client.fetchAllMarkets(443)` filtered on authority.
2. **Market -> Polymarket mapping:** the keeper's market-creation transaction includes an SPL Memo instruction with
   JSON `{"v":1,"k":"mirror","m":"<pm-amm market pubkey>","pm":{"slug":"<polymarket market slug>","token":"<YES clob
   token id>","cond":"<condition id>"},"g":"<group pubkey or null>","label":"<short outcome label>"}`.
   Registry records also carry `"status"`: `opening` (written before the create tx; steps still being sent),
   `aligning` (a group just opened at the program-required equal odds; the
   keeper moves each leg to Polymarket with small capped swaps, then adds the full liquidity), `tracking`, `settled`,
   or `manual` (Polymarket result not a clean YES/NO).
   The keeper also writes the same records to `shared/registry.json` (committed snapshot for the web as a fallback and
   for fast first paint). Web resolves the mapping from the registry first, then from chain memos.
3. **Keeper actions:** every keeper transaction (create, trade, settle, claim, deposit) includes a Memo
   `{"v":1,"k":"<create|trade|settle|claim|deposit|redeem>","m":"<market>","why":"<short reason>","ref":<polymarket
   price at decision, 4dp>,"pool":<pool price before, 4dp>,"after":<expected pool price after, 4dp or null>}`.
   `ref` may be `null` on claim/redeem maintenance memos sent while the Polymarket price is unavailable.
   Status changes: `{"v":1,"k":"status","m":"<market>","status":"opening|aligning|tracking|settled|manual",
   "why":"<short>"}`; web applies the latest status memo over the build-time registry snapshot.
   Web's activity feed = `getSignaturesForAddress(keeperWallet)` + parse memo logs (`Program log: Memo (len N): "..."`).
4. **Prices:** web reads Polymarket prices from the public CLOB (`https://clob.polymarket.com/midpoint?token_id=` or
   `/book`) and pool prices from chain via the SDK's market math (reserves rescaled to now).

## Devnet constants (from the pm-amm repo HACKATHON.md)
Program `GV1FMGHRYBjQLaghE5fnGuYCuCcpdt3GD5xEX3TwN16y`; mUSDC mint `3WQ8hCqTNwjrh8WzE2XyoZoUrd1miPcwWfMkmFPUMEWZ`
(6 dp); RPC `https://api.devnet.solana.com`; faucet `POST https://pm-amm-devnet.vercel.app/api/faucet`
(1,000 mUSDC + up to 0.2 SOL, 1 claim per wallet per hour). ~0.05 SOL rent per market created. SDK `@pm-amm/sdk`
0.2.0 on npm; the exact quote helpers (`marketState`, `quoteSwap`, `minOutput`) are only in upstream PR #7 (MIT) —
vendor them into `shared/` with attribution.

## Markets to mirror (budget ~1-2 devnet SOL total)
- Daily crypto Up/Down (BTC, ETH, SOL): a new pm-AMM market each day, seeded at Polymarket's price, settled from
  Polymarket's result each day -> live settlement during judging.
- 4-6 liquid long-dated event markets (end after 15 Dec where possible).
- 1 multi-outcome event as a pm-AMM group (2-8 legs) to show group coherence.

## Rules
- Devnet only; never a mainnet key or real funds. Polymarket read-only.
- Keys: keeper keypair file outside the repo (gitignored); never committed or logged.
- Everything built during the hackathon (from 2 Dec). Open-source parts declared in the README: @pm-amm/sdk (MIT),
  PR #7 quote helpers (MIT), burner-wallet kit (MIT).
