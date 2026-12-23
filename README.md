# findata-watch

Two small commands on the SEC fundamentals of US listed companies, from the
[findata API](https://api.findata-x402.com):

- **`check NVDA`**: what a careful person looks at before buying a stock. Who the company is, then a one-line
  verdict (`healthy`, `watch` or `distress`) with its reasons and scores. `--deep` adds financials, anomalies,
  red flags and the figures the company revised after publishing them.
- **`watch`**: what changed on your watchlist since the last run. It pays only for the companies that moved.

There is no account and no API key. Each paid call is paid on the spot in USDC on Base over
[x402](https://x402.org), from a wallet you fund with a few dollars, within caps you set.

This is a template: clone it, read it (about 1,400 lines of plain JavaScript, no build step), change it.

> Not investment advice. The output describes filings; it never tells you to buy or sell.

## Try it without paying

```sh
git clone https://github.com/Findata-x402/sec-watchlist && cd sec-watchlist
node bin/findata-watch.js check NVDA --deep --dry-run
```

`--dry-run` calls the free routes and asks each paid route for its price, without paying. It needs no wallet and
no `npm install`.

## Set up (about two minutes)

```sh
npm install                 # the x402 client and viem, pinned
npm run new-wallet          # writes a fresh key to .env, prints the address to fund
```

Send that address a few USDC **on Base**. No ETH is needed: a payment is a signed USDC authorization, settled
by the API's side. Then:

```sh
npm run check -- NVDA
npm run check -- NVDA --deep
cp watchlist.example.txt watchlist.txt     # then edit it
npm run watch -- --events high
```

Use a **dedicated wallet** that only ever holds a few dollars, never your main wallet.

## What it costs

Prices are set by the API and announced with each paid call; these were read on 2026-12-22.

| Step | Route | Price |
|---|---|---|
| Who is this company? | `/resolve` | free |
| Verdict | `/company/{id}/verdict` | $0.001 |
| `--deep`: financials, anomalies, red flags | `/company/{id}/brief` | $0.025 |
| `--deep`: revised figures | `/company/{id}/revisions` | $0.01 |
| Which companies filed? | `/changes` | free |
| Metrics of the companies that moved | `/compare` | $0.004 per company, 2 at least |
| The same, unchanged since last bought | `/compare` with `If-None-Match` | free (304) |
| `--events`: classified SEC events | `/events` | $0.01 per run |
| `--briefs n`: detail of what changed | `/company/{id}/brief` | $0.025 each, `n` at most |

So `check` costs $0.001, and $0.036 with `--deep`.

`watch` on 20 companies costs $0.08 the first time. After that it buys a company again when it files a 10-K
or 10-Q (about four times a year each), and when its figures are 30 days old (`--refresh-days`): at most
$0.004 per company, and nothing when the API answers 304 for an unchanged group. With `--events high` on
weekdays, expect well under a dollar a month.

An unknown company or a bad argument is answered for free, before any payment.

## How `watch` decides what to buy

1. `/resolve`, once per new watchlist entry (free). Only an exact match on a covered company is watched; a
   fuzzy name match or an uncovered company is listed under "Not watched", never guessed.
2. `/changes` since the last complete run (free): new 10-K and 10-Q filings.
3. `/compare` for the companies with a new filing, never bought, or not refreshed for `--refresh-days`.
   `/compare` needs two companies, so a lone one is bought with the company refreshed longest ago.
4. The tracked metrics (`health_score`, `piotroski`, `altman_zone`, `accruals_flag`, `period_end_date`) are
   compared with the last ones. A health score move under `--min-score-delta` (default 5 of 100) is not reported.
5. With `--events <severity>`: SEC events on your companies that appeared since the last run.
6. With `--briefs n`: the brief of up to `n` companies whose signals changed.

The first observation of a company is its baseline: changes are reported from the next run. A run cut short
by a cap or an error keeps what it bought and resumes next time without paying twice.

State lives in `.findata-watch/` (`state.json`, `spending.json`). Deleting it makes the next run a first run.

## Options

```text
findata-watch check <ticker | CIK | "company name"> [--deep]
findata-watch watch [--list watchlist.txt] [--events high] [--briefs 2]
                    [--refresh-days 30] [--min-score-delta 5] [--chunk 10] [--full]
Common: --dry-run   --json   --out report.md
```

| Variable | Default | |
|---|---|---|
| `FINDATA_WALLET_PRIVATE_KEY` | unset: nothing is paid | payer key of a dedicated wallet |
| `FINDATA_MAX_USD_PER_CALL` | `0.05` | no payment above this |
| `FINDATA_MAX_USD_PER_RUN` | `0.50` | total paid by one run |
| `FINDATA_MAX_USD_PER_DAY` | `2.00` | total paid per UTC day, kept on disk across runs |
| `FINDATA_STATE_DIR` | `./.findata-watch` | watch state and daily spending record |
| `FINDATA_WEBHOOK_URL` | unset | Slack-compatible webhook; the report is posted when something changed |
| `FINDATA_API_URL` | `https://api.findata-x402.com` | https only |
| `FINDATA_EXPECTED_PAYTO` | findata's receiving address | payments to any other address are refused |

A `.env` file in the current directory is read; the environment wins over it. `--chunk` sets how many
companies one `/compare` call carries: its price grows with it, so keep `chunk × $0.004` under the per-call cap.

## Safety

- **Caps no flag can raise**: per call, per run, per UTC day. They come from the environment only.
- **Pinned destination.** Before signing: `exact` scheme, Circle's USDC on Base, receiving address = findata's.
  A 402 naming another address, network or token is refused and nothing is signed. What was signed is checked
  again before it is sent.
- **Never paid twice for the same data**: the state remembers what was bought, and unchanged answers are free.
- **A payment that left without an answer counts in the budgets**, so they can only overestimate what was spent.
- **The key** is read from the environment or `.env` only: never a flag, never logged, never written elsewhere.
- **Spending is explicit**: `check` buys only the verdict unless you pass `--deep`; `watch` buys events and
  briefs only when asked.

Every report ends with what was paid, call by call, with the transaction.

## Run it every day with GitHub Actions

`.github/workflows/watch.yml` runs the watch on weekdays and writes the report to the job summary.

1. Copy this repository into a **private** repository of yours (your watchlist and its state stay private).
2. Commit your `watchlist.txt` and the `package-lock.json` that `npm install` created.
3. Add the repository secret `FINDATA_WALLET_PRIVATE_KEY`, and optionally `FINDATA_WEBHOOK_URL`.
4. Run the workflow once by hand (Actions, "watch", "Run workflow") to check it.

The state is kept in the Actions cache between runs. If the cache is lost, the next run is a first run and
buys the whole list once, within the caps.

## Use it from Claude Code

Open this folder in Claude Code with `FINDATA_WALLET_PRIVATE_KEY` set in your shell. The project's `.mcp.json`
starts the [findata MCP server](https://github.com/Findata-x402/mcp), and the `pre-trade-check` skill tells
Claude how to use it: "check NVDA before I buy". Each payment waits for your approval in the client.

## What is sent where

- To the findata API: the requests above, with the `User-Agent` `findata-watch/<version>` and an
  `x-findata-session` header, a random id drawn at each run and never stored, so findata can count runs without
  knowing who you are.
- To your webhook, if you set one: the watch report.
- Nothing else. The wallet key never leaves your machine; only signed payment authorizations do.

## Tests

```sh
npm test
```

The tests run against a stand-in for the API and for the x402 client: no network, no key, no payment.

## License

MIT. The findata API itself is a paid service: <https://api.findata-x402.com/llms.txt>.
