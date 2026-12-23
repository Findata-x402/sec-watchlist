// @ts-check
/** USDC amounts as integers (6 decimals), so no cap is ever compared in floating point. */

const DECIMALS = 6;
const UNIT = 10n ** BigInt(DECIMALS);

/**
 * "0.05" → 50000n atomic units of USDC.
 * @param {string | number} value
 * @param {string} [name] what the value is, for the error message
 * @returns {bigint}
 */
export function parseUsd(value, name = "amount") {
  const v = String(value).trim().replace(/^\$/, "");
  const m = /^(\d+)(?:\.(\d{1,6}))?$/.exec(v);
  if (!m) throw new Error(`${name}=${value} is not a USD amount (e.g. 0.05)`);
  return BigInt(m[1]) * UNIT + BigInt((m[2] ?? "").padEnd(DECIMALS, "0"));
}

/**
 * 50000n → "0.05"
 * @param {bigint} atomic
 * @returns {string}
 */
export function formatUsd(atomic) {
  const whole = atomic / UNIT;
  const frac = (atomic % UNIT).toString().padStart(DECIMALS, "0").replace(/0+$/, "");
  return frac ? `${whole}.${frac}` : `${whole}`;
}

/**
 * A price announced by the API (number or string) as atomic units, or null when it cannot be read.
 * @param {unknown} price
 * @returns {bigint | null}
 */
export function priceToAtomic(price) {
  if (typeof price !== "string" && typeof price !== "number") return null;
  try {
    return parseUsd(typeof price === "number" ? price.toFixed(DECIMALS) : price);
  } catch {
    return null;
  }
}
