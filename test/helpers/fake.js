// @ts-check
/**
 * An in-process stand-in for the findata API speaking x402 v2, and a stand-in
 * for the x402 client: free routes answer JSON; paid routes answer 402 with a
 * `payment-required` header, then 200 with a `payment-response` header once a
 * `payment-signature` header comes back. No network, no key, no library.
 */

import { loadConfig } from "../../src/config.js";
import { MemoryLedger } from "../../src/ledger.js";
import { Budget } from "../../src/policy.js";
import { FindataClient } from "../../src/client.js";

export const NETWORK = "eip155:8453";
export const USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
export const PAY_TO = "0xfc74B2F43bfF045E1C507d56729bD38Ab4106ade";
export const API = "https://api.test";

const b64 = (/** @type {unknown} */ v) => Buffer.from(JSON.stringify(v)).toString("base64");
const unb64 = (/** @type {string} */ s) => JSON.parse(Buffer.from(s, "base64").toString("utf8"));

/**
 * @typedef {object} Route
 * @property {string} [price]   atomic USDC; absent = free
 * @property {any} [body]       JSON answered on success
 * @property {string} [etag]    ETag of the success answer
 * @property {number} [status]  answer this status instead (free error)
 */

export function fakeApi() {
  const state = {
    /** @type {Record<string, Route | ((url: URL) => Route)>} keyed by path + query, or by path alone */
    routes: {},
    payTo: PAY_TO,
    asset: USDC,
    /** @type {"settle" | "reject" | "error" | "drop"} */
    onPayment: "settle",
    /** number of 429 answers to give before answering normally */
    rateLimited: 0,
    /** @type {Array<{ path: string, paid: boolean, headers: Record<string, string> }>} */
    seen: [],
  };

  /** @type {typeof fetch} */
  const fetchImpl = async (input, init = {}) => {
    const url = new URL(String(input));
    const path = `${url.pathname}${url.search}`;
    const headers = /** @type {Record<string, string>} */ (init.headers ?? {});
    const signature = headers["payment-signature"];
    state.seen.push({ path, paid: !!signature, headers });
    const json = (/** @type {number} */ status, /** @type {unknown} */ data, /** @type {Record<string, string>} */ extra = {}) =>
      new Response(status === 304 ? null : JSON.stringify(data), { status, headers: { "content-type": "application/json", ...extra } });

    if (state.rateLimited > 0) {
      state.rateLimited--;
      return json(429, { error: "rate_limited", message: "Too many requests", status: 429 }, { "retry-after": "2" });
    }
    const entry = state.routes[path] ?? state.routes[url.pathname];
    const route = typeof entry === "function" ? entry(url) : entry;
    if (!route) return json(404, { error: "not_found", message: `no route ${path}`, status: 404 });
    if (route.status) return json(route.status, { error: "error", message: `status ${route.status}`, status: route.status });
    if (route.price === undefined) return json(200, route.body ?? {});

    if (route.etag && headers["if-none-match"] === route.etag) return json(304, null);
    const required = (/** @type {string} */ error) => ({
      "payment-required": b64({
        x402Version: 2,
        error,
        accepts: [
          { scheme: "exact", network: "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp", amount: route.price, asset: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v", payTo: "9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM" },
          { scheme: "exact", network: NETWORK, amount: route.price, asset: state.asset, payTo: state.payTo },
        ],
      }),
    });
    const challenge = { error: "payment_required", status: 402, price_usd: Number(route.price) / 1e6 };
    if (!signature) return json(402, challenge, required("Payment required"));
    if (state.onPayment === "reject") return json(402, challenge, required("insufficient_funds"));
    if (state.onPayment === "error") return json(500, { error: "boom", message: "boom", status: 500 });
    if (state.onPayment === "drop") throw new TypeError("fetch failed");
    return json(200, route.body ?? {}, {
      ...(route.etag ? { etag: route.etag } : {}),
      "payment-response": b64({ success: true, transaction: "0xfeed", network: NETWORK }),
    });
  };
  return { state, fetchImpl };
}

/**
 * The four calls made on the x402 core library's x402HTTPClient, without signing anything.
 * @param {{ tamper?: (payload: any) => void }} [o]
 * @returns {import("../../src/payer.js").Payer & { signed: any[] }}
 */
export function fakePayer({ tamper } = {}) {
  /** @type {any[]} */
  const signed = [];
  return {
    address: "0x00000000000000000000000000000000000000aa",
    signed,
    http: {
      getPaymentRequiredResponse: (getHeader) => {
        const raw = getHeader("payment-required");
        if (!raw) throw new Error("no payment-required header");
        return unb64(raw);
      },
      createPaymentPayload: async (paymentRequired) => {
        const accepted = paymentRequired.accepts[0];
        const payload = { x402Version: 2, accepted, payload: { authorization: { from: "0xaa", to: accepted.payTo, value: accepted.amount } } };
        tamper?.(payload);
        signed.push(payload);
        return payload;
      },
      encodePaymentSignatureHeader: (payload) => ({ "payment-signature": b64(payload) }),
      getPaymentSettleResponse: (getHeader) => {
        const raw = getHeader("payment-response");
        if (!raw) throw new Error("no payment-response header");
        return unb64(raw);
      },
    },
  };
}

/**
 * A client wired to the fake API.
 * @param {ReturnType<typeof fakeApi>} api
 * @param {{ payer?: import("../../src/payer.js").Payer | null, dryRun?: boolean, env?: Record<string, string>, ledger?: any }} [o]
 */
export function makeClient(api, { payer = fakePayer(), dryRun = false, env = {}, ledger = new MemoryLedger() } = {}) {
  const cfg = loadConfig({ FINDATA_API_URL: API, FINDATA_STATE_DIR: "/nonexistent", ...env });
  const budget = new Budget(cfg.maxAtomicPerRun, cfg.maxAtomicPerDay, ledger);
  /** @type {number[]} */
  const slept = [];
  const client = new FindataClient({
    cfg,
    budget,
    payer: payer ?? undefined,
    dryRun,
    sessionId: "test-session",
    fetchImpl: api.fetchImpl,
    sleep: async (ms) => void slept.push(ms),
  });
  return { client, budget, cfg, slept };
}
