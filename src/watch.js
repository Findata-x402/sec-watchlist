// @ts-check
/**
 * `watch`: tell what changed on a list of companies since the last run, paying
 * only for what moved. It follows the monitoring workflow the API documents.
 *
 *   1. /resolve (free), once per new watchlist entry: the company it names.
 *   2. /changes (free): which companies had a new 10-K or 10-Q loaded since the last run.
 *   3. /compare ($ per company), only for the companies
 *        - that have a new filing since they were last bought,
 *        - that were never bought,
 *        - or whose figures are older than --refresh-days (a slow safety net; 0 turns it off).
 *      A stored ETag is sent as If-None-Match: an unchanged answer is a free 304.
 *   4. optional, /events ($ per run): classified SEC events (8-K and others) at or above a severity.
 *   5. optional, /company/{id}/brief ($ each): the detail of the companies whose signals changed.
 *
 * A run that is cut short (cap reached, API error) keeps what it bought and does
 * not move its `last_run` date: the next run reads the same window again and buys
 * only what is still missing.
 */

import { ApiError, PaymentRefused, PaymentUncertain } from "./client.js";

/** Metrics kept per company, and compared from one run to the next. */
export const TRACKED = ["health_score", "piotroski", "altman_zone", "accruals_flag", "period_end_date"];
/** A change in one of these is a signal change; period_end_date alone only says a new period was loaded. */
export const SIGNALS = ["health_score", "piotroski", "altman_zone", "accruals_flag"];

/** How /resolve must have matched for a watchlist entry to be accepted (never a fuzzy name match). */
const EXACT_MATCHES = new Set(["id", "ticker", "cik", "former_ticker", "alias"]);

const DAY_MS = 86_400_000;
const MAX_ETAGS = 100;
const isoDay = (/** @type {Date} */ d) => d.toISOString().slice(0, 10);
const recoverable = (/** @type {unknown} */ err) => err instanceof PaymentRefused || err instanceof PaymentUncertain || err instanceof ApiError;

/** True when `when` is a readable date at or before `reference`. An unreadable date is never "before". */
const notAfter = (/** @type {unknown} */ when, /** @type {unknown} */ reference) => {
  const a = Date.parse(String(when ?? ""));
  const b = Date.parse(String(reference ?? ""));
  return Number.isFinite(a) && Number.isFinite(b) && a <= b;
};

/**
 * @typedef {object} WatchOptions
 * @property {boolean} [full]             buy the whole list again now
 * @property {number} [refreshDays]       buy a company again when its figures are this old (default 30; 0 = never)
 * @property {number} [chunk]             companies per /compare call (default 10; the price grows with it)
 * @property {number} [minScoreDelta]     smallest health_score move reported (default 5, on a 0-100 scale)
 * @property {string | null} [events]     minimum severity of SEC events to list (info, low, medium, high, critical); null = not bought
 * @property {number} [maxBriefs]         briefs bought for companies whose signals changed (default 0 = none)
 */

/**
 * What changed between two observations of a company.
 * @param {Record<string, unknown> | undefined} prev
 * @param {Record<string, unknown>} next
 * @param {number} minScoreDelta
 * @returns {Array<{ field: string, from: unknown, to: unknown }>}
 */
export function diffCompany(prev, next, minScoreDelta) {
  if (!prev) return [];
  const out = [];
  for (const field of TRACKED) {
    const from = prev[field] ?? null;
    const to = next[field] ?? null;
    if (from === to) continue;
    if (field === "health_score" && typeof from === "number" && typeof to === "number" && Math.abs(to - from) < minScoreDelta) continue;
    out.push({ field, from, to });
  }
  return out;
}

/**
 * Split ids into chunks of `size`; /compare needs at least two companies, so a
 * lone last id joins the previous chunk.
 * @param {string[]} ids
 * @param {number} size
 * @returns {string[][]}
 */
export function chunks(ids, size) {
  const out = [];
  for (let i = 0; i < ids.length; i += size) out.push(ids.slice(i, i + size));
  if (out.length > 1 && out[out.length - 1].length === 1) out[out.length - 2].push(.../** @type {string[]} */ (out.pop()));
  return out;
}

/**
 * @param {object} o
 * @param {import("./client.js").FindataClient} o.client
 * @param {import("./state.js").State} o.state  updated in place
 * @param {string[]} o.tickers  normalized watchlist
 * @param {WatchOptions} [o.options]
 * @param {Date} [o.now]
 */
export async function runWatch({ client, state, tickers, options = {}, now = new Date() }) {
  const { full = false, refreshDays = 30, chunk = 10, minScoreDelta = 5, events = null, maxBriefs = 0 } = options;
  if (!Number.isInteger(chunk) || chunk < 2 || chunk > 50) throw new Error("chunk must be a whole number between 2 and 50");
  const today = isoDay(now);
  const nowIso = now.toISOString();

  /** @type {string[]} */
  const warnings = [];
  /** @type {Array<{ entry: string, suggestion?: string }>} */
  const unresolved = [];

  // 1. Who is on the list (free, asked once per entry).
  for (const entry of tickers) {
    if (state.ids[entry]) continue;
    const res = await client.get(`/resolve?q=${encodeURIComponent(entry)}`);
    const best = res.kind === "ok" ? res.data?.candidates?.[0] : undefined;
    if (best?.id && best.in_universe && EXACT_MATCHES.has(best.match)) {
      state.ids[entry] = { id: best.id, name: best.name, ticker: best.ticker ?? null };
    } else {
      unresolved.push({ entry, suggestion: best ? `${best.ticker ?? best.id ?? "?"} (${best.name})${best.in_universe ? "" : ", not covered"}` : undefined });
    }
  }
  // Entries removed from the list are forgotten.
  for (const entry of Object.keys(state.ids)) if (!tickers.includes(entry)) delete state.ids[entry];
  /** @type {Map<string, { name: string, ticker: string | null }>} company id → who it is */
  const watched = new Map();
  for (const entry of tickers) {
    const r = state.ids[entry];
    if (r && !watched.has(r.id)) watched.set(r.id, { name: r.name, ticker: r.ticker });
  }
  for (const id of Object.keys(state.companies)) if (!watched.has(id)) delete state.companies[id];
  const ids = [...watched.keys()].sort();
  if (ids.length < 2) throw new Error(`the watchlist needs at least 2 covered companies (${ids.length} resolved)`);

  // 2. New filings since the last run (free). The API keeps 90 days.
  const earliest = isoDay(new Date(now.getTime() - 89 * DAY_MS));
  let since = state.last_run ?? isoDay(new Date(now.getTime() - 7 * DAY_MS));
  if (since < earliest) {
    warnings.push(`the last complete run was on ${state.last_run}: /changes only goes back 90 days, filings before ${earliest} are not listed`);
    since = earliest;
  }
  /** @type {Array<{ id: string, ticker: string | null, name: string, form: string, period_end: string | null, filing_date: string, available_at?: string }>} */
  const filings = [];
  /** @type {number | null} */
  let offset = 0;
  for (let pages = 0; offset !== null && pages < 40; pages++) {
    const res = await client.get(`/changes?since=${since}&limit=500&offset=${offset}`);
    if (res.kind !== "ok") break;
    for (const c of res.data?.changes ?? []) {
      // A filing already reflected in the figures bought for this company is not news.
      if (watched.has(c.id) && !notAfter(c.available_at, state.companies[c.id]?.seen_at)) filings.push(c);
    }
    offset = typeof res.data?.next_offset === "number" ? res.data.next_offset : null;
  }

  // 3. Metrics, for the companies that need them.
  const hasFiling = new Set(filings.map((f) => f.id));
  const stale = (/** @type {string} */ id) =>
    refreshDays > 0 && notAfter(state.companies[id]?.seen_at, new Date(now.getTime() - refreshDays * DAY_MS).toISOString());
  let toFetch = ids.filter((id) => full || !state.companies[id] || hasFiling.has(id) || stale(id));
  if (toFetch.length === 1) {
    // /compare needs two companies: the one bought longest ago comes along.
    const [only] = toFetch;
    const oldest = ids.filter((id) => id !== only).sort((a, b) => String(state.companies[a]?.seen_at ?? "").localeCompare(String(state.companies[b]?.seen_at ?? "")))[0];
    toFetch = [only, oldest].sort();
  }

  /** @type {Array<{ id: string, name: string, ticker: string | null, changes: Array<{ field: string, from: unknown, to: unknown }>, first: boolean }>} */
  const observed = [];
  let unchanged = 0;
  let complete = true;

  for (const group of chunks(toFetch, chunk)) {
    const path = `/compare?ids=${group.map(encodeURIComponent).join(",")}`;
    let res;
    try {
      res = await client.get(path, { etag: state.etags[path] });
    } catch (err) {
      if (!recoverable(err)) throw err;
      warnings.push(/** @type {Error} */ (err).message);
      if (err instanceof ApiError && (err.status === 400 || err.status === 404)) {
        // The API no longer knows one of these companies: they are resolved again next run,
        // and the one that left the covered universe moves to "Not watched".
        for (const [entry, r] of Object.entries(state.ids)) if (group.includes(r.id)) delete state.ids[entry];
        warnings.push(`${group.join(", ")} will be resolved again at the next run`);
      }
      complete = false;
      break;
    }
    if (res.kind === "quote") continue; // not paid (--dry-run or no wallet): nothing to compare
    if (res.kind === "not_modified") {
      // Unchanged since it was bought: free, and the figures count as fresh again.
      for (const id of group) if (state.companies[id]) state.companies[id].seen_at = nowIso;
      unchanged += group.length;
      continue;
    }
    if (res.etag) {
      delete state.etags[path]; // re-inserted last: the map drops its oldest entries first
      state.etags[path] = res.etag;
    }
    for (const company of res.data?.companies ?? []) {
      if (!watched.has(company.id)) continue;
      /** @type {Record<string, unknown>} */
      const next = { seen_at: nowIso };
      for (const field of TRACKED) next[field] = company[field] ?? null;
      const prev = state.companies[company.id];
      observed.push({
        id: company.id,
        name: company.name ?? watched.get(company.id)?.name ?? company.id,
        ticker: company.ticker ?? watched.get(company.id)?.ticker ?? null,
        changes: diffCompany(prev, next, minScoreDelta),
        first: !prev,
      });
      state.companies[company.id] = next;
    }
  }
  for (const path of Object.keys(state.etags).slice(0, -MAX_ETAGS)) delete state.etags[path];

  // 4. SEC events, when asked: only those that appeared since the last complete run.
  /** @type {any[]} */
  let secEvents = [];
  if (events && complete) {
    try {
      const res = await client.get(`/events?since=${since}&min_severity=${encodeURIComponent(events)}&limit=500`);
      if (res.kind === "ok") {
        secEvents = (res.data?.events ?? []).filter(
          (/** @type {any} */ e) => watched.has(e.company?.id) && !notAfter(e.available_at ?? e.acceptance_datetime, state.last_run_at),
        );
      }
    } catch (err) {
      if (!recoverable(err)) throw err;
      warnings.push(/** @type {Error} */ (err).message);
      complete = false;
    }
  }

  // 5. The detail of what changed, when asked, within a hard limit.
  const signalChanges = observed.filter((o) => o.changes.some((c) => SIGNALS.includes(c.field)));
  /** @type {Record<string, any>} */
  const briefs = {};
  for (const o of signalChanges.slice(0, Math.max(0, maxBriefs))) {
    try {
      const res = await client.get(`/company/${encodeURIComponent(o.id)}/brief`);
      if (res.kind === "ok") briefs[o.id] = res.data;
    } catch (err) {
      if (!recoverable(err)) throw err;
      warnings.push(/** @type {Error} */ (err).message);
      break;
    }
  }

  if (complete && client.pays) {
    state.last_run = today;
    state.last_run_at = nowIso;
  }

  return {
    today,
    since,
    watched: ids.length,
    asked: toFetch.length,
    unchanged,
    complete,
    changed: observed.filter((o) => o.changes.length > 0),
    firstSeen: observed.filter((o) => o.first),
    filings,
    events: secEvents,
    eventsSeverity: events,
    briefs,
    unresolved,
    warnings,
  };
}
