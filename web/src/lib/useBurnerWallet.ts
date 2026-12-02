/**
 * React hook: a funded devnet burner wallet + a signing pm-AMM client.
 *
 * Copied from sparkfun-labs/pm-amm, examples/burner-wallet/useBurnerWallet.ts
 * (branch pr-6), MIT License, Copyright (c) sparkfun-labs/pm-amm contributors.
 * Changes: `enabled` flag (wait for the devnet check), a `fund()` retry and
 * `setBalances` so the app's own poll can update balances; "use client" and
 * the import/export helpers dropped (unused here).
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
  createBurnerClient,
  ensureFunded,
  getBalances,
  loadOrCreateBurner,
} from "./burner";

export type BurnerStatus = "loading" | "funding" | "ready" | "error";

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
    ensureFunded(connection, keypair.publicKey)
      .then(({ balances, fund }) => {
        if (cancelled) return;
        setBalances(balances);
        setLastFund(fund);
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

  /** Re-read balances (call after a trade). */
  const refresh = useCallback(async () => {
    if (keypair) setBalances(await getBalances(connection, keypair.publicKey));
  }, [connection, keypair]);

  /** Ask the faucet again (it tops up when the wallet is low; 1 claim per hour). */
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
    refresh,
    fund,
  };
}

export type BurnerWallet = ReturnType<typeof useBurnerWallet>;
