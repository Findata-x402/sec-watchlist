// @ts-check
/**
 * `check`: what a careful person looks at before buying a stock.
 *
 *   1. /resolve (free)            who is this, and is it covered?
 *   2. /company/{id}/verdict      healthy / watch / distress, with its reasons
 *   3. with --deep only:
 *      /company/{id}/brief        financials, signals, anomalies, red flags
 *      /company/{id}/revisions    figures the company revised after publishing them
 *
 * Nothing beyond step 2 is bought unless asked: spending more is the caller's decision.
 */

/** How /resolve says it matched; a free-text name match is accepted for `check` and shown as such. */
const EXACT_MATCHES = new Set(["id", "ticker", "cik", "former_ticker", "alias"]);

/**
 * @param {object} o
 * @param {import("./client.js").FindataClient} o.client
 * @param {string} o.query  ticker, CIK or company name
 * @param {boolean} [o.deep]
 */
export async function runCheck({ client, query, deep = false }) {
  const resolved = await client.get(`/resolve?q=${encodeURIComponent(query)}`);
  const candidates = resolved.kind === "ok" ? (resolved.data?.candidates ?? []) : [];
  const best = candidates[0];
  if (!best) return { status: /** @type {const} */ ("not_found"), query, candidates: [] };
  if (!best.in_universe || !best.id) return { status: /** @type {const} */ ("not_covered"), query, candidate: best, candidates };

  const id = encodeURIComponent(best.id);
  const verdict = await client.get(`/company/${id}/verdict`);
  /** @type {import("./client.js").Result | undefined} */
  let brief;
  /** @type {import("./client.js").Result | undefined} */
  let revisions;
  if (deep) {
    brief = await client.get(`/company/${id}/brief`);
    revisions = await client.get(`/company/${id}/revisions`);
  }
  return {
    status: /** @type {const} */ ("checked"),
    query,
    candidate: best,
    exactMatch: EXACT_MATCHES.has(best.match),
    deep,
    verdict: verdict.kind === "ok" ? verdict.data : null,
    brief: brief?.kind === "ok" ? brief.data : null,
    revisions: revisions?.kind === "ok" ? revisions.data : null,
  };
}
