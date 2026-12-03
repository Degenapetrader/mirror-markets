# Mirror Markets

**Polymarket-priced prediction markets on Solana.** A keeper bot mirrors Polymarket markets onto
[pm-AMM](https://github.com/sparkfun-labs/pm-amm) pools on Solana devnet. It keeps every pool at Polymarket's live
odds and settles each market from Polymarket's final result.

**Live:** https://mirror-markets.vercel.app · **Demo video (70 s):** https://mirror-markets.vercel.app/demo.mp4

Built for the Solana *Perps and Prediction Markets* hackathon (December 2026). Devnet only: the money is mock USDC,
and Polymarket is only ever read, never traded.

## The problem

A pm-AMM pool has no price anchor and no oracle:
- a new market starts at a guess;
- every trade moves the price, and nothing pulls it back;
- someone has to resolve the market by hand.

## What Mirror Markets does

1. **Copy.** The keeper opens a pm-AMM market for each mirrored Polymarket market, at Polymarket's current price.
   The mirrors are:
   - daily BTC / ETH / SOL Up or Down;
   - long-dated event markets;
   - the 5-outcome January 2027 Fed decision, as a real pm-AMM group.
2. **Keep the price.** When someone trades a pool away from Polymarket's odds, the keeper trades it back:
   - it acts only when the gap beats the 2% fee;
   - it uses fee-free YES/NO swaps from its own inventory first;
   - it stops just short of the reference, so it never crosses it;
   - it reacts on push, not on a timer: it subscribes to each single-market pool, decides in milliseconds, and its
     correction lands about one second after the trade (measured: 3 slots on devnet).
3. **Keep groups whole.** pm-AMM groups must open at equal odds. The keeper opens them with a small pool, aligns each
   outcome to Polymarket, then adds liquidity, keeping the group at 100%.
4. **Settle.** When Polymarket's result is final (UMA resolved), the keeper resolves the Solana market the same way.
   Winners then claim 1 mUSDC per share.
5. **Show its work.** Every keeper transaction carries a JSON memo with the reason, for example: *Polymarket 52%,
   pool 60%, trading back*. The website reads these memos straight from the chain, with no backend.

The website gives every visitor a browser test wallet. The hackathon faucet funds it with mUSDC, and a small gas
sponsor adds the SOL for fees. Anyone can trade in one tap, then watch the keeper correct the price.

## Repo

| Path | What |
|---|---|
| `keeper/` | The bot (TypeScript, Node 22). See [keeper/README.md](keeper/README.md) for setup, settings and safety rules. |
| `web/` | The website (Vite + React) and `web/api/sponsor.ts` (fee-SOL sponsor, a Vercel function). |
| `shared/` | Quote math matching the program, the market registry, and the public keeper address. |
| `PLAN.md` | The keeper-to-website contract: memo formats and statuses. |

## Built during the hackathon

Everything in this repo was written from 2 December 2026. Open-source parts it uses, all MIT:
- [`@pm-amm/sdk`](https://www.npmjs.com/package/@pm-amm/sdk);
- the quote helpers from [sparkfun-labs/pm-amm PR #7](https://github.com/sparkfun-labs/pm-amm/pull/7);
- the pm-amm burner-wallet kit.

The program is the [Paradigm pm-AMM](https://www.paradigm.xyz/2024/11/pm-amm) by Moallemi & Robinson, as implemented by
sparkfun-labs/pm-amm. Along the way we also sent upstream fixes:
[#10](https://github.com/sparkfun-labs/pm-amm/pull/10) and [#11](https://github.com/sparkfun-labs/pm-amm/pull/11).

Not affiliated with Polymarket. MIT licence.
