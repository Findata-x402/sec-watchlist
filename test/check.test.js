// @ts-check
import assert from "node:assert/strict";
import { test } from "node:test";

import { runCheck } from "../src/check.js";
import { renderCheck } from "../src/report.js";
import { fakeApi, makeClient } from "./helpers/fake.js";

const metadata = { last_filing_date: "2026-10-30", freshness_days: 53, is_stale: false, is_restated: false, is_estimated: false };

function world() {
  const api = fakeApi();
  api.state.routes["/resolve"] = (url) => {
    const q = String(url.searchParams.get("q"));
    if (q === "AAPL") return { body: { candidates: [{ id: "us_AAPL", ticker: "AAPL", name: "Apple Inc.", match: "ticker", in_universe: true }] } };
    if (q === "apple") return { body: { candidates: [{ id: "us_AAPL", ticker: "AAPL", name: "Apple Inc.", match: "name", in_universe: true }] } };
    if (q === "TSM") return { body: { candidates: [{ id: null, ticker: "TSM", name: "Taiwan Semiconductor", match: "ticker", in_universe: false }] } };
    return { body: { candidates: [] } };
  };
  api.state.routes["/company/us_AAPL/verdict"] = {
    price: "1000",
    body: {
      id: "us_AAPL", name: "Apple Inc.", ticker: "AAPL", verdict: "healthy", line: "Healthy: strong cash generation, no filing alert.",
      reasons: ["Altman Z'' in the safe zone", "Piotroski 7 of 9"], fiscal_year: 2026, health_score: 82, sector_rank: 3, sector_total: 41,
      altman_z: 7.4, altman_zone: "safe", piotroski: 7, piotroski_interpretation: "strong", accruals_flag: "cash_backed",
      filing_alerts: { count: 2, types: ["executive_change"], latest_filing_date: "2026-11-02" }, metadata,
    },
  };
  api.state.routes["/company/us_AAPL/brief"] = {
    price: "25000",
    body: {
      id: "us_AAPL",
      financials: { period_type: "annual", period_end_date: "2026-09-26", revenue: 416_161_000_000, yoy_revenue_growth: 0.0643, operating_income: 133_050_000_000, operating_margin: 0.3197, net_income: 112_010_000_000, net_margin: 0.2692, free_cashflow: 98_767_000_000, free_cashflow_after_sbc: 85_900_000_000, debt_to_equity: 1.34, current_ratio: 0.89, interest_coverage: null },
      anomalies: { count: 1, top: [{ metric: "current_ratio", anomaly_type: "zscore", severity: "medium", change_pct: -12.5, period_end_date: "2026-09-26" }] },
      red_flags: [{ kind: "filing_event", types: ["executive_change"], severity: "medium", date: "2026-11-02", form: "8-K", url: "https://sec.example/8k" }],
      unavailable: { interest_coverage: "not reported" },
    },
  };
  api.state.routes["/company/us_AAPL/revisions"] = {
    price: "10000",
    body: {
      count: 2, by_cause: { restatement: 1, stock_split: 0, scale_error: 0, unclassified: 1 },
      revisions: [
        { tag: "Revenues", period_end: "2025-09-27", previous: { value: 391_035_000_000 }, revised: { value: 391_100_000_000 }, delta_relative: 0.00017, days_between: 365, cause: "unclassified" },
        { tag: "NetIncomeLoss", period_end: "2025-09-27", previous: { value: 93_736_000_000 }, revised: { value: 90_000_000_000 }, delta_relative: -0.0399, days_between: 365, cause: "restatement" },
      ],
    },
  };
  return api;
}

test("check: identity for free, then the verdict for its price, and nothing more unless asked", async () => {
  const api = world();
  const { client } = makeClient(api);
  const result = await runCheck({ client, query: "AAPL" });
  assert.equal(result.status, "checked");
  assert.deepEqual(api.state.seen.filter((s) => s.paid).map((s) => s.path), ["/company/us_AAPL/verdict"]);
  assert.equal(client.spent, 1_000n);

  const report = renderCheck(result, client);
  assert.match(report, /^# AAPL: HEALTHY/);
  assert.match(report, /> Healthy: strong cash generation/);
  assert.match(report, /Health score: 82 \/ 100 \(rank 3 of 41/);
  assert.match(report, /SEC filing alerts \(12 months\): 2 \(executive_change\)/);
  assert.match(report, /Data: last filing 2026-10-30, 53 days old\./);
  assert.match(report, /Run again with `--deep`/);
  assert.match(report, /GET \/company\/us_AAPL\/verdict: \$0\.001 \(tx 0xfeed\)/);
  assert.doesNotMatch(report, /\bbuy\b|\bsell\b/i);
});

test("check --deep adds the brief and the revised figures, largest revision first", async () => {
  const api = world();
  const { client } = makeClient(api);
  const result = await runCheck({ client, query: "AAPL", deep: true });
  assert.equal(client.spent, 36_000n);
  const report = renderCheck(result, client);
  assert.match(report, /Revenue: 416\.2B \(6\.4% year on year\)/);
  assert.match(report, /interest coverage: n\/a/);
  assert.match(report, /## Anomalies \(1\)\n- current_ratio: zscore, severity medium, -12\.5%/);
  assert.match(report, /## Red flags \(1\)\n- 2026-11-02 8-K: executive_change, severity medium https:\/\/sec\.example\/8k/);
  assert.match(report, /By cause: restatement 1, unclassified 1\./);
  assert.ok(report.indexOf("NetIncomeLoss") < report.indexOf("- Revenues"), "largest relative revision first");
  assert.match(report, /Total this run: \$0\.036/);
});

test("check says when the match was by name, when the company is not covered, and when nothing matches: all free", async () => {
  const api = world();
  const byName = makeClient(api);
  assert.match(renderCheck(await runCheck({ client: byName.client, query: "apple" }), byName.client), /matched by name from "apple"/);

  const other = makeClient(api);
  const notCovered = await runCheck({ client: other.client, query: "TSM" });
  assert.equal(notCovered.status, "not_covered");
  assert.match(renderCheck(notCovered, other.client), /outside the covered universe\. Nothing was paid\./);
  const notFound = await runCheck({ client: other.client, query: "qwertyuiop" });
  assert.equal(notFound.status, "not_found");
  assert.match(renderCheck(notFound, other.client), /Nothing was paid\./);
  assert.equal(other.client.spent, 0n);
});

test("check --dry-run lists what each step would cost", async () => {
  const api = world();
  const { client } = makeClient(api, { dryRun: true });
  const report = renderCheck(await runCheck({ client, query: "AAPL", deep: true }), client);
  assert.match(report, /Would be paid \(dry run, nothing was paid\)/);
  assert.match(report, /verdict: \$0\.001[\s\S]*brief: \$0\.025[\s\S]*revisions: \$0\.01[\s\S]*Total: \$0\.036/);
  assert.equal(api.state.seen.filter((s) => s.paid).length, 0);
});
