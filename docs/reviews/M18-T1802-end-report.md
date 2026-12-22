# M18, T-1802 end report: Amazon health, feedback, returns and review requests

S3, 22 Dec 2026. Normal tier. S4 reviews it in Release 3, with M14 (S1, 22 Dec). All on the mock: no real Amazon account was read.

## S1's points (part B)

- **B1. Contract first: done.** #244 merged; T-0327 was built on it (#249, a draft until this is on main).
- **B2. Build it as the backlog lists it: done**, with the halfway pause (ADR-080) and red-first commits (ADR-085). What it cannot give is under "Limits".
- **B3. End report, PR with auto-merge, one block for Session 1: done.** No S4 block.

## What it does

- **Daily reports** (`amazon.report`): health, feedback and returns, once per London day per account, each with a versioned parser. The rater's email, the tracking ID and the item name are dropped while parsing.
- **Health card (HLT-1, HLT-4, HLT-5):** five metrics with thresholds an admin can change; one alert when a metric gets worse, cleared when it recovers.
- **Recovery Estimate (HLT-7):** for the Late Shipment Rate, the day it is under the amber figure again if nothing more ships late.
- **Feedback (HLT-6, CS-4):** counts, the newest comments, and an alert for new feedback of 3 stars or fewer.
- **Returns (ORD-7):** Amazon's returns beside refunds in Orders > Returns, with the reason, status and A-to-z flag, one alert per new claim, and an Estimate of the day to answer by.
- **Review requests (CS-5):** a daily job, off until an admin turns it on per account, with SKUs to leave out. An order is asked about from 5 days after its earliest promised delivery day to 30 days after its latest.

**One request per order, ever.** The order is marked as asked in its own transaction, in the moment before the request goes out. A lost answer, a crash or a second job therefore never sends another. Only an answer that says nothing was sent takes the mark off. The kill switch, maintenance and the account's own switch are read again in that same transaction.

## Acceptance

- `[CS-5]` one request per order, ever: PASS (`apps/worker/src/amazon-reviews.int.test.ts`; 11 of its 13 tests failed on a stub first).
- `[AT-22]` no eBay and Amazon metrics side by side: PASS (`apps/web/src/amazon-health.int.test.ts`).
- Full gate, Semgrep included: runs in CI on this PR.

## Review

One `/code-review`: five findings, all fixed, each with a test that failed first.

1. A health alert stayed open after an empty reading or a changed threshold, although the metric was good.
2. An account with no returns at first got no answer-by day for its first A-to-z claim.
3. A review request tried again after a rate limit did not read the kill switch again.
4. A report that Amazon fails every time was asked for without end. Now at most twice a day.
5. **Every serial job (`packages/queue`):** a job that ran out of tries stayed failed in pg-boss and held back every later job of its account and type, order polls included. Its last failure now goes to the dead-letter queue and the job completes, as a permanent error did already.

## Limits

- **HLT-7 covers late shipments only.** Defects, valid tracking and cancellations are Amazon's to count: OmniBridge holds no claims or chargebacks, and does not keep whether a buyer or the seller cancelled.
- **HLT-6 star average and positive count are unknown**, never 0: Amazon documents 1 to 3 star feedback only (PS-046).
- **The A-to-z day is 2 days after the claim was first seen.** Amazon gives 72 hours and the report is daily. A claim already there on the first report has no day.
- **An order without a delivery window from Amazon is never asked about.** An Amazon return whose order OmniBridge does not hold is not listed.
- **The Buyer Solicitation role** must be in the role submission. Without it each day stops after 5 refused calls; the account stays connected.

The new checks for a real account are 13 and 14 of the verify-live list in `docs/ops/runbooks/amazon.md`.
