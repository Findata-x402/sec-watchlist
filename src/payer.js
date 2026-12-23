// @ts-check
/**
 * The x402 client that signs with the configured key, on the configured network only.
 * Same calls as findata-x402-mcp. The libraries are imported lazily: free routes,
 * --dry-run and the tests never load them, and never touch a key.
 *
 * X402Http is the four calls this program makes on the x402 core library's x402HTTPClient.
 *
 * @typedef {object} X402Http
 * @property {(getHeader: (name: string) => string | null) => any} getPaymentRequiredResponse
 * @property {(paymentRequired: any) => Promise<any>} createPaymentPayload
 * @property {(payload: any) => Record<string, string>} encodePaymentSignatureHeader
 * @property {(getHeader: (name: string) => string | null) => any} getPaymentSettleResponse
 *
 * @typedef {{ address: string, http: X402Http }} Payer
 */

/**
 * @param {{ privateKey?: `0x${string}`, network: string }} cfg
 * @returns {Promise<Payer | undefined>} undefined without a key: nothing is ever paid
 */
export async function makePayer(cfg) {
  if (!cfg.privateKey) return undefined;
  let libs;
  try {
    libs = await Promise.all([import("viem/accounts"), import("@x402/core/client"), import("@x402/evm/exact/client")]);
  } catch (err) {
    throw new Error(`the payment libraries are not installed (run "npm install"): ${/** @type {Error} */ (err).message}`);
  }
  const [{ privateKeyToAccount }, { x402Client, x402HTTPClient }, { registerExactEvmScheme }] = libs;
  const account = privateKeyToAccount(cfg.privateKey);
  const core = new x402Client();
  registerExactEvmScheme(core, { signer: account, networks: [/** @type {any} */ (cfg.network)] });
  return { address: account.address, http: /** @type {any} */ (new x402HTTPClient(core)) };
}
