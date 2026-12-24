# M20 Sales & Profit, Forecasting and Home, end report

S3, 25 Dec 2026. T-2001 (high, [#292](https://github.com/Hashir592/omnibridge/pull/292)) and T-2002 (normal). Contract: [#289](https://github.com/Hashir592/omnibridge/pull/289), merged. Synthetic data only.

## What is done

| IDs | What it does | Tests |
|---|---|---|
| PRF-1, PRF-2 | Summary with the period before or last year, from the rows of the Finance P&L (`figure-rows.ts`). The shared lines equal the P&L to the penny | `packages/db/src/profit.int.test.ts` |
| PRF-3, PRF-4 | By company, account, cluster and SKU. Each adds up to its total; what has no SKU is one row. Channels are compared by money and margin only | `packages/db/src/profit.int.test.ts`, `packages/core/src/profit.test.ts` |
| PRF-5, PRF-6 | The order profit card, "Provisional" and "Allocated estimate" | `apps/web/src/profit.int.test.ts` |
| FC-1 | Forecast per Master SKU from the stock log, in whole numbers only; screen and CSV | `packages/core/src/forecast.test.ts`, `packages/db/src/forecast.int.test.ts` |
| FC-2 | A daily job (05:30 London) raises one low-stock notice per SKU and closes it when the cover is back | `apps/worker/src/forecast.test.ts` |
| FC-3 | `guardModelInputs` refuses eBay data and data without an origin. v1 has no model, so nothing calls it yet | `packages/core/src/forecast.test.ts` |
| HOME-1, HOME-2 | Home. Each tile is counted by the query of the list it opens; what the user has no tab for is not read | `apps/web/src/home.int.test.ts` |
| HOME-3 | The latest 10 orders per channel, with no buyer detail | `apps/web/src/home.int.test.ts` |

Sales & Profit, Forecasting and Home are off the mock-up list and in `BUILT`.

## Where the acceptance is not met

- **By SKU over a full year takes 3.0 s, not under 2 s** (100,000 orders, dev PC; it was 14 s). With an equally full comparison year it is 6.0 s. A stored daily total per SKU would solve it. That is a design decision for S1.
- **Home takes 1.13 s at design volume;** CAP-7 says 1 s. Not measured on the server.

The rest on the same PC: summary 1.5 s (2.5 s on a cold connection), by company, account or cluster 1.4 s, one order 0.3 s, forecast of 5,000 SKUs 0.2 s.

## For S1 to decide

1. **The "Old eBay data" alert will show every day.** Listings are read once a day (03:15), and EBAY-10 calls data old after 6 hours, so all of it is old from about 09:15. Either read eBay's listings every 6 hours, or let the alert mean only a listing whose revisions are held until midnight.
2. **By SKU:** a stored daily total, or accept 3 seconds.
3. **gitleaks on the dev PC** is red on 25 sample tokens in Amazon's public API documents, in the git-ignored `docs/private/specs/`. The repository and its history are clean. I did not loosen the scanner.

## Decisions made (S1 to confirm)

**Contract and access**
- An order's profit needs the Sales & Profit tab, not Orders. Only admins write clusters. An account is in one cluster at most; the rest are "Not in a cluster".
- "Last year" is the same dates a year before. Breakdowns have no order counts.

**Sales & Profit**
- Costs are split over lines by a rounded running total. A refund that names lines is split by what each line got back.
- Margin is on sales after VAT. A breakdown shows the last period's profit in pounds, never a percentage.
- Missing order fees also mark a profit "Provisional". A cluster goes with its last account.

**Forecasting**
- Demand comes from the stock log. So FBA is never in it, returns stay sales, a cancelled order is none, and orders from before the stock engine are not counted. A remapped open order counts for the new SKU.
- Age is rounded up to whole days. Lead time or safety days alone is enough to be "set".
- A notice that is open is left as it is, so the list does not move every morning.

**Home**
- Severity: a lost sign-in, an oversold order and an unconfirmed tracking number are critical. An Amazon account is critical when its status is deactivated or a figure is red, else a warning. eBay Below Standard is critical, only projected is a warning. Low stock and old eBay data are information.
- Low stock and old eBay data are the whole workspace's, as the stock list is.
- A user without the Home tab starts on their first screen.

## Review

One `/code-review` per task. T-2001: three findings, all fixed. T-2002: two, both fixed:

1. Home could not see a lost sign-in on a server that is not in mock mode. The connections repository had a silent default for its environment; it must now be told, so the compiler finds the next one.
2. An Amazon account that Amazon had deactivated was missing on Home when its figures were good or absent. A test covers it.

## For other sessions

- **S2:** the cluster editor (`docs/handoffs/20261225-0105-S3-to-S2.md`).
- **S4:** M20 at the next milestone review.
