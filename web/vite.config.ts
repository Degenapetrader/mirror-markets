import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

export default defineConfig({
  plugins: [react()],
  // Relative asset paths, so the static build works from any sub-path.
  base: "./",
  resolve: {
    // The Solana libs are peer deps of @pm-amm/sdk: exactly one copy of each,
    // or `PublicKey instanceof` checks break.
    dedupe: ["@solana/web3.js", "@anchor-lang/core", "@solana/spl-token"],
  },
  server: {
    // ../shared (config.json, registry.json) is imported at build time.
    fs: { allow: [".."] },
  },
  build: {
    target: "es2022",
    chunkSizeWarningLimit: 2000,
  },
});
