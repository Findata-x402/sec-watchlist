// @ts-check
/**
 * Payment safety rules, applied before anything is signed and again on what was signed.
 * Ported from findata-x402-mcp (same owner, MIT).
 *
 *   - scheme `exact`, on the configured network;
 *   - the token is Circle's USDC on that network, never an arbitrary contract;
 *   - the receiving address is the expected one (findata's, on mainnet);
 *   - the amount is under the per-call cap, and the run and day totals stay under their caps.
 */

import { formatUsd } from "./usd.js";

/** Circle USDC (EIP-3009) per network. */
export const USDC = {
  "eip155:8453": "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
  "eip155:84532": "0x036CbD53842c5426634e7929541eC2318f3dCF7e",
};

/**
 * @typedef {{ scheme: string, network: string, asset: string, amount: string, payTo: string }} Requirement
 * @typedef {{ accepted: Requirement, payload?: { authorization?: { to?: string, value?: string } } }} SignedPayload
 */

const same = (/** @type {string | undefined} */ a, /** @type {string | undefined} */ b) => (a ?? "").toLowerCase() === (b ?? "").toLowerCase();

/**
 * Why a payment requirement may not be paid ([] = it may).
 * @param {Requirement} req
 * @param {{ network: "eip155:8453" | "eip155:84532", expectedPayTo?: string, maxAtomicPerCall: bigint }} cfg
 * @returns {string[]}
 */
export function requirementProblems(req, cfg) {
  const problems = [];
  if (req.scheme !== "exact") problems.push(`scheme ${req.scheme} (only exact is paid)`);
  if (req.network !== cfg.network) problems.push(`network ${req.network} (configured: ${cfg.network})`);
  if (!same(req.asset, USDC[cfg.network])) problems.push(`asset ${req.asset} is not USDC on ${cfg.network}`);
  let amount;
  try {
    amount = BigInt(req.amount);
  } catch {
    problems.push(`amount ${req.amount} is not an integer`);
    return problems;
  }
  if (amount <= 0n) problems.push("amount is not positive");
  if (amount > cfg.maxAtomicPerCall) {
    problems.push(`price $${formatUsd(amount)} is above the per-call cap $${formatUsd(cfg.maxAtomicPerCall)} (FINDATA_MAX_USD_PER_CALL)`);
  }
  if (cfg.expectedPayTo && !same(req.payTo, cfg.expectedPayTo)) {
    problems.push(`payTo ${req.payTo} is not the expected ${cfg.expectedPayTo} (FINDATA_EXPECTED_PAYTO)`);
  }
  return problems;
}

/**
 * Why a signed payload must not be sent ([] = it may): it must commit to exactly what was checked.
 * @param {SignedPayload} signed
 * @param {Requirement} req
 * @returns {string[]}
 */
export function signedProblems(signed, req) {
  const problems = [];
  const accepted = signed?.accepted;
  if (!accepted || !same(accepted.payTo, req.payTo) || accepted.amount !== req.amount || !same(accepted.asset, req.asset)) {
    problems.push("the signed requirement differs from the checked one");
  }
  const auth = signed?.payload?.authorization;
  if (!auth) {
    problems.push("the signed payload is not an EIP-3009 authorization: cannot check what would be paid");
  } else {
    if (!same(auth.to, req.payTo)) problems.push(`signed recipient ${auth.to} differs from payTo ${req.payTo}`);
    if (auth.value !== req.amount) problems.push(`signed value ${auth.value} differs from amount ${req.amount}`);
  }
  return problems;
}

/**
 * Spending budget of one run, plus the UTC day total kept on disk. A payment
 * reserves its amount before it is signed; the reservation is released when the
 * payment does not go through.
 */
export class Budget {
  /**
   * @param {bigint} runCapAtomic
   * @param {bigint} dailyCapAtomic
   * @param {{ spentToday(): bigint, add(atomic: bigint): void, where: string }} ledger
   */
  constructor(runCapAtomic, dailyCapAtomic, ledger) {
    this.runCapAtomic = runCapAtomic;
    this.dailyCapAtomic = dailyCapAtomic;
    this.ledger = ledger;
    this.spent = 0n;
    this.reserved = 0n;
    /** @type {string | undefined} set when a payment could not be recorded: further payments are refused */
    this.ledgerFailure = undefined;
  }

  /** Paid today (UTC); null when the record cannot be read. @returns {bigint | null} */
  spentToday() {
    try {
      return this.ledger.spentToday();
    } catch {
      return null;
    }
  }

  /** @param {bigint} atomic @throws Error when the amount would take the run or the day over its cap */
  reserve(atomic) {
    if (this.ledgerFailure) throw new Error(this.ledgerFailure);
    if (this.spent + this.reserved + atomic > this.runCapAtomic) {
      throw new Error(
        `run budget reached: $${formatUsd(this.spent)} spent of $${formatUsd(this.runCapAtomic)} (FINDATA_MAX_USD_PER_RUN); this call costs $${formatUsd(atomic)}`,
      );
    }
    const today = this.ledger.spentToday(); // throws on an unreadable record: no payment then
    if (today + this.reserved + atomic > this.dailyCapAtomic) {
      throw new Error(
        `daily budget reached: $${formatUsd(today)} spent today (UTC) of $${formatUsd(this.dailyCapAtomic)} (FINDATA_MAX_USD_PER_DAY); this call costs $${formatUsd(atomic)}`,
      );
    }
    this.reserved += atomic;
  }

  /** @param {bigint} atomic */
  release(atomic) {
    this.reserved -= atomic;
  }

  /** Count a payment. Never throws: it is called once the money has left. @param {bigint} atomic */
  commit(atomic) {
    this.reserved -= atomic;
    this.spent += atomic;
    try {
      this.ledger.add(atomic);
    } catch (err) {
      this.ledgerFailure = `today's spending could not be recorded in ${this.ledger.where} (${/** @type {Error} */ (err).message}): payments are refused until this is fixed`;
    }
  }
}
