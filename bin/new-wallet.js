#!/usr/bin/env node
// @ts-check
/**
 * Create a dedicated wallet for findata-watch: a fresh key written to .env
 * (readable by you only), and its address printed for you to fund with a few
 * USDC on Base. The key is never printed.
 */

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";

const FILE = ".env";
const NAME = "FINDATA_WALLET_PRIVATE_KEY";

const existing = existsSync(FILE) ? readFileSync(FILE, "utf8") : "";
if (new RegExp(`^${NAME}=.+`, "m").test(existing)) {
  console.error(`${FILE} already holds ${NAME}: nothing was changed. Delete that line first to create another wallet.`);
  process.exit(1);
}

const key = generatePrivateKey();
const { address } = privateKeyToAccount(key);
writeFileSync(FILE, `${existing}${existing && !existing.endsWith("\n") ? "\n" : ""}${NAME}=${key}\n`, { mode: 0o600 });

console.log(`Wallet created: ${address}`);
console.log(`Its key is in ${FILE} (never commit this file).`);
console.log("Send it a few USDC on Base (not Ethereum mainnet). No ETH is needed.");
console.log("Then try: npm run check -- AAPL");
