// @ts-check
/** The watchlist: one ticker (or 10-digit SEC CIK) per line; `#` starts a comment; commas and spaces also separate. */

import { readFileSync } from "node:fs";

/**
 * "brk.b" → "BRK-B" (the API writes dotted tickers with a dash).
 * @param {string} entry
 * @returns {string}
 */
export const normalizeTicker = (entry) => entry.trim().toUpperCase().replace(/\./g, "-");

/**
 * @param {string} text
 * @returns {string[]} normalized, de-duplicated, in file order
 * @throws Error on an entry that is neither a ticker nor a CIK
 */
export function parseWatchlist(text) {
  const out = [];
  const seen = new Set();
  for (const line of text.split(/\r?\n/)) {
    for (const raw of line.replace(/#.*$/, "").split(/[\s,;]+/)) {
      if (!raw) continue;
      const t = normalizeTicker(raw);
      if (!/^[A-Z0-9][A-Z0-9-]{0,11}$/.test(t)) throw new Error(`watchlist entry "${raw}" is not a ticker or a CIK`);
      if (!seen.has(t)) {
        seen.add(t);
        out.push(t);
      }
    }
  }
  return out;
}

/** @param {string} file @returns {string[]} */
export function readWatchlist(file) {
  let text;
  try {
    text = readFileSync(file, "utf8");
  } catch (err) {
    throw new Error(`cannot read the watchlist ${file}: ${/** @type {Error} */ (err).message}`);
  }
  return parseWatchlist(text);
}
