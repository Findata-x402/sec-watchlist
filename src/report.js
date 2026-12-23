// @ts-check
/** Reports as Markdown: readable in a terminal, a GitHub job summary, or a chat message. */

import { formatUsd } from "./usd.js";

export const DISCLAIMER =
  "Figures come from SEC filings as processed by findata. This is not the official SEC record and not investment advice.";

/** 391035000000 → "391.0B"; 0.2534 → "0.25"; null → "n/a" */
const num = (/** @type {unknown} */ v) => {
  if (typeof v !== "number" || !Number.isFinite(v)) return v === null || v === undefined ? "n/a" : String(v);
  const abs = Math.abs(v);
  if (abs >= 1e12) return `${(v / 1e12).toFixed(2)}T`;
  if (abs >= 1e9) return `${(v / 1e9).toFixed(1)}B`;
  if (abs >= 1e6) return `${(v / 1e6).toFixed(1)}M`;
  if (Number.isInteger(v)) return String(v);
  return v.toFixed(2);
};
const pct = (/** @type {unknown} */ v) => (typeof v === "number" && Number.isFinite(v) ? `${(v * 100).toFixed(1)}%` : "n/a");
const text = (/** @type {unknown} */ v) => (v === null || v === undefined ? "n/a" : typeof v === "string" ? v : JSON.stringify(v));
const who = (/** @type {{ ticker?: string | null, name?: string, id?: string }} */ c) => `**${c.ticker ?? c.id ?? "?"}** ${c.name ?? ""}`.trim();

/**
 * What was paid, or what would be.
 * @param {import("./client.js").FindataClient} client
 * @returns {string[]}
 */
export function receiptLines(client) {
  const lines = [];
  if (client.receipts.length) {
    lines.push("", "## Paid");
    for (const r of client.receipts) lines.push(`- ${r.route}: $${formatUsd(r.atomic)}${r.transaction ? ` (tx ${r.transaction})` : ""}`);
    const today = client.budget.spentToday();
    lines.push(`- Total this run: $${formatUsd(client.spent)}; today: ${today === null ? "unknown" : `$${formatUsd(today)}`} of $${formatUsd(client.budget.dailyCapAtomic)} (UTC)`);
  }
  if (client.quotes.length) {
    lines.push("", client.dryRun ? "## Would be paid (dry run, nothing was paid)" : "## Not paid (no wallet configured)");
    for (const q of client.quotes) lines.push(`- ${q.route}: ${q.priceAtomic === null ? "price not announced" : `$${formatUsd(q.priceAtomic)}`}`);
    lines.push(`- Total: $${formatUsd(client.quoted)}`);
  }
  return lines;
}

/** @param {any} metadata */
function freshness(metadata) {
  if (!metadata) return [];
  const parts = [];
  if (metadata.last_filing_date) parts.push(`last filing ${metadata.last_filing_date}`);
  if (typeof metadata.freshness_days === "number") parts.push(`${metadata.freshness_days} days old`);
  if (metadata.is_stale) parts.push("**stale**");
  if (metadata.is_restated) parts.push("restated");
  if (metadata.is_estimated) parts.push("contains estimates");
  return parts.length ? [`Data: ${parts.join(", ")}.`] : [];
}

/**
 * @param {Awaited<ReturnType<typeof import("./check.js").runCheck>>} result
 * @param {import("./client.js").FindataClient} client
 * @returns {string}
 */
export function renderCheck(result, client) {
  const lines = [];
  if (result.status === "not_found") {
    lines.push(`# ${result.query}: not found`, "", "No company matches this name, ticker or CIK. Nothing was paid.");
    return lines.join("\n");
  }
  const c = result.candidate;
  if (result.status === "not_covered") {
    lines.push(`# ${c.ticker ?? result.query}: not covered`, "", `${c.name} is known but outside the covered universe. Nothing was paid.`);
    return lines.join("\n");
  }

  const v = result.verdict;
  lines.push(`# ${c.ticker ?? c.id}: ${v ? String(v.verdict).toUpperCase() : "pre-trade check"}`, "", `${c.name}${result.exactMatch ? "" : ` (matched by name from "${result.query}": check it is the company you meant)`}`);
  if (v) {
    if (v.line) lines.push("", `> ${v.line}`);
    const reasons = Array.isArray(v.reasons) ? v.reasons : [];
    if (reasons.length) lines.push("", "## Why", ...reasons.map((/** @type {unknown} */ r) => `- ${text(r)}`));
    lines.push(
      "",
      "## Scores",
      `- Health score: ${num(v.health_score)} / 100${v.sector_rank && v.sector_total ? ` (rank ${v.sector_rank} of ${v.sector_total} in its sector cohort)` : ""}`,
      `- Altman Z'': ${num(v.altman_z)} (${text(v.altman_zone)})`,
      `- Piotroski: ${num(v.piotroski)} / 9 (${text(v.piotroski_interpretation)})`,
      `- Accruals: ${text(v.accruals_flag)}`,
      `- Fiscal year: ${text(v.fiscal_year)}`,
    );
    const alerts = v.filing_alerts;
    if (alerts && alerts.count > 0) {
      lines.push(`- SEC filing alerts (12 months): ${alerts.count}${Array.isArray(alerts.types) && alerts.types.length ? ` (${alerts.types.join(", ")})` : ""}`);
    }
    lines.push("", ...freshness(v.metadata));
  }

  const b = result.brief;
  if (b) {
    const f = b.financials;
    if (f) {
      lines.push(
        "",
        `## Financials (${text(f.period_type)}, period ending ${text(f.period_end_date)})`,
        `- Revenue: ${num(f.revenue)} (${pct(f.yoy_revenue_growth)} year on year)`,
        `- Operating income: ${num(f.operating_income)} (margin ${pct(f.operating_margin)})`,
        `- Net income: ${num(f.net_income)} (margin ${pct(f.net_margin)})`,
        `- Free cash flow: ${num(f.free_cashflow)}; after stock-based compensation: ${num(f.free_cashflow_after_sbc)}`,
        `- Debt to equity: ${num(f.debt_to_equity)}; current ratio: ${num(f.current_ratio)}; interest coverage: ${num(f.interest_coverage)}`,
      );
    }
    const top = b.anomalies?.top ?? [];
    if (top.length) {
      lines.push("", `## Anomalies (${b.anomalies.count})`);
      for (const a of top) lines.push(`- ${text(a.metric)}: ${text(a.anomaly_type)}, severity ${text(a.severity)}${typeof a.change_pct === "number" ? `, ${a.change_pct.toFixed(1)}%` : ""} (${text(a.period_end_date)})`);
    }
    const flags = b.red_flags ?? [];
    lines.push("", `## Red flags (${flags.length})`);
    if (!flags.length) lines.push("- None listed.");
    for (const r of flags) {
      lines.push(`- ${text(r.date)} ${text(r.form)}: ${Array.isArray(r.types) ? r.types.join(", ") : text(r.kind)}${r.severity ? `, severity ${r.severity}` : ""}${r.url ? ` ${r.url}` : ""}`);
    }
    const missing = Object.keys(b.unavailable ?? {});
    if (missing.length) lines.push("", `Not available for this company: ${missing.join(", ")}.`);
  }

  const r = result.revisions;
  if (r) {
    const causes = Object.entries(r.by_cause ?? {}).filter(([, n]) => Number(n) > 0).map(([k, n]) => `${k} ${n}`);
    lines.push("", `## Revised figures (${num(r.count)})`);
    if (causes.length) lines.push(`By cause: ${causes.join(", ")}.`);
    const biggest = [...(r.revisions ?? [])]
      .sort((a, b2) => Math.abs(Number(b2.delta_relative) || 0) - Math.abs(Number(a.delta_relative) || 0))
      .slice(0, 5);
    for (const x of biggest) {
      lines.push(`- ${text(x.tag)} for the period ending ${text(x.period_end)}: ${num(x.previous?.value)} → ${num(x.revised?.value)} (${text(x.cause)}, ${text(x.days_between)} days later)`);
    }
    if (!biggest.length) lines.push("- None listed.");
  }

  if (!result.deep && client.pays) {
    lines.push("", "Run again with `--deep` for the financials, anomalies, red flags and revised figures (two more paid calls).");
  }
  lines.push(...receiptLines(client), "", DISCLAIMER);
  return lines.join("\n");
}

/**
 * @param {Awaited<ReturnType<typeof import("./watch.js").runWatch>>} result
 * @param {import("./client.js").FindataClient} client
 * @returns {string}
 */
export function renderWatch(result, client) {
  const lines = [`# findata watch, ${result.today}`, ""];
  lines.push(`${result.watched} companies watched; ${result.asked} asked this run${result.unchanged ? `, ${result.unchanged} of them unchanged (free)` : ""}; window since ${result.since}.`);
  if (!result.complete) lines.push("", "**This run is incomplete** (see the warnings): the next run resumes where it stopped.");

  lines.push("", `## Changes (${result.changed.length})`);
  if (!result.changed.length) lines.push("- No tracked metric changed.");
  for (const o of result.changed) {
    lines.push(`- ${who(o)}: ${o.changes.map((c) => `${c.field} ${text(c.from)} → ${text(c.to)}`).join("; ")}`);
    const flags = result.briefs[o.id]?.red_flags ?? [];
    for (const r of flags.slice(0, 3)) {
      lines.push(`  - ${text(r.date)} ${text(r.form)}: ${Array.isArray(r.types) ? r.types.join(", ") : text(r.kind)}${r.severity ? `, severity ${r.severity}` : ""}${r.url ? ` ${r.url}` : ""}`);
    }
  }

  if (result.filings.length) {
    lines.push("", `## New filings loaded (${result.filings.length})`);
    for (const f of result.filings) lines.push(`- ${who(f)}: ${f.form}, period ending ${text(f.period_end)}, filed ${f.filing_date}`);
  }

  if (result.eventsSeverity) {
    lines.push("", `## SEC events, severity ${result.eventsSeverity} or above (${result.events.length})`);
    if (!result.events.length) lines.push("- None for the watched companies.");
    for (const e of result.events) {
      lines.push(`- ${who(e.company ?? {})}: ${text(e.filing_date)} ${text(e.form)}, ${Array.isArray(e.event_types) ? e.event_types.join(", ") : "event"}, severity ${text(e.severity)}${e.url ? ` ${e.url}` : ""}`);
    }
  }

  if (result.firstSeen.length) {
    lines.push("", `## First observation (${result.firstSeen.length})`, `${result.firstSeen.map((o) => o.ticker ?? o.id).join(", ")}: recorded as the baseline, changes are reported from the next run.`);
  }
  if (result.unresolved.length) {
    lines.push("", `## Not watched (${result.unresolved.length})`);
    for (const u of result.unresolved) lines.push(`- ${u.entry}: no exact covered match${u.suggestion ? `; closest: ${u.suggestion}` : ""}`);
  }
  if (result.warnings.length) lines.push("", "## Warnings", ...result.warnings.map((w) => `- ${w}`));

  lines.push(...receiptLines(client), "", DISCLAIMER);
  return lines.join("\n");
}
