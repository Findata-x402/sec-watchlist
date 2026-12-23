// @ts-check
/**
 * Configuration, from environment variables only. Parsed once at startup:
 * anything malformed stops the run with a clear message, never echoing the key.
 * No command-line flag can raise a spending cap.
 */

import { resolve } from "node:path";
import { parseUsd } from "./usd.js";

export const MAINNET = "eip155:8453";
export const TESTNET = "eip155:84532";
export const NETWORK_NAMES = { [MAINNET]: "Base", [TESTNET]: "Base Sepolia" };

/** Receiving address of the findata API on Base mainnet: its 402s must name it. */
export const FINDATA_MAINNET_PAYTO = "0xfc74B2F43bfF045E1C507d56729bD38Ab4106ade";
export const DEFAULT_API_URL = "https://api.findata-x402.com";

export const VERSION = "0.1.0";
export const USER_AGENT = `findata-watch/${VERSION}`;

/**
 * @typedef {object} Config
 * @property {string} apiUrl
 * @property {"eip155:8453" | "eip155:84532"} network
 * @property {`0x${string}` | undefined} privateKey  payer key; absent = nothing is ever paid
 * @property {bigint} maxAtomicPerCall
 * @property {bigint} maxAtomicPerRun
 * @property {bigint} maxAtomicPerDay
 * @property {string | undefined} expectedPayTo  the only address a payment may go to
 * @property {string} stateDir
 * @property {string | undefined} webhookUrl
 */

/**
 * FINDATA_WALLET_PRIVATE_KEY   payer key (0x + 64 hex) of a DEDICATED wallet holding a few USDC on Base.
 *                              Without it nothing is paid: free routes and --dry-run still work.
 * FINDATA_MAX_USD_PER_CALL     cap per payment (default 0.05)
 * FINDATA_MAX_USD_PER_RUN      cap on the total paid by one run of this program (default 0.50)
 * FINDATA_MAX_USD_PER_DAY      cap on the total paid per UTC day, kept on disk (default 2.00)
 * FINDATA_STATE_DIR            where the watch state and the daily spending record live (default ./.findata-watch)
 * FINDATA_WEBHOOK_URL          optional Slack-compatible webhook the watch report is posted to
 * FINDATA_API_URL              API base URL (default https://api.findata-x402.com)
 * FINDATA_NETWORK              eip155:8453 (Base, default) or eip155:84532 (Base Sepolia, tests)
 * FINDATA_EXPECTED_PAYTO       receiving address payments must go to (default on mainnet: findata's)
 *
 * @param {Record<string, string | undefined>} [env]
 * @returns {Config}
 */
export function loadConfig(env = process.env) {
  const get = (/** @type {string} */ k) => {
    const v = env[k]?.trim();
    return v ? v : undefined;
  };

  /** https only; plain http tolerated for localhost (tests): nobody on the network can redirect a payment. */
  const httpsUrl = (/** @type {string} */ name, /** @type {string} */ value) => {
    let parsed;
    try {
      parsed = new URL(value);
    } catch {
      throw new Error(`${name} is not a URL`);
    }
    if (parsed.protocol !== "https:" && !(parsed.protocol === "http:" && ["localhost", "127.0.0.1"].includes(parsed.hostname))) {
      throw new Error(`${name} must be https`);
    }
    return value;
  };

  const apiUrl = httpsUrl("FINDATA_API_URL", (get("FINDATA_API_URL") ?? DEFAULT_API_URL).replace(/\/+$/, ""));

  const network = get("FINDATA_NETWORK") ?? MAINNET;
  if (network !== MAINNET && network !== TESTNET) {
    throw new Error(`FINDATA_NETWORK must be ${MAINNET} or ${TESTNET} (got ${network})`);
  }

  /** @type {`0x${string}` | undefined} */
  let privateKey;
  const rawKey = get("FINDATA_WALLET_PRIVATE_KEY");
  if (rawKey) {
    const k = rawKey.startsWith("0x") ? rawKey : `0x${rawKey}`;
    if (!/^0x[0-9a-fA-F]{64}$/.test(k)) throw new Error("FINDATA_WALLET_PRIVATE_KEY is not a 32-byte hex private key");
    privateKey = /** @type {`0x${string}`} */ (k);
  }

  const expectedPayTo = get("FINDATA_EXPECTED_PAYTO") ?? (network === MAINNET ? FINDATA_MAINNET_PAYTO : undefined);
  if (expectedPayTo && !/^0x[0-9a-fA-F]{40}$/.test(expectedPayTo)) {
    throw new Error(`FINDATA_EXPECTED_PAYTO=${expectedPayTo} is not an address`);
  }

  const webhookUrl = get("FINDATA_WEBHOOK_URL");
  if (webhookUrl) httpsUrl("FINDATA_WEBHOOK_URL", webhookUrl);

  return {
    apiUrl,
    network,
    privateKey,
    maxAtomicPerCall: parseUsd(get("FINDATA_MAX_USD_PER_CALL") ?? "0.05", "FINDATA_MAX_USD_PER_CALL"),
    maxAtomicPerRun: parseUsd(get("FINDATA_MAX_USD_PER_RUN") ?? "0.50", "FINDATA_MAX_USD_PER_RUN"),
    maxAtomicPerDay: parseUsd(get("FINDATA_MAX_USD_PER_DAY") ?? "2.00", "FINDATA_MAX_USD_PER_DAY"),
    expectedPayTo,
    stateDir: resolve(get("FINDATA_STATE_DIR") ?? ".findata-watch"),
    webhookUrl,
  };
}
