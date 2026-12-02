import { config } from "../src/config.ts";
import { loadWallet } from "../src/wallet.ts";
import { requestFaucet } from "../src/chain.ts";
const wallet = (await loadWallet(config().keypair)).publicKey.toBase58();
const response = await requestFaucet(wallet);
console.log(await response.text());
if (!response.ok) process.exitCode = 1;
