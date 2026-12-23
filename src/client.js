// @ts-check
/**
 * Calling the findata API, and paying it when it answers 402.
 *
 * A free route answers directly. A paid route answers 402 with its payment
 * requirements; they are checked (policy.js), the amount is reserved in the run
 * and day budgets, an EIP-3009 USDC authorization is signed, what was signed is
 * checked again, and the request is repeated with the payment. The API settles
 * only when its answer succeeds: an error (unknown company, bad argument) is
 * never charged, and the reservation is released.
 *
 * A paid GET answered 200 carries an ETag. Sent back as If-None-Match, it gets a
 * free 304 while the answer is unchanged: the watch never pays twice for the same data.
 */

import { USER_AGENT } from "./config.js";
import { requirementProblems, signedProblems } from "./policy.js";
import { formatUsd, priceToAtomic } from "./usd.js";

const TIMEOUT_MS = 30_000;
const MAX_RETRY_AFTER_S = 30;

/** The API answered an error. Nothing was charged. */
export class ApiError extends Error {
  /** @param {number} status @param {string} message @param {unknown} [body] */
  constructor(status, message, body) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.body = body;
  }
}

/** A payment was refused before anything was sent. Nothing was charged. */
export class PaymentRefused extends Error {
  /** @param {string} message */
  constructor(message) {
    super(message);
    this.name = "PaymentRefused";
  }
}

/** The signed payment left and no answer came back: it may have been settled. It counts in the budgets. */
export class PaymentUncertain extends Error {
  /** @param {string} message */
  constructor(message) {
    super(message);
    this.name = "PaymentUncertain";
  }
}

/**
 * @typedef {{ kind: "ok", data: any, etag: string | null, paid?: { atomic: bigint, transaction?: string } }} Ok
 * @typedef {{ kind: "not_modified" }} NotModified
 * @typedef {{ kind: "quote", priceAtomic: bigint | null }} Quote  a paid route that was NOT paid (--dry-run, or no wallet)
 * @typedef {Ok | NotModified | Quote} Result
 */

export class FindataClient {
  /**
   * @param {object} o
   * @param {import("./config.js").Config} o.cfg
   * @param {import("./policy.js").Budget} o.budget
   * @param {string} o.sessionId  random id of this run, sent as x-findata-session (the API counts sessions with it)
   * @param {import("./payer.js").Payer} [o.payer]  absent = nothing is ever paid
   * @param {boolean} [o.dryRun]  never pay, even with a payer: paid routes come back as quotes
   * @param {typeof fetch} [o.fetchImpl]
   * @param {(ms: number) => Promise<void>} [o.sleep]
   */
  constructor({ cfg, budget, sessionId, payer, dryRun = false, fetchImpl = fetch, sleep = (ms) => new Promise((r) => setTimeout(r, ms)) }) {
    this.cfg = cfg;
    this.budget = budget;
    this.sessionId = sessionId;
    this.payer = payer;
    this.dryRun = dryRun;
    this.fetchImpl = fetchImpl;
    this.sleep = sleep;
    /** @type {Array<{ route: string, atomic: bigint, transaction?: string }>} every payment of this run */
    this.receipts = [];
    /** @type {Array<{ route: string, priceAtomic: bigint | null }>} paid routes that were not paid */
    this.quotes = [];
  }

  /** True when a paid route would actually be paid. */
  get pays() {
    return !this.dryRun && !!this.payer;
  }

  /**
   * GET a route of the API.
   * @param {string} pathAndQuery e.g. "/company/AAPL/verdict"
   * @param {{ etag?: string | null }} [options] etag: ETag of a previous paid 200 of the same route
   * @returns {Promise<Result>}
   * @throws {ApiError | PaymentRefused | PaymentUncertain}
   */
  async get(pathAndQuery, { etag } = {}) {
    const route = `GET ${pathAndQuery}`;
    const url = `${this.cfg.apiUrl}${pathAndQuery}`;
    /** @type {Record<string, string>} */
    const base = { accept: "application/json", "user-agent": USER_AGENT, "x-findata-session": this.sessionId };
    const send = (/** @type {Record<string, string>} */ extra = {}) =>
      this.fetchImpl(url, { method: "GET", headers: { ...base, ...extra }, signal: AbortSignal.timeout(TIMEOUT_MS) });

    /** @type {Record<string, string>} */
    const conditional = etag ? { "if-none-match": etag } : {};
    let first = await send(conditional);
    if (first.status === 429) {
      const wait = Math.min(Number(first.headers.get("retry-after")) || 1, MAX_RETRY_AFTER_S);
      await this.sleep(wait * 1000);
      first = await send(conditional);
    }
    if (first.status === 304) return { kind: "not_modified" };
    if (first.status !== 402) {
      const body = await readBody(first);
      if (!first.ok) throw new ApiError(first.status, `findata API error ${first.status} for ${route} (nothing was charged): ${messageOf(body)}`, body);
      return { kind: "ok", data: body, etag: first.headers.get("etag") };
    }

    // ── Paid route ───────────────────────────────────────────────────────
    const challenge = await readBody(first);
    if (!this.pays || !this.payer) {
      const priceAtomic = priceToAtomic(challenge?.price_usd);
      this.quotes.push({ route, priceAtomic });
      return { kind: "quote", priceAtomic };
    }
    const http = this.payer.http;

    let paymentRequired;
    try {
      paymentRequired = http.getPaymentRequiredResponse((h) => first.headers.get(h));
    } catch (err) {
      throw new PaymentRefused(`unreadable payment request for ${route}, nothing was paid: ${/** @type {Error} */ (err).message}`);
    }
    /** @type {import("./policy.js").Requirement[]} */
    const accepts = paymentRequired?.accepts ?? [];
    /** @type {string[]} */
    const reasons = [];
    const req = accepts.find((a) => {
      const problems = requirementProblems(a, this.cfg);
      reasons.push(...problems);
      return problems.length === 0;
    });
    if (!req) throw new PaymentRefused(`payment for ${route} refused by the safety rules, nothing was signed: ${reasons.join("; ") || "no payment option"}`);
    const amount = BigInt(req.amount);

    try {
      this.budget.reserve(amount);
    } catch (err) {
      throw new PaymentRefused(`payment for ${route} refused, nothing was signed: ${/** @type {Error} */ (err).message}`);
    }

    let settled = false;
    let sent = false;
    try {
      const payload = await http.createPaymentPayload({ ...paymentRequired, accepts: [req] });
      const problems = signedProblems(payload, req);
      if (problems.length) throw new PaymentRefused(`payment for ${route} refused after signing, nothing was sent: ${problems.join("; ")}`);

      sent = true;
      const paid = await send(http.encodePaymentSignatureHeader(payload));
      /** @type {{ transaction?: string } | undefined} */
      let settlement;
      try {
        settlement = http.getPaymentSettleResponse((h) => paid.headers.get(h));
      } catch {
        settlement = undefined;
      }
      const body = await readBody(paid);
      if (!paid.ok) {
        // x402 settles nothing on an error answer: the reservation is released below.
        sent = false;
        if (paid.status === 402) {
          let reason = messageOf(body);
          try {
            reason = http.getPaymentRequiredResponse((h) => paid.headers.get(h))?.error ?? reason;
          } catch {
            /* keep the body */
          }
          throw new PaymentRefused(`payment for ${route} rejected by the API (nothing was charged): ${reason}`);
        }
        throw new ApiError(paid.status, `findata API error ${paid.status} for ${route} (nothing was charged): ${messageOf(body)}`, body);
      }
      // A success answer means the payment was settled (or is about to be): count it.
      settled = true;
      this.budget.commit(amount);
      this.receipts.push({ route, atomic: amount, transaction: settlement?.transaction });
      return { kind: "ok", data: body, etag: paid.headers.get("etag"), paid: { atomic: amount, transaction: settlement?.transaction } };
    } catch (err) {
      if (sent && !settled) {
        // The signed payment left and the answer was lost: it may have been settled.
        // Count it, so the budgets can only overestimate what was spent.
        settled = true;
        this.budget.commit(amount);
        this.receipts.push({ route, atomic: amount });
        throw new PaymentUncertain(
          `no answer after sending the payment for ${route} ($${formatUsd(amount)}; it may have been settled, and counts in the budgets): ${/** @type {Error} */ (err).message}`,
        );
      }
      throw err;
    } finally {
      if (!settled) this.budget.release(amount);
    }
  }

  /** Total paid by this run. @returns {bigint} */
  get spent() {
    return this.receipts.reduce((sum, r) => sum + r.atomic, 0n);
  }

  /** Total of the quotes (paid routes that were not paid); unknown prices count as zero. @returns {bigint} */
  get quoted() {
    return this.quotes.reduce((sum, q) => sum + (q.priceAtomic ?? 0n), 0n);
  }
}

/** @param {Response} res @returns {Promise<any>} parsed JSON, or the raw text */
async function readBody(res) {
  const raw = await res.text();
  try {
    return JSON.parse(raw);
  } catch {
    return raw;
  }
}

/** @param {any} body */
function messageOf(body) {
  if (body && typeof body === "object") return String(body.message ?? body.error ?? JSON.stringify(body));
  return String(body).slice(0, 300);
}
