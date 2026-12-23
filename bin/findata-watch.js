#!/usr/bin/env node
// @ts-check
/**
 * findata-watch: a pre-trade check and a watchlist monitor on SEC fundamentals,
 * paid per call in USDC over x402 (https://api.findata-x402.com).
 */

import { randomUUID } from "node:crypto";
import { appendFileSync, existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";

import { runCheck } from "../src/check.js";
import { FindataClient } from "../src/client.js";
import { loadConfig, NETWORK_NAMES, VERSION } from "../src/config.js";
import { FileLedger, MemoryLedger } from "../src/ledger.js";
import { postWebhook } from "../src/notify.js";
import { makePayer } from "../src/payer.js";
import { Budget } from "../src/policy.js";
import { renderCheck, renderWatch } from "../src/report.js";
import { loadState, saveState, SPENDING_FILE } from "../src/state.js";
import { formatUsd } from "../src/usd.js";
import { runWatch } from "../src/watch.js";
import { readWatchlist } from "../src/watchlist.js";

const HELP = `findata-watch ${VERSION}

  findata-watch check <ticker | CIK | "company name"> [--deep]
      Who the company is (free), then its verdict: healthy, watch or distress.
      --deep adds financials, anomalies, red flags and revised figures.

  findata-watch watch [--list watchlist.txt]
      What changed on your watchlist since the last run. Pays only for the
      companies with a new filing, never seen, or not refreshed for --refresh-days.
      --events <severity>   also list SEC events at or above: info, low, medium, high, critical
      --briefs <n>          buy the detail of up to n companies whose signals changed (default 0)
      --refresh-days <n>    refresh a company's figures when they are this old (default 30; 0 = never)
      --min-score-delta <n> smallest health score move reported (default 5)
      --chunk <n>           companies per /compare call, 2 to 50 (default 10)
      --full                refresh the whole list now

  Common options
      --dry-run   pay nothing: free routes are called, paid routes only report their price
      --json      print the result as JSON instead of Markdown
      --out <f>   also write the report to a file

  Environment (a .env file in the current directory is read)
      FINDATA_WALLET_PRIVATE_KEY   key of a DEDICATED wallet holding a few USDC on Base
      FINDATA_MAX_USD_PER_CALL     default 0.05
      FINDATA_MAX_USD_PER_RUN      default 0.50
      FINDATA_MAX_USD_PER_DAY      default 2.00
      FINDATA_STATE_DIR            default ./.findata-watch
      FINDATA_WEBHOOK_URL          optional Slack-compatible webhook for the watch report
`;

const log = (/** @type {string} */ msg) => process.stderr.write(`findata-watch: ${msg}\n`);

/** JSON.stringify that survives bigint amounts. */
const toJson = (/** @type {unknown} */ value) => JSON.stringify(value, (_k, v) => (typeof v === "bigint" ? formatUsd(v) : v), 2);

/** @param {string | undefined} raw @param {string} name @param {number} min @param {number} max */
function int(raw, name, min, max) {
  if (raw === undefined) return undefined;
  if (!/^\d+$/.test(raw) || Number(raw) < min || Number(raw) > max) throw new Error(`--${name} must be a whole number between ${min} and ${max}`);
  return Number(raw);
}

async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      deep: { type: "boolean", default: false },
      list: { type: "string", default: "watchlist.txt" },
      events: { type: "string" },
      briefs: { type: "string" },
      "refresh-days": { type: "string" },
      "min-score-delta": { type: "string" },
      chunk: { type: "string" },
      full: { type: "boolean", default: false },
      "dry-run": { type: "boolean", default: false },
      json: { type: "boolean", default: false },
      out: { type: "string" },
      help: { type: "boolean", short: "h", default: false },
      version: { type: "boolean", default: false },
    },
  });
  const [command, ...rest] = positionals;
  if (values.version) return void process.stdout.write(`${VERSION}\n`);
  if (values.help || !command || command === "help") return void process.stdout.write(HELP);
  if (command !== "check" && command !== "watch") throw new Error(`unknown command "${command}" (check, watch)`);

  // The key and the caps come from the environment only; .env is a convenience for local runs.
  if (existsSync(".env")) process.loadEnvFile(".env");
  const cfg = loadConfig(process.env);
  const dryRun = values["dry-run"];

  const payer = dryRun ? undefined : await makePayer(cfg);
  const ledger = payer ? new FileLedger(join(cfg.stateDir, SPENDING_FILE), cfg.network) : new MemoryLedger();
  const budget = new Budget(cfg.maxAtomicPerRun, cfg.maxAtomicPerDay, ledger);
  const client = new FindataClient({ cfg, budget, payer, dryRun, sessionId: randomUUID() });
  log(
    dryRun
      ? "dry run: nothing will be paid"
      : payer
        ? `paying from ${payer.address} on ${NETWORK_NAMES[cfg.network]}, up to $${formatUsd(cfg.maxAtomicPerCall)} a call, $${formatUsd(cfg.maxAtomicPerRun)} this run, $${formatUsd(cfg.maxAtomicPerDay)} a day`
        : "no wallet (FINDATA_WALLET_PRIVATE_KEY is unset): paid routes only report their price",
  );

  /** @type {unknown} */
  let result;
  let report;
  if (command === "check") {
    const query = rest.join(" ").trim();
    if (!query) throw new Error('check needs a ticker, a CIK or a company name, e.g. findata-watch check NVDA');
    const checked = await runCheck({ client, query, deep: values.deep });
    result = checked;
    report = renderCheck(checked, client);
  } else {
    const severities = ["info", "low", "medium", "high", "critical"];
    if (values.events !== undefined && !severities.includes(values.events)) throw new Error(`--events must be one of ${severities.join(", ")}`);
    const options = {
      full: values.full,
      events: values.events ?? null,
      maxBriefs: int(values.briefs, "briefs", 0, 20),
      refreshDays: int(values["refresh-days"], "refresh-days", 0, 3650),
      minScoreDelta: int(values["min-score-delta"], "min-score-delta", 0, 100),
      chunk: int(values.chunk, "chunk", 2, 50),
    };
    const tickers = readWatchlist(values.list);
    const state = loadState(cfg.stateDir);
    let watched;
    try {
      watched = await runWatch({ client, state, tickers, options });
    } finally {
      // Whatever was bought before a failure is kept: it is not bought twice.
      if (!dryRun) saveState(cfg.stateDir, state);
    }
    result = watched;
    report = renderWatch(watched, client);
    if (cfg.webhookUrl && !dryRun && (watched.changed.length || watched.events.length || watched.warnings.length)) {
      const failure = await postWebhook(cfg.webhookUrl, report);
      if (failure) log(`report not posted: ${failure}`);
    }
  }

  const output = values.json ? toJson({ result, receipts: client.receipts, quotes: client.quotes }) : report;
  process.stdout.write(`${output}\n`);
  if (values.out) writeFileSync(values.out, `${output}\n`);
  if (process.env.GITHUB_STEP_SUMMARY && !values.json) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${report}\n`);
}

main().catch((err) => {
  log(`error: ${err instanceof Error ? err.message : String(err)}`);
  process.exitCode = 1;
});
