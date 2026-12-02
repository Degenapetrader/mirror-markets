/**
 * React hook: a funded devnet burner wallet + a signing pm-AMM client.
 *
 * Copied from sparkfun-labs/pm-amm, examples/burner-wallet/useBurnerWallet.ts
 * (branch pr-6), MIT License, Copyright (c) 2026 MattDgn (full notice in ./pmMath.ts).
 * Changes: `enabled` flag (wait for the devnet check), a `fund()` retry,
 * `setBalances` so the app's own poll can update balances, and fee SOL from
 * /api/sponsor right after the faucet funds the wallet (or on retry) while it
 * holds < LOW.sol; "use client" and the import/export helpers dropped.
 *
 * See burner.ts for the DEVNET-ONLY caveat.
 */
import { useCallback, useEffect, useMemo, useState } from "react";
import { Connection, Keypair } from "@solana/web3.js";
import type { PmAmmClient } from "@pm-amm/sdk";
import {
  DEVNET,
  type Balances,
  type FundResult,
  type SponsorResult,
  LOW,
  createBurnerClient,
  ensureFunded,
  getBalances,
  loadOrCreateBurner,
  sponsorBurner,
} from "./burner";

export type BurnerStatus = "loading" | "funding" | "ready" | "error";
export type SponsorState = SponsorResult | { phase: "idle" } | { phase: "requesting" };

export function useBurnerWallet(
  opts: { storageKey?: string; rpc?: string; enabled?: boolean } = {},
) {
  const { storageKey, rpc = DEVNET.rpc, enabled = true } = opts;
  const connection = useMemo(() => new Connection(rpc, "confirmed"), [rpc]);
  const [keypair, setKeypair] = useState<Keypair | null>(null);
  const [balances, setBalances] = useState<Balances | null>(null);
  const [status, setStatus] = useState<BurnerStatus>("loading");
  const [error, setError] = useState<string | null>(null);
  const [lastFund, setLastFund] = useState<FundResult | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [sponsor, setSponsor] = useState<SponsorState>({ phase: "idle" });

  // localStorage only exists in the browser: create/load after mount.
  useEffect(() => {
    if (enabled) setKeypair(loadOrCreateBurner(storageKey));
  }, [storageKey, enabled]);

  const client: PmAmmClient | null = useMemo(
    () => (keypair ? createBurnerClient(connection, keypair) : null),
    [connection, keypair],
  );

  // Fund on first load (and whenever the wallet changes), if it is low.
  useEffect(() => {
    if (!keypair) return;
    let cancelled = false;
    setStatus("funding");
    const owner = keypair.publicKey;
    (async () => {
      const { balances: before, fund } = await ensureFunded(connection, owner);
      if (cancelled) return;
      let balances = before;
      setBalances(balances);
      setLastFund(fund);
      // Fee SOL: right after the faucet funded this wallet, or when the user retries.
      if (balances.sol < LOW.sol && (fund?.funded || attempt > 0)) {
        setSponsor({ phase: "requesting" });
        const result = await sponsorBurner(owner);
        if (cancelled) return;
        setSponsor(result);
        if (result.phase === "sent") {
          // Confirmed by the endpoint; one short re-read in case this RPC node lags behind.
          balances = await getBalances(connection, owner);
          if (balances.sol === 0) {
            await new Promise((r) => setTimeout(r, 1500));
            balances = await getBalances(connection, owner);
          }
          if (cancelled) return;
          setBalances(balances);
        }
      }
      return { balances, fund };
    })()
      .then((r) => {
        if (cancelled || !r) return;
        const { balances, fund } = r;
        const empty = balances.sol === 0 || balances.usdc === 0;
        if (fund && !fund.funded && empty) {
          setError(fund.reason);
          setStatus("error");
        } else {
          setError(null);
          setStatus("ready");
        }
      })
      .catch((e: unknown) => {
        if (cancelled) return;
        setError(e instanceof Error ? e.message : String(e));
        setStatus("error");
      });
    return () => {
      cancelled = true;
    };
  }, [connection, keypair, attempt]);

  // A new wallet starts with no sponsor history.
  useEffect(() => setSponsor({ phase: "idle" }), [keypair]);

  /** Re-read balances (call after a trade). */
  const refresh = useCallback(async () => {
    if (keypair) setBalances(await getBalances(connection, keypair.publicKey));
  }, [connection, keypair]);

  /** Top up again: the faucet when low (1 claim per hour), then fee SOL if still below LOW.sol. */
  const fund = useCallback(() => setAttempt((n) => n + 1), []);

  // Keypair.publicKey returns a NEW PublicKey on every access: memoize it.
  const publicKey = useMemo(() => keypair?.publicKey ?? null, [keypair]);

  return {
    publicKey,
    client,
    connection,
    balances,
    setBalances,
    status,
    error,
    lastFund,
    sponsor,
    refresh,
    fund,
  };
}

export type BurnerWallet = ReturnType<typeof useBurnerWallet>;
