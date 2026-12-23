// @ts-check
/**
 * The command line, end to end, against a local HTTP stand-in for the API.
 * Without a key and with --dry-run only: the payment libraries are never loaded.
 */

import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { after, before, test } from "node:test";
import { promisify } from "node:util";

const run = promisify(execFile);
const BIN = resolve("bin/findata-watch.js");

/** @type {import("node:http").Server} */
let server;
let url = "";
/** @type {string[]} */
const seen = [];

before(async () => {
  server = createServer((req, res) => {
    const u = new URL(req.url ?? "/", "http://x");
    seen.push(`${u.pathname}${u.search}`);
    const json = (/** @type {number} */ status, /** @type {unknown} */ body) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    };
    if (u.pathname === "/resolve") {
      const q = u.searchParams.get("q");
      return json(200, { candidates: q === "ZZZZ" ? [] : [{ id: `us_${q}`, ticker: q, name: `${q} Corp`, match: "ticker", in_universe: true }] });
    }
    if (u.pathname === "/changes") return json(200, { changes: [], next_offset: null });
    if (u.pathname === "/compare") return json(402, { error: "payment_required", status: 402, price_usd: 0.004 * String(u.searchParams.get("ids")).split(",").length });
    if (u.pathname.endsWith("/verdict")) return json(402, { error: "payment_required", status: 402, price_usd: "0.001" });
    return json(404, { error: "not_found", message: "no such route", status: 404 });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", () => r(undefined)));
  url = `http://127.0.0.1:${/** @type {import("node:net").AddressInfo} */ (server.address()).port}`;
});
after(() => new Promise((r) => server.close(() => r(undefined))));

/** @param {string[]} args @param {Record<string, string>} [env] @param {string} [cwd] */
const cli = (args, env = {}, cwd = mkdtempSync(join(tmpdir(), "findata-watch-cli-"))) =>
  run(process.execPath, [BIN, ...args], { cwd, env: { PATH: process.env.PATH ?? "", FINDATA_API_URL: url, ...env } }).then((r) => ({ ...r, cwd }));

test("help and version need no configuration", async () => {
  assert.match((await cli(["--help"])).stdout, /findata-watch check <ticker/);
  assert.match((await cli(["--version"])).stdout, /^\d+\.\d+\.\d+\n$/);
});

test("check without a wallet reports the price and pays nothing", async () => {
  const { stdout, stderr } = await cli(["check", "NVDA"]);
  assert.match(stderr, /no wallet \(FINDATA_WALLET_PRIVATE_KEY is unset\)/);
  assert.match(stdout, /# NVDA: pre-trade check/);
  assert.match(stdout, /Not paid \(no wallet configured\)\n- GET \/company\/us_NVDA\/verdict: \$0\.001/);
});

test("watch --dry-run prices the run, writes the report, and leaves no state behind", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "findata-watch-cli-"));
  writeFileSync(join(cwd, "watchlist.txt"), "AAPL\nMSFT # second\nNVDA\nZZZZ\n");
  const summary = join(cwd, "summary.md");
  const { stdout, stderr } = await cli(["watch", "--dry-run", "--out", "report.md"], { GITHUB_STEP_SUMMARY: summary }, cwd);
  assert.match(stderr, /dry run: nothing will be paid/);
  assert.match(stdout, /3 companies watched; 3 asked this run/);
  assert.match(stdout, /ZZZZ: no exact covered match/);
  assert.match(stdout, /GET \/compare\?ids=us_AAPL,us_MSFT,us_NVDA: \$0\.012/);
  assert.equal(readFileSync(join(cwd, "report.md"), "utf8"), stdout);
  assert.equal(readFileSync(summary, "utf8"), stdout);
  assert.equal(existsSync(join(cwd, ".findata-watch")), false);
});

test("--json prints the result and the quotes as JSON", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "findata-watch-cli-"));
  writeFileSync(join(cwd, "my-list.txt"), "AAPL MSFT");
  const { stdout } = await cli(["watch", "--dry-run", "--json", "--list", "my-list.txt"], {}, cwd);
  const parsed = JSON.parse(stdout);
  assert.equal(parsed.result.watched, 2);
  assert.deepEqual(parsed.quotes, [{ route: "GET /compare?ids=us_AAPL,us_MSFT", priceAtomic: "0.008" }]);
});

test("a .env file is read, and the environment wins over it", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "findata-watch-cli-"));
  writeFileSync(join(cwd, ".env"), "FINDATA_MAX_USD_PER_CALL=not-a-number\n");
  await assert.rejects(cli(["check", "NVDA"], {}, cwd), /FINDATA_MAX_USD_PER_CALL=not-a-number is not a USD amount/);
  assert.match((await cli(["check", "NVDA"], { FINDATA_MAX_USD_PER_CALL: "0.01" }, cwd)).stdout, /# NVDA/);
});

test("mistakes are refused with a clear message and a failing exit code", async () => {
  await assert.rejects(cli(["frobnicate"]), /unknown command "frobnicate"/);
  await assert.rejects(cli(["check"]), /check needs a ticker/);
  await assert.rejects(cli(["watch", "--list", "missing.txt"]), /cannot read the watchlist/);
  await assert.rejects(cli(["watch", "--events", "severe"]), /--events must be one of/);
  await assert.rejects(cli(["watch", "--chunk", "1"]), /--chunk must be a whole number between 2 and 50/);
  await assert.rejects(cli(["check", "NVDA"], { FINDATA_API_URL: "http://example.com" }), /FINDATA_API_URL must be https/);
  // A malformed key stops the run without echoing it.
  await assert.rejects(cli(["check", "NVDA"], { FINDATA_WALLET_PRIVATE_KEY: "0xdeadbeef" }), (err) => {
    assert.match(/** @type {any} */ (err).stderr, /not a 32-byte hex private key/);
    assert.doesNotMatch(/** @type {any} */ (err).stderr, /deadbeef/);
    return true;
  });
});
