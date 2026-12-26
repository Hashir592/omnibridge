# M19 Amazon Ads, end report

S3, 26 Dec 2026. Contract [#304](https://github.com/Hashir592/omnibridge/pull/304), T-1901 (high, [#312](https://github.com/Hashir592/omnibridge/pull/312)), T-1902 (high, [#316](https://github.com/Hashir592/omnibridge/pull/316)), T-1903 (critical, [#317](https://github.com/Hashir592/omnibridge/pull/317)). Synthetic data and our own mock only: no call has ever gone to Amazon.

## How it was built

**T-1901.** One Ads sign-in per seller; the admin picks the profiles. The platform has one report place (`ads_report_slot`) and one queue. Each send is counted before it goes, and the daily refresh goes before the history. Four day tables per company; a re-read replaces its days. `figure-rows.ts` counts ad spend once: from the first day the reports hold, and before it, or after a deletion, from the payout and the invoice.

**T-1902.** An edit is one row with one result, sent through the outbound path. The worker reads Amazon before each write and never sends again what may be there already. A new campaign is made paused, part by part, and switched on last. Uploaded reports go into the same tables, and do not count while an Ads profile is picked.

**T-1903.** A run is one transaction with its edits, under the lock of its profile, so it happens once or not at all. A dry run goes the same way up to the send. The caps and conditions are pure functions in whole pence (`packages/core/src/ads-rules.ts`). A budget by weekday keeps the usual budget beside it until that is back.

## What is done

| IDs | What it does | Tests |
|---|---|---|
| ADS-1, ADS-2 | Connect, Re-authorise, profiles, the module switch, a 30-day warning before consent ends | `packages/contract/src/advertising.test.ts`, `apps/web/src/ads-connect.int.test.ts`, `apps/worker/src/ads.int.test.ts` |
| ADS-3, ADS-4 | Warehouse per company; one report at a time on the whole platform, and never past the cap | `packages/db/src/ads-warehouse.int.test.ts` |
| ADS-5 | Upload of the console's reports: checked, previewed, all or nothing | `packages/core/src/ads-csv.test.ts`, `packages/db/src/ads-figures.int.test.ts` |
| ADS-6 | Development and CI reach only the mock | `mocks/provider-mocks/src/ads.test.ts`, `apps/worker/src/ads.int.test.ts` |
| AD-1 | Campaigns, ad groups, targets, products with dates and comparison | `packages/db/src/ads-figures.int.test.ts` |
| AD-2 | Edits and the campaign wizard | `apps/worker/src/ads-edits.int.test.ts` |
| AD-3 | Rules: dry run, caps, run log, budgets by weekday | `packages/db/src/ads-rules.int.test.ts`, `packages/core/src/ads-rules.test.ts` |
| AD-4 | Negative keyword finder | `packages/db/src/ads-figures.int.test.ts` |
| AD-5 | Deletion after 10 days, on the certificate, and again after a restore | `packages/db/src/ads-warehouse.int.test.ts`, `apps/worker/src/ads.int.test.ts`, `packages/db/src/account-deletion.int.test.ts` |
| AD-6 | Ad spend once in the P&L and in Sales & Profit | `packages/db/src/profit.int.test.ts` |

## Risks

1. **Amazon's field names are our best reading.** Its guides disagree. They are in one file, `packages/providers/ads/src/names.ts`, and first on the verify-live list in `docs/ops/runbooks/amazon-ads.md`.
2. **About 90 reports a day for all sellers together.** A new seller's history can take days. Whether the limit is per app or per seller is on the verify-live list.
3. **No rule has run on real adverts.** The runbook starts with one paused test campaign.
4. **After Disconnect or lost rights OmniBridge cannot put a budget back.** The runbook says what to tell the seller.

## For Hashir and S1 to decide

1. **Backups keep Ads data for 14 days; Amazon may ask for all of it to be gone within 72 hours.** The live data goes within about an hour. I advise to accept it and say so to Amazon if they ask (PS-055, point 1).

## Decisions made (S1 to confirm)

The full lists are PS-055 (T-1901), PS-056 (T-1902) and PS-057 (T-1903) in `docs/DECISIONS.md`. PS-055 point 2, the console switch, is solved: S2 built it in #313. Not in those lists:

**Connection and figures**
- A profile is linked to a seller account by the seller ID when that is clear. The admin can change it.
- When a company takes over the profile of an account that it disconnected, the old copy is deleted at once. Another company waits until day 10.
- A seller account that is deleted and then linked again by hand would count its old held charges again.
- Lists are A to Z, and a total is the sum of the listed rows. Negatives that are archived, or known only from a report, are hidden. A product is one ASIN, SKU and Master SKU.

**Edits**
- Two edits of the same value while the first waits: one wins, and the other says "changed at Amazon". The same edit twice is `already_there`.
- The daily total shown before a send counts only the edited campaigns that are on afterwards.
- When Amazon says "no access", the edits end as read-only.
- An edit that was given up says "not confirmed", even when nothing was sent.

## Review

One `/code-review` per task. T-1903 at high: three findings, all fixed, each with a test written first.

1. Rules went on while the Advertising module was off. Now none runs, unsent edits are dropped and the usual budgets go back.
2. The budget of a schedule whose day was over could stay for another day when the next schedule took nothing over.
3. A rule added a negative again that somebody had just removed at Amazon.

## For other sessions

- **S4:** T-1903 alone, then M19. **S5:** the Ads sign-in and the deletion, in the Release 2 audit (ADR-116 16).
- **S2:** the rule screens against the real server, and texts for six upload errors (`docs/handoffs/20261226-0155-S3-to-S2.md`).
- **Not built, asked for by S2 on 25 Dec:** a list of new campaigns that are not finished. After a reload the screen cannot find a stopped one again. It needs a new route, so it needs S1's yes.
