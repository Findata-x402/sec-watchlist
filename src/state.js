// @ts-check
/**
 * What the watch remembers between runs, in one JSON file:
 *   - ids:       watchlist entry → the company the API resolved it to (asked once, free);
 *   - companies: company id → the metrics last seen, to tell what changed;
 *   - etags:     route → ETag of its last paid answer, to get a free 304 while it is unchanged;
 *   - last_run / last_run_at: UTC day and time of the last complete run.
 */

import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export const STATE_FILE = "state.json";
export const SPENDING_FILE = "spending.json";

/**
 * @typedef {object} State
 * @property {1} version
 * @property {string | null} last_run     YYYY-MM-DD
 * @property {string | null} last_run_at  ISO time
 * @property {Record<string, { id: string, name: string, ticker: string | null }>} ids
 * @property {Record<string, Record<string, unknown>>} companies
 * @property {Record<string, string>} etags
 */

/** @returns {State} */
export const emptyState = () => ({ version: 1, last_run: null, last_run_at: null, ids: {}, companies: {}, etags: {} });

/**
 * @param {string} dir
 * @returns {State}
 * @throws Error when the file exists and cannot be understood (it is never silently reset)
 */
export function loadState(dir) {
  const file = join(dir, STATE_FILE);
  let raw;
  try {
    raw = readFileSync(file, "utf8");
  } catch (err) {
    if (/** @type {NodeJS.ErrnoException} */ (err).code === "ENOENT") return emptyState();
    throw new Error(`cannot read the watch state ${file}: ${/** @type {Error} */ (err).message}`);
  }
  let data;
  try {
    data = JSON.parse(raw);
  } catch {
    throw new Error(`the watch state ${file} is not JSON: fix or delete it (deleting it makes the next run a full, paid refresh)`);
  }
  if (!data || typeof data !== "object" || data.version !== 1) {
    throw new Error(`the watch state ${file} has an unknown version: fix or delete it`);
  }
  return { ...emptyState(), ...data };
}

/**
 * @param {string} dir
 * @param {State} state
 */
export function saveState(dir, state) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = join(dir, STATE_FILE);
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
  renameSync(tmp, file);
}
