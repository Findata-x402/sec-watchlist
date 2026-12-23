// @ts-check
/**
 * What was paid today (UTC), kept on disk so the daily cap survives across runs
 * (a cron job starts from zero each time). Same format as findata-x402-mcp:
 *   { "eip155:8453": { "day": "2026-11-30", "atomic": "25000" } }
 * Re-read before each payment. An unreadable or corrupt record refuses payments
 * instead of silently resetting the day.
 */

import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

const utcDay = (/** @type {Date} */ d) => d.toISOString().slice(0, 10);

export class FileLedger {
  /**
   * @param {string} where path of the record
   * @param {string} network
   * @param {() => Date} [now]
   */
  constructor(where, network, now = () => new Date()) {
    this.where = where;
    this.network = network;
    this.now = now;
  }

  /** @returns {Record<string, { day: string, atomic: string }>} */
  read() {
    let raw;
    try {
      raw = readFileSync(this.where, "utf8");
    } catch (err) {
      if (/** @type {NodeJS.ErrnoException} */ (err).code === "ENOENT") return {};
      throw new Error(`cannot read the daily spending record ${this.where}: ${/** @type {Error} */ (err).message}`);
    }
    const bad = () => new Error(`the daily spending record ${this.where} is corrupt: payments are refused until it is fixed or deleted`);
    let data;
    try {
      data = JSON.parse(raw);
    } catch {
      throw bad();
    }
    if (!data || typeof data !== "object" || Array.isArray(data)) throw bad();
    for (const entry of Object.values(data)) {
      if (!entry || typeof entry.day !== "string" || typeof entry.atomic !== "string" || !/^\d+$/.test(entry.atomic)) throw bad();
    }
    return data;
  }

  /** Paid today (UTC) on this network. @returns {bigint} */
  spentToday() {
    const entry = this.read()[this.network];
    return entry && entry.day === utcDay(this.now()) ? BigInt(entry.atomic) : 0n;
  }

  /** @param {bigint} atomic */
  add(atomic) {
    const all = this.read();
    const day = utcDay(this.now());
    const entry = all[this.network];
    const before = entry && entry.day === day ? BigInt(entry.atomic) : 0n;
    all[this.network] = { day, atomic: (before + atomic).toString() };
    mkdirSync(dirname(this.where), { recursive: true, mode: 0o700 });
    const tmp = `${this.where}.${process.pid}.tmp`;
    writeFileSync(tmp, `${JSON.stringify(all)}\n`, { mode: 0o600 });
    renameSync(tmp, this.where); // atomic: a reader sees the old or the new record, never half of one
  }
}

/** In memory only (tests, --dry-run). */
export class MemoryLedger {
  where = "memory";
  /** @param {bigint} [atomic] */
  constructor(atomic = 0n) {
    this.atomic = atomic;
  }
  spentToday() {
    return this.atomic;
  }
  /** @param {bigint} atomic */
  add(atomic) {
    this.atomic += atomic;
  }
}
