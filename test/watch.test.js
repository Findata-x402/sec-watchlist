// @ts-check
import assert from "node:assert/strict";
import { test } from "node:test";

import { renderWatch } from "../src/report.js";
import { emptyState } from "../src/state.js";
import { chunks, diffCompany, runWatch } from "../src/watch.js";
import { parseWatchlist } from "../src/watchlist.js";
import { fakeApi, makeClient } from "./helpers/fake.js";

/** A fake API holding a few companies, whose metrics and filings the tests change between runs. */
function world() {
  const api = fakeApi();
  /** @type {Record<string, any>} */
  const companies = {
    us_AAPL: { id: "us_AAPL", name: "Apple Inc.", ticker: "AAPL", health_score: 82, piotroski: 7, altman_zone: "safe", accruals_flag: "cash_backed", period_end_date: "2026-09-26" },
    us_MSFT: { id: "us_MSFT", name: "Microsoft Corp", ticker: "MSFT", health_score: 90, piotroski: 8, altman_zone: "safe", accruals_flag: "cash_backed", period_end_date: "2026-09-30" },
    "us_BRK-B": { id: "us_BRK-B", name: "Berkshire Hathaway", ticker: "BRK-B", health_score: 70, piotroski: 6, altman_zone: null, accruals_flag: null, period_end_date: "2026-09-30" },
    us_NVDA: { id: "us_NVDA", name: "NVIDIA Corp", ticker: "NVDA", health_score: 95, piotroski: 8, altman_zone: "safe", accruals_flag: "moderate", period_end_date: "2026-10-25" },
  };
  const w = { api, companies, changes: /** @type {any[]} */ ([]), events: /** @type {any[]} */ ([]), version: 1 };
  api.state.routes["/resolve"] = (url) => {
    const q = String(url.searchParams.get("q"));
    const hit = Object.values(companies).find((c) => c.ticker === q);
    if (hit) return { body: { query: q, count: 1, candidates: [{ id: hit.id, ticker: hit.ticker, name: hit.name, match: "ticker", in_universe: true }] } };
    if (q === "TSM") return { body: { query: q, count: 1, candidates: [{ id: null, ticker: "TSM", name: "Taiwan Semiconductor", match: "ticker", in_universe: false }] } };
    if (q === "APPL") return { body: { query: q, count: 1, candidates: [{ id: "us_AAPL", ticker: "AAPL", name: "Apple Inc.", match: "name", in_universe: true }] } };
    return { body: { query: q, count: 0, candidates: [] } };
  };
  api.state.routes["/changes"] = () => ({ body: { changes: w.changes, next_offset: null } });
  api.state.routes["/compare"] = (url) => {
    const ids = String(url.searchParams.get("ids")).split(",");
    return { price: String(4000 * ids.length), etag: `"v${w.version}"`, body: { count: ids.length, companies: ids.map((id) => companies[id]) } };
  };
  api.state.routes["/events"] = () => ({ price: "10000", body: { events: w.events } });
  for (const id of Object.keys(companies)) {
    api.state.routes[`/company/${encodeURIComponent(id)}/brief`] = { price: "25000", body: { id, red_flags: [{ kind: "filing_event", types: ["auditor_change"], severity: "high", date: "2026-12-20", form: "8-K", url: "https://sec.example/x" }] } };
  }
  return w;
}

const paidPaths = (/** @type {ReturnType<typeof fakeApi>} */ api) => api.state.seen.filter((s) => s.paid).map((s) => s.path);
const day = (/** @type {string} */ d) => new Date(`${d}T13:00:00Z`);

test("the watchlist accepts tickers, CIKs, comments and separators", () => {
  assert.deepEqual(parseWatchlist("aapl, msft\n# a comment\nbrk.b   0000320193 # trailing\nAAPL\n"), ["AAPL", "MSFT", "BRK-B", "0000320193"]);
  assert.throws(() => parseWatchlist("AAPL\n$$$"), /not a ticker/);
});

test("chunks never leave a lone company, which /compare would refuse", () => {
  assert.deepEqual(chunks(["a", "b", "c", "d", "e"], 2), [["a", "b"], ["c", "d", "e"]]);
  assert.deepEqual(chunks(["a", "b", "c", "d"], 2), [["a", "b"], ["c", "d"]]);
  assert.deepEqual(chunks(["a", "b"], 10), [["a", "b"]]);
  assert.deepEqual(chunks([], 10), []);
});

test("a change is a different value, or a health score move of at least the threshold", () => {
  const prev = { health_score: 82, piotroski: 7, altman_zone: "safe", accruals_flag: "cash_backed", period_end_date: "2026-06-27" };
  assert.deepEqual(diffCompany(undefined, prev, 5), []);
  assert.deepEqual(diffCompany(prev, { ...prev, health_score: 79 }, 5), []);
  assert.deepEqual(diffCompany(prev, { ...prev, health_score: 74, altman_zone: "grey" }, 5), [
    { field: "health_score", from: 82, to: 74 },
    { field: "altman_zone", from: "safe", to: "grey" },
  ]);
  assert.deepEqual(diffCompany(prev, { ...prev, health_score: null }, 5), [{ field: "health_score", from: 82, to: null }]);
});

test("first run: every covered company is bought once and becomes the baseline", async () => {
  const w = world();
  const { client } = makeClient(w.api);
  const state = emptyState();
  const result = await runWatch({ client, state, tickers: ["AAPL", "MSFT", "BRK-B", "TSM", "APPL", "ZZZZ"], now: day("2026-12-22") });

  assert.equal(result.watched, 3);
  assert.deepEqual(result.firstSeen.map((o) => o.ticker).sort(), ["AAPL", "BRK-B", "MSFT"]);
  assert.equal(result.changed.length, 0);
  // Not covered, a fuzzy name match and an unknown entry are reported, never watched by guesswork.
  assert.deepEqual(result.unresolved.map((u) => u.entry), ["TSM", "APPL", "ZZZZ"]);
  assert.match(String(result.unresolved[1].suggestion), /AAPL \(Apple Inc\.\)/);
  assert.deepEqual(paidPaths(w.api), ["/compare?ids=us_AAPL,us_BRK-B,us_MSFT"]);
  assert.equal(client.spent, 12_000n);
  assert.equal(state.last_run, "2026-12-22");
  assert.equal(state.companies.us_AAPL.health_score, 82);
  assert.equal(Object.keys(state.ids).length, 3);
});

test("next run: only the company with a new filing is bought, and its change is reported", async () => {
  const w = world();
  const state = emptyState();
  await runWatch({ client: makeClient(w.api).client, state, tickers: ["AAPL", "MSFT", "BRK-B"], now: day("2026-12-22") });

  w.api.state.seen.length = 0;
  w.version = 2;
  Object.assign(w.companies.us_AAPL, { health_score: 74, altman_zone: "grey", period_end_date: "2026-12-26" });
  w.changes = [
    { id: "us_AAPL", ticker: "AAPL", name: "Apple Inc.", form: "10-Q", period_end: "2026-12-26", filing_date: "2026-12-23", available_at: "2026-12-23T09:00:00Z", accession_number: "0000320193-26-000123" },
    { id: "us_XOM", ticker: "XOM", name: "Exxon Mobil", form: "10-Q", period_end: "2026-09-30", filing_date: "2026-12-23", available_at: "2026-12-23T09:00:00Z", accession_number: "x" },
  ];
  const { client } = makeClient(w.api);
  const result = await runWatch({ client, state, tickers: ["AAPL", "MSFT", "BRK-B"], now: day("2026-12-23") });

  // /resolve is not asked again; /compare needs two companies, so one comes along.
  assert.equal(w.api.state.seen.filter((s) => s.path.startsWith("/resolve")).length, 0);
  assert.deepEqual(paidPaths(w.api), ["/compare?ids=us_AAPL,us_BRK-B"]);
  assert.equal(client.spent, 8_000n);
  assert.deepEqual(result.filings.map((f) => f.ticker), ["AAPL"]);
  assert.equal(result.changed.length, 1);
  assert.deepEqual(result.changed[0].changes.map((c) => c.field), ["health_score", "altman_zone", "period_end_date"]);

  const report = renderWatch(result, client);
  assert.match(report, /\*\*AAPL\*\* Apple Inc\.: health_score 82 → 74; altman_zone safe → grey/);
  assert.match(report, /10-Q, period ending 2026-12-26, filed 2026-12-23/);
  assert.match(report, /Total this run: \$0\.008/);
  assert.match(report, /not investment advice/);
});

test("a filing already reflected in what was bought is not bought again", async () => {
  const w = world();
  const state = emptyState();
  w.changes = [{ id: "us_AAPL", ticker: "AAPL", name: "Apple Inc.", form: "10-Q", period_end: "2026-09-26", filing_date: "2026-12-22", available_at: "2026-12-22T09:00:00Z" }];
  await runWatch({ client: makeClient(w.api).client, state, tickers: ["AAPL", "MSFT"], now: day("2026-12-22") });
  w.api.state.seen.length = 0;
  const { client } = makeClient(w.api);
  // Same day again, then the next day with the same /changes window: nothing new, nothing paid.
  for (const d of ["2026-12-22", "2026-12-23"]) {
    const result = await runWatch({ client, state, tickers: ["AAPL", "MSFT"], now: new Date(`${d}T18:00:00Z`) });
    assert.equal(result.asked, 0, d);
    assert.equal(result.filings.length, 0, d);
  }
  assert.deepEqual(paidPaths(w.api), []);
  assert.equal(client.spent, 0n);
});

test("old figures are asked again, and an unchanged answer is free", async () => {
  const w = world();
  const state = emptyState();
  await runWatch({ client: makeClient(w.api).client, state, tickers: ["AAPL", "MSFT"], now: day("2026-11-01") });
  w.api.state.seen.length = 0;

  // 20 days later: nothing is stale yet.
  let run = makeClient(w.api);
  let result = await runWatch({ client: run.client, state, tickers: ["AAPL", "MSFT"], now: day("2026-11-21") });
  assert.equal(result.asked, 0);

  // 31 days later: both are asked with the stored ETag, the answer is unchanged.
  run = makeClient(w.api);
  result = await runWatch({ client: run.client, state, tickers: ["AAPL", "MSFT"], now: day("2026-12-02") });
  assert.equal(result.asked, 2);
  assert.equal(result.unchanged, 2);
  assert.deepEqual(paidPaths(w.api), []);
  assert.equal(String(state.companies.us_AAPL.seen_at).slice(0, 10), "2026-12-02");

  // --refresh-days 0 turns the safety net off; --full buys everything whatever its age.
  w.version = 2;
  run = makeClient(w.api);
  result = await runWatch({ client: run.client, state, tickers: ["AAPL", "MSFT"], options: { refreshDays: 0 }, now: day("2027-02-15") });
  assert.equal(result.asked, 0);
  run = makeClient(w.api);
  result = await runWatch({ client: run.client, state, tickers: ["AAPL", "MSFT"], options: { full: true }, now: day("2027-02-16") });
  assert.deepEqual(paidPaths(w.api), ["/compare?ids=us_AAPL,us_MSFT"]);
});

test("a run cut short by a cap keeps what it bought and resumes without paying twice", async () => {
  const w = world();
  const state = emptyState();
  const tickers = ["AAPL", "MSFT", "BRK-B", "NVDA"];
  const first = makeClient(w.api, { env: { FINDATA_MAX_USD_PER_RUN: "0.01" } });
  const result = await runWatch({ client: first.client, state, tickers, options: { chunk: 2 }, now: day("2026-12-22") });
  assert.equal(result.complete, false);
  assert.match(result.warnings.join(), /run budget reached/);
  assert.equal(first.client.spent, 8_000n);
  assert.equal(state.last_run, null);
  assert.deepEqual(Object.keys(state.companies).sort(), ["us_AAPL", "us_BRK-B"]);
  assert.match(renderWatch(result, first.client), /This run is incomplete/);

  w.api.state.seen.length = 0;
  const second = makeClient(w.api);
  const resumed = await runWatch({ client: second.client, state, tickers, options: { chunk: 2 }, now: day("2026-12-23") });
  assert.equal(resumed.complete, true);
  assert.deepEqual(paidPaths(w.api), ["/compare?ids=us_MSFT,us_NVDA"]);
  assert.equal(state.last_run, "2026-12-23");
});

test("--dry-run buys nothing and remembers nothing it did not learn for free", async () => {
  const w = world();
  const state = emptyState();
  const { client } = makeClient(w.api, { dryRun: true });
  const result = await runWatch({ client, state, tickers: ["AAPL", "MSFT"], options: { events: "high" }, now: day("2026-12-22") });
  assert.deepEqual(paidPaths(w.api), []);
  assert.deepEqual(client.quotes.map((q) => [q.route, q.priceAtomic]), [
    ["GET /compare?ids=us_AAPL,us_MSFT", 8_000n],
    ["GET /events?since=2026-12-15&min_severity=high&limit=500", 10_000n],
  ]);
  assert.deepEqual(state.companies, {});
  assert.equal(state.last_run, null);
  assert.match(renderWatch(result, client), /Would be paid \(dry run, nothing was paid\)[\s\S]*Total: \$0\.018/);
});

test("events are listed for watched companies only, and only once", async () => {
  const w = world();
  const state = emptyState();
  await runWatch({ client: makeClient(w.api).client, state, tickers: ["AAPL", "MSFT"], now: day("2026-12-22") });
  w.events = [
    { company: { id: "us_AAPL", name: "Apple Inc.", ticker: "AAPL" }, form: "8-K", filing_date: "2026-12-22", available_at: "2026-12-22T09:00:00Z", event_types: ["executive_change"], severity: "high", url: null },
    { company: { id: "us_AAPL", name: "Apple Inc.", ticker: "AAPL" }, form: "8-K", filing_date: "2026-12-23", available_at: "2026-12-23T08:00:00Z", event_types: ["auditor_change"], severity: "critical", url: "https://sec.example/8k" },
    { company: { id: "us_XOM", name: "Exxon Mobil", ticker: "XOM" }, form: "8-K", filing_date: "2026-12-23", available_at: "2026-12-23T08:00:00Z", event_types: ["impairment"], severity: "high", url: null },
  ];
  const { client } = makeClient(w.api);
  const result = await runWatch({ client, state, tickers: ["AAPL", "MSFT"], options: { events: "high" }, now: day("2026-12-23") });
  // The first event predates the last complete run; the third is not on the list.
  assert.deepEqual(result.events.map((e) => e.event_types[0]), ["auditor_change"]);
  assert.equal(client.spent, 10_000n);
  assert.match(renderWatch(result, client), /SEC events, severity high or above \(1\)[\s\S]*auditor_change, severity critical https:\/\/sec\.example\/8k/);
});

test("briefs are bought only when asked, only for signal changes, within the limit", async () => {
  const w = world();
  const state = emptyState();
  await runWatch({ client: makeClient(w.api).client, state, tickers: ["AAPL", "MSFT", "NVDA"], now: day("2026-12-22") });
  w.api.state.seen.length = 0;
  w.version = 2;
  w.companies.us_AAPL.altman_zone = "grey";
  w.companies.us_NVDA.accruals_flag = "high_accruals";
  w.companies.us_MSFT.period_end_date = "2026-12-31"; // a new period alone is not a signal change
  const at = "2026-12-23T09:00:00Z";
  w.changes = ["us_AAPL", "us_MSFT", "us_NVDA"].map((id) => ({ id, ticker: w.companies[id].ticker, name: w.companies[id].name, form: "10-Q", period_end: null, filing_date: "2026-12-23", available_at: at }));

  const { client } = makeClient(w.api, { env: { FINDATA_MAX_USD_PER_RUN: "0.10" } });
  const result = await runWatch({ client, state, tickers: ["AAPL", "MSFT", "NVDA"], options: { maxBriefs: 1 }, now: day("2026-12-23") });
  assert.equal(result.changed.length, 3);
  assert.deepEqual(paidPaths(w.api), ["/compare?ids=us_AAPL,us_MSFT,us_NVDA", "/company/us_AAPL/brief"]);
  assert.match(renderWatch(result, client), /2026-12-20 8-K: auditor_change, severity high https:\/\/sec\.example\/x/);
});

test("a company the API stops covering does not block the watch forever", async () => {
  const w = world();
  const state = emptyState();
  const tickers = ["AAPL", "MSFT", "NVDA"];
  await runWatch({ client: makeClient(w.api).client, state, tickers, now: day("2026-12-22") });

  // NVDA leaves the covered universe: /compare answers a free 404 for the group it is in.
  const compare = /** @type {(url: URL) => any} */ (w.api.state.routes["/compare"]);
  w.api.state.routes["/compare"] = (url) => (String(url.searchParams.get("ids")).includes("us_NVDA") ? { status: 404 } : compare(url));
  const resolve = /** @type {(url: URL) => any} */ (w.api.state.routes["/resolve"]);
  w.api.state.routes["/resolve"] = (url) =>
    url.searchParams.get("q") === "NVDA" ? { body: { candidates: [{ id: null, ticker: "NVDA", name: "NVIDIA Corp", match: "ticker", in_universe: false }] } } : resolve(url);

  const failed = makeClient(w.api);
  const first = await runWatch({ client: failed.client, state, tickers, options: { full: true }, now: day("2026-12-23") });
  assert.equal(first.complete, false);
  assert.match(first.warnings.join("\n"), /nothing was charged[\s\S]*will be resolved again/);
  assert.equal(failed.client.spent, 0n);

  const healed = makeClient(w.api);
  const second = await runWatch({ client: healed.client, state, tickers, options: { full: true }, now: day("2026-12-24") });
  assert.equal(second.complete, true);
  assert.equal(second.watched, 2);
  assert.deepEqual(second.unresolved.map((u) => u.entry), ["NVDA"]);
  assert.equal(state.companies.us_NVDA, undefined);
});

test("a watchlist with fewer than two covered companies is refused before any payment", async () => {
  const w = world();
  const { client } = makeClient(w.api);
  await assert.rejects(runWatch({ client, state: emptyState(), tickers: ["AAPL", "ZZZZ"], now: day("2026-12-22") }), /at least 2 covered companies/);
  assert.deepEqual(paidPaths(w.api), []);
});
