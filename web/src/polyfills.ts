// Solana libs expect Node's Buffer. This must run before any of them load,
// which is why main.tsx imports it first and then loads the app dynamically
// (ESM imports are hoisted). See pm-amm HACKATHON.md / burner-wallet README.
import { Buffer } from "buffer";

const g = globalThis as unknown as { Buffer?: typeof Buffer };
if (!g.Buffer) g.Buffer = Buffer;
