# Mirror Markets

Mirror Markets mirrors Polymarket odds into Solana devnet pm-AMM pools. Its wallet creates and funds markets, trades the pools toward their references, recovers collateral, and settles final results. Polymarket access uses public Gamma and CLOB reads and a market-data WebSocket. The only external POST outside Solana RPC is the devnet faucet, used by the keeper and the funding script.

## Run on Windows

Use Node 22 LTS with native TypeScript stripping and the installed dependencies. Run these commands in PowerShell. For a new wallet, run the setup once. The keypair file is created exclusively outside the checkout. Protect it with your user account's filesystem permissions.

```powershell
Set-Location keeper   # from the repo root
if (!(Test-Path -LiteralPath .env)) { Copy-Item .env.example .env }
$env:KEEPER_KEYPAIR = Join-Path $env:USERPROFILE '.pricekeeper-devnet.keypair.json'
if (!(Test-Path -LiteralPath $env:KEEPER_KEYPAIR)) {
  node --experimental-strip-types scripts/new-wallet.ts $env:KEEPER_KEYPAIR
}
```

For a live dry run, set the following environment variable in the same shell. Stop with Ctrl+C. A dry run reads the live feeds and chain, prints JSON decisions and leaves the public snapshots and transaction journal untouched. For a new market it can preview initialization and seeding. Alignment and claims need a pool account to quote.

```powershell
$env:DRY_RUN = 'true'
npm.cmd start
```

For a real run, fund the same dedicated devnet wallet and switch modes. The faucet prints its response. Check that it succeeded and that the wallet can cover rent and the configured seeds before starting.

```powershell
node --experimental-strip-types --env-file=.env scripts/fund.ts
$env:DRY_RUN = 'false'
npm.cmd start
```

Use one live writer per wallet on one host. The keeper takes a local writer lock for that wallet. Keep its `.keeper-state.json` when restarting or moving it. This file accounts for committed mUSDC and pending transaction signatures. Preserve it together with the registry. If the journal has no entry for an existing keeper LP position, its confirmed deposit total becomes the opening exposure and its paid alignment budget is treated as exhausted. Fee-free inventory swaps remain available.

## Choose markets

Edit [mirrors.json](mirrors.json). The daily list includes BTC, ETH and SOL. The binary and group lists are initially empty. Supply verified market slugs for binary entries and a Gamma event slug for each group. A binary entry has the shape `{"slug":"<market-slug>"}`. A group entry has the shape `{"eventSlug":"<event-slug>","maxLegs":8}`.

A group uses the complete negative-risk event, with a common end time and a distinct condition ID for every outcome. Events exceeding `maxLegs` are skipped because omitting a possible winner would break pricing and settlement. Daily slugs use the closing date in New York and roll at noon Eastern. The keeper checks the current and next daily contracts. Up maps to YES, including when Gamma lists Down first. The slug and rollover rules are in EVPOLY `src/main.rs` lines 26070–26087 and 27234–27268.

## Configuration

The defaults are recorded in [.env.example](.env.example). Paths for the mirrors and registry are relative to the repository root. Currency settings are human mUSDC. Quotes and on-chain instructions use integer micro-USDC or outcome-token base units.

| Setting | Purpose and default |
| --- | --- |
| RPC_URL | Official Solana devnet HTTPS RPC. An alternative HTTPS host must identify devnet in its hostname and return the same genesis hash as the official endpoint. |
| FAST_PATH | Defaults to true. React to confirmed account updates for standalone binary and daily markets. Set false for loop-only trading. |
| WS_URL | Optional secure WebSocket endpoint. Defaults to RPC_URL with the WSS scheme and the same query string. Its host must match the RPC host or be api.devnet.solana.com. A host mismatch disables push trading and the slow loop continues. The keeper verifies the RPC genesis hash before subscribing. |
| SEND_URLS | Comma-separated HTTPS RPC endpoints for parallel copies of a signed push swap. When unset, defaults to `https://api.devnet.solana.com` if RPC_URL uses another host, or an empty list on the public host. Set an empty value to disable copies. Startup drops endpoints that fail devnet genesis verification. The keeper logs copy failures and reconciles the original signature through RPC_URL. |
| PROGRAM_ID, USDC_MINT | pm-AMM program and devnet mUSDC from PLAN.md. Startup requires both deployment addresses to match. |
| KEEPER_KEYPAIR | External wallet JSON path. Defaults to `.pricekeeper-devnet.keypair.json` in the home directory. |
| LOOP_SECS | Target interval between loop starts, 15 seconds. Each loop finishes before the next starts. |
| USDC_TRADE_GAP_PTS, FREE_SWAP_GAP_PTS | Minimum gaps in probability points, 3.0 for paid buys and 0.75 for outcome swaps. |
| TARGET_BAND_PTS | Stop 0.5 probability points short of the reference. |
| MAX_TRADE_USDC, MAX_MARKET_EXPOSURE_USDC | Maximum per swap and net capital committed per market, 25 and 1000 mUSDC. |
| FAUCET_BELOW_USDC | Request devnet funds below 2000 free mUSDC. The journal records each attempt. The keeper waits at least 61 minutes and honors a longer HTTP 429 Retry-After. |
| RESERVE_USDC | Keep 300 free mUSDC available for upcoming seeds when topping up pools. |
| TARGET_LIQUIDITY_USDC, TOPUP_CHUNK_USDC | Target 600 mUSDC in keeper LP deposits per tracking pool, adding at most 200 mUSDC per deposit. |
| SEED_LIQUIDITY_USDC | Initial standalone deposit or full follow-up group deposit, 100 mUSDC per pool. |
| GROUP_OPEN_SEED_USDC, ALIGN_MAX_USDC | Equal-price opening deposit and cumulative opening buy budget, 5 and 40 mUSDC per leg. |
| MAX_SPREAD, STALE_PRICE_SECS | Maximum YES ask minus bid in probability units, 0.06. Maximum time since the keeper observed the book, 120 seconds. Quiet WebSocket books are checked over REST at half that interval. |
| MIRRORS_FILE, REGISTRY_FILE | `keeper/mirrors.json` selects markets. `shared/registry.json` publishes mappings and statuses. |
| DRY_RUN | Defaults to false. Set true to log decisions without signing or sending. |

See the [keeper/web contract and devnet addresses](../PLAN.md).

## Decisions and settlement

- For standalone binary and daily markets in tracking, the push path sizes from the notified account, its validated Polymarket book and confirmed wallet balances. It uses the same output floor, caps and transaction memo. It journals the signed swap before submission, skips RPC preflight, and reconciles the signature in the background. A pending transaction holds its market. The slow loop handles all group legs, checks standalone markets using confirmed HTTP reads, and continues maintenance. The `fast_trade` log records notification and landing slots and epoch-millisecond receive, decision and submission times. `fast_skip` reports at most once per market per 30 seconds.
- The keeper uses a fresh WebSocket top of book when available. During startup, disconnects, or stale updates it computes the midpoint from the timestamped REST book. A missing side, a bid at or above the ask, conflicting levels at the same timestamp from either feed, or a WS frame received during a REST check blocks that timestamp. Trading resumes on a valid book with a strictly newer upstream timestamp. After a failed REST check, a successful REST validation or a strictly newer valid WS book restores eligibility. Staleness, clock skew and spread checks still apply.
- A standalone mirror opens at the midpoint rounded to basis points and clamped to the program's 100-9900 bps range. Creation requires more than 300 seconds to expiry because the on-chain check is strict. The registry records the deterministic PDA as `opening` before submission. Each initialization carries the mapping and creation-action memos. A standalone opening initializes and seeds in one transaction when the packet fits. For longer mappings, the keeper initializes first and rechecks the odds before sending a separate seed. Recovery uses the existing pool’s stored name.
- During tracking, the keeper first tries a fee-free swap using the overpriced outcome in its wallet. A paid buy must clear the USDC gap threshold. Integer bisection finds the largest input whose quoted post-swap odds stay on the permitted side of the target. The minimum output enforces both the 99% quote floor and the output boundary at the reference price at the effective liquidity expected 90 seconds later. The keeper checks the pool and book again immediately before submission. Quotes describe the expected execution at the observed state. Other traders and elapsed time can change the actual fill.
- Exposure counts seed deposits and gross USDC buy inputs, less confirmed pair redemptions and winnings, with a floor of zero. Inventory swaps commit no additional USDC and value each input token at its maximum payout for the per-trade cap. If a signature is missing after finalized blockhash expiry, the keeper charges its reserved debit. Only a confirmed or finalized failure for that exact signature waives the debit. Redemptions and winnings reduce exposure only on confirmed success.
- Group legs open at the program's equal seed odds. Alignment, funding and tracking target each leg’s reference divided by the sum of the raw references. While aligning, paid buys bypass the tracking threshold and respect the normal trade cap, the remaining cumulative alignment budget and the capital reserved for the follow-up deposit. Once every leg and the group sum are within `TARGET_BAND_PTS + 0.5` points of their respective reference values, the keeper simulates each follow-up deposit at the existing odds before sending it. A leg whose simulation exhausts the compute budget counts as funded at its opening seed. Confirmed LP deposit amounts prevent a repeat after interruption. The group then enters tracking. Group trade memos include the observed and expected sum of YES prices. Price quality and budgets can keep a group aligning across ticks.
- The keeper logs `low_sol` each loop below 0.3 SOL. Below 0.1 SOL it pauses market creation, paid swaps and new deposits, and requests the devnet faucet subject to the existing cooldown. Inventory swaps, settlement, claims and redemptions continue while the wallet can pay transaction fees.
- Each loop can top up one tracking pool within `TARGET_BAND_PTS` of its reference and with more than six hours left. Top-ups require a pool price from 15% through 85%. After a compute failure, a market becomes eligible for another simulation when its price moves back into that band. Current daily windows take priority, followed by binary markets and then groups. Group top-ups rotate through the least-funded legs and use normalized targets. Free cash excludes pending debits. Each top-up counts toward market exposure.
- LP residual claims and matched-pair redemptions each require at least one mUSDC of value. After a residual claim, the keeper reads balances at or beyond the confirmation slot before redeeming settled outcomes.
- An expired market can settle from closed Gamma data with UMA `resolved` and exact `["1","0"]` or `["0","1"]` prices. When the Gamma request fails or UMA status is missing or empty, a closed CLOB condition with exactly one winning token can supply the result. The keeper maps that token to the registry's YES token ID. A malformed Gamma response, a nonempty UMA status other than `resolved`, or conflicting results keep the market waiting. A resolved Gamma market with an ambiguous price pair and no CLOB winner enters manual status. A group needs exactly one YES winner among all final legs. The keeper records that leg on the group and cascades the result to each slot before claiming.
- Every transaction carries an SPL Memo. Each registry status change emits a status memo for the affected market, including each leg of a group. Confirmation uses `confirmed`. A definite failed transaction can be attempted once more if a fresh blockhash is available. An uncertain submission is reconciled by signature before another decision. A market error appears in the JSON-lines log and the loop proceeds.

The first real run publishes the public key in [shared/config.json](../shared/config.json). Market records and statuses are written by temporary-file rename in [shared/registry.json](../shared/registry.json). The signing key stays in the external wallet file.

## Offline checks and sources

```powershell
npm.cmd run typecheck
npm.cmd test
```

Tests use synthetic Gamma/CLOB fixtures, the installed SDK builders and mocked chain responses. The SDK and the vendored quote math are MIT-licensed. The PR #7 subset retains the upstream license in [shared/quote.ts](../shared/quote.ts). The SDK's group flow, instruction arguments and units are documented in its [installed API reference](node_modules/@pm-amm/sdk/llms.txt).
