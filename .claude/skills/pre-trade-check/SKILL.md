---
name: pre-trade-check
description: Check the financial health of a US listed company from its SEC filings before a trade. Use when the user asks to check, vet or look at the fundamentals of a ticker or company before buying, adding to or holding a position.
---

# Pre-trade check

Use the `findata` MCP tools. Free tools cost nothing; paid tools spend the user's USDC and wait for their
approval. Spend as little as answers the question.

## Steps

1. **Identify the company, free.** Call `findata_resolve_company` with what the user typed. If several
   companies match, or the match is by name only, say which one you took. If it is not covered, say so and
   stop: nothing is paid.
2. **Get the verdict ($0.001).** Call `findata_get_company_report` with `detail` set to `verdict`.
3. **Go deeper only when it is worth it ($0.025).** Call the same tool with `detail` set to `brief` when the
   verdict is `watch` or `distress`, when it lists filing alerts, or when the user asks for the detail. Say
   the price before you call it.
4. **For several companies, compare instead.** `findata_compare_companies` or `findata_screen_companies` costs
   far less than one brief per company.

## What to report

- The verdict and its one-line reason, then the scores behind it: health score (0 to 100), Altman Z'' zone,
  Piotroski (0 to 9), accruals flag.
- Red flags and filing alerts, each with its date, form and link.
- How old the data is: the last filing date, and say it plainly when the data is flagged stale.
- What is not available for this company. Signals do not apply to banks, insurers and REITs.
- What you paid, from the line that ends each paid answer.

## Rules

- Describe the filings. Never tell the user to buy, sell or hold, and never predict a price.
- The health score is a heuristic ranking, not a probability of default. Say so if the user reads it as one.
- Do not fill a missing figure from memory: say it is missing.
- There are no share prices here. If the user asks about valuation against the market price, say that this
  source does not carry it.
