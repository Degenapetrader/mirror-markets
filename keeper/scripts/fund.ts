import { config } from "../src/config.ts";
import { loadWallet } from "../src/wallet.ts";
const wallet = (await loadWallet(config().keypair)).publicKey.toBase58();
const response = await fetch("https://pm-amm-devnet.vercel.app/api/faucet", {
  method: "POST", redirect: "error", headers: {"content-type": "application/json"}, body: JSON.stringify({wallet})
});
console.log(await response.text());
if (!response.ok) process.exitCode = 1;
