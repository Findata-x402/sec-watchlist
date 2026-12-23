// @ts-check
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { loadConfig } from "../src/config.js";
import { FileLedger, MemoryLedger } from "../src/ledger.js";
import { Budget, requirementProblems, signedProblems, USDC } from "../src/policy.js";
import { formatUsd, parseUsd, priceToAtomic } from "../src/usd.js";

const PAY_TO = "0xfc74B2F43bfF045E1C507d56729bD38Ab4106ade";
const cfg = { network: /** @type {const} */ ("eip155:8453"), expectedPayTo: PAY_TO, maxAtomicPerCall: 50_000n };
const good = { scheme: "exact", network: "eip155:8453", asset: USDC["eip155:8453"], amount: "25000", payTo: PAY_TO };

test("USD amounts are exact integers", () => {
  assert.equal(parseUsd("0.05"), 50_000n);
  assert.equal(parseUsd("$2"), 2_000_000n);
  assert.equal(parseUsd("0.000001"), 1n);
  assert.equal(formatUsd(25_000n), "0.025");
  assert.equal(formatUsd(2_000_000n), "2");
  assert.throws(() => parseUsd("0.0000001"), /not a USD amount/);
  assert.throws(() => parseUsd("-1"), /not a USD amount/);
  assert.equal(priceToAtomic(0.008), 8_000n);
  assert.equal(priceToAtomic("0.025"), 25_000n);
  assert.equal(priceToAtomic(undefined), null);
});

test("a requirement is paid only when every rule holds", () => {
  assert.deepEqual(requirementProblems(good, cfg), []);
  assert.match(requirementProblems({ ...good, payTo: "0x000000000000000000000000000000000000dEaD" }, cfg).join(), /is not the expected/);
  assert.match(requirementProblems({ ...good, asset: "0x000000000000000000000000000000000000dEaD" }, cfg).join(), /is not USDC/);
  assert.match(requirementProblems({ ...good, network: "eip155:1" }, cfg).join(), /network eip155:1/);
  assert.match(requirementProblems({ ...good, scheme: "upto" }, cfg).join(), /only exact/);
  assert.match(requirementProblems({ ...good, amount: "50001" }, cfg).join(), /above the per-call cap/);
  assert.match(requirementProblems({ ...good, amount: "0" }, cfg).join(), /not positive/);
  assert.match(requirementProblems({ ...good, amount: "1.5" }, cfg).join(), /not an integer/);
  // The address comparison ignores letter case, nothing else.
  assert.deepEqual(requirementProblems({ ...good, payTo: PAY_TO.toLowerCase() }, cfg), []);
});

test("what was signed must be what was checked", () => {
  const signed = { accepted: good, payload: { authorization: { to: PAY_TO, value: "25000" } } };
  assert.deepEqual(signedProblems(signed, good), []);
  assert.match(signedProblems({ ...signed, payload: { authorization: { to: PAY_TO, value: "9999999" } } }, good).join(), /signed value/);
  assert.match(signedProblems({ ...signed, payload: { authorization: { to: "0xbad", value: "25000" } } }, good).join(), /signed recipient/);
  assert.match(signedProblems({ accepted: good }, good).join(), /not an EIP-3009 authorization/);
  assert.match(signedProblems({ ...signed, accepted: { ...good, amount: "1" } }, good).join(), /differs from the checked one/);
});

test("the budget refuses beyond the run cap and the day cap, and releases what was not paid", () => {
  const budget = new Budget(100_000n, 150_000n, new MemoryLedger(60_000n));
  budget.reserve(50_000n);
  budget.commit(50_000n); // run 50k, day 110k
  assert.throws(() => budget.reserve(50_000n), /daily budget reached/);
  budget.reserve(40_000n); // run would be 90k, day 150k: allowed
  budget.release(40_000n);
  assert.throws(() => budget.reserve(60_000n), /run budget reached/);
  assert.equal(budget.spent, 50_000n);
});

test("the daily record survives across runs and refuses payments when corrupt", () => {
  const dir = mkdtempSync(join(tmpdir(), "findata-watch-"));
  const file = join(dir, "spending.json");
  const day1 = () => new Date("2026-12-22T10:00:00Z");
  new FileLedger(file, "eip155:8453", day1).add(30_000n);
  new FileLedger(file, "eip155:8453", day1).add(5_000n);
  assert.equal(new FileLedger(file, "eip155:8453", day1).spentToday(), 35_000n);
  assert.equal(new FileLedger(file, "eip155:8453", () => new Date("2026-12-23T00:00:01Z")).spentToday(), 0n);

  writeFileSync(file, "not json");
  const budget = new Budget(100_000n, 100_000n, new FileLedger(file, "eip155:8453", day1));
  assert.throws(() => budget.reserve(1n), /corrupt/);
  assert.equal(budget.spentToday(), null);
});

test("the configuration rejects a bad key, a plain-http API and a bad cap, without echoing the key", () => {
  assert.throws(() => loadConfig({ FINDATA_WALLET_PRIVATE_KEY: "0x1234" }), (err) => {
    assert.match(/** @type {Error} */ (err).message, /not a 32-byte hex private key/);
    assert.doesNotMatch(/** @type {Error} */ (err).message, /1234/);
    return true;
  });
  assert.throws(() => loadConfig({ FINDATA_API_URL: "http://evil.example" }), /must be https/);
  assert.throws(() => loadConfig({ FINDATA_MAX_USD_PER_CALL: "lots" }), /not a USD amount/);
  assert.throws(() => loadConfig({ FINDATA_NETWORK: "eip155:1" }), /FINDATA_NETWORK/);
  const cfgDefault = loadConfig({});
  assert.equal(cfgDefault.expectedPayTo, PAY_TO);
  assert.equal(cfgDefault.privateKey, undefined);
  assert.equal(cfgDefault.maxAtomicPerCall, 50_000n);
  assert.equal(loadConfig({ FINDATA_API_URL: "http://127.0.0.1:8080/" }).apiUrl, "http://127.0.0.1:8080");
});
