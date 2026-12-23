// @ts-check
/** Posting the watch report to a Slack-compatible incoming webhook ({ "text": ... }). */

const MAX_CHARS = 3500; // well under Slack's limit for one message

/**
 * Never throws: a failed notification must not fail a run that already paid for its data.
 * @param {string} url  https webhook URL (validated at startup)
 * @param {string} text
 * @param {typeof fetch} [fetchImpl]
 * @returns {Promise<string | null>} null on success, else why it failed (without the URL, which is a secret)
 */
export async function postWebhook(url, text, fetchImpl = fetch) {
  const body = text.length > MAX_CHARS ? `${text.slice(0, MAX_CHARS)}\n… (truncated)` : text;
  try {
    const res = await fetchImpl(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text: body }),
      signal: AbortSignal.timeout(15_000),
    });
    return res.ok ? null : `the webhook answered HTTP ${res.status}`;
  } catch (err) {
    return `the webhook could not be reached (${/** @type {Error} */ (err).name})`;
  }
}
