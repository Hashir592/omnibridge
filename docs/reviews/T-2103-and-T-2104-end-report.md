# T-2103, T-2104 and S5's Release 2 fixes, end report

S3, 27 Dec 2026, for the list of ADR-121. Synthetic data and our own mocks only.

| What | Pull request | Risk |
|---|---|---|
| Contract for S2 | [#329](https://github.com/Hashir592/omnibridge/pull/329), merged | |
| T-2103 | [#332](https://github.com/Hashir592/omnibridge/pull/332), merged | high |
| S5-20261226-01 (Major) | [#333](https://github.com/Hashir592/omnibridge/pull/333), merged | high |
| S5-20261226-02 and -03 (Minor) | [#334](https://github.com/Hashir592/omnibridge/pull/334), merged | high |
| T-2104, with this report | [#335](https://github.com/Hashir592/omnibridge/pull/335) | high |

## T-2103: the worker keeps up

| IDs | What it does | Tests |
|---|---|---|
| CAP-5, CAP-8 | A queue with work goes on at once. A label does not wait behind a full queue of another kind | `packages/queue/src/runtime.test.ts`, `apps/worker/src/jobs.int.test.ts` |
| INV-5 | The change log reads the orders of its page only | `packages/db/src/stock.int.test.ts` |
| INV-5, INV-8 | The change log and its CSV name the listing that did not get its number, and why | `packages/db/src/stock.int.test.ts`, `apps/web/src/stock.int.test.ts` |

The small load run on this PC, before (T-2101) and on the final code:

| Measured | Before | First run | Second run |
|---|---|---|---|
| Lines that pass | 51 of 53 | 51 of 53 | **53 of 53** |
| Pushes on time (CAP-5) | 0.3% of 364 | passed | 100% of 279 |
| 50 labels (CAP-8, limit 120 s) | 102 s | passed | 32 s |
| Stock movements, p95 | 1,143 ms | passed | 138 ms |

In the first run one request to the expenses list failed and the profit page took 3,056 ms at p95. Neither came back in the second run. **I did not find the cause.** The run on the empty server (T-2202) has to show whether it was this PC.

## T-2104: the server gaps

| Point | What it does | Tests |
|---|---|---|
| a, ORD-9 | The rows of Orders and of the desk carry the warnings of the whole group, from one place in the code | `packages/db/src/order-groups.int.test.ts` |
| b, SHP-9 | "Same buyer as": the vault matches, db-main keeps the order's ID, and it goes with either buyer record | the same, `apps/worker/src/orders.int.test.ts` |
| c, SAFE-2, EBAY-10 | One read of the accounts a user may see, whatever tabs they have | `apps/web/src/connections.int.test.ts` |
| d, NTF-1, USR-9 | The notice comes when a review opens and goes when it is complete | `apps/worker/src/auth-mail.int.test.ts`, `apps/web/src/people.int.test.ts` |
| e, AUD-1 | Values from before for allocations and buffers. The same gap is closed for COGS, VAT type, label costs, shipping rules, the website's key and the modules | `apps/web/src/stock.int.test.ts`, `catalogue`, `shipping`, `website`, `auth` |
| f, FIN-3 | An edited transfer shows its description and lines, before and after | `apps/web/src/finance-sources.int.test.ts` |
| g, WWW-1 | `www` goes to the bare domain | `tests/config/repo-rules.test.ts` |
| h, WWW-5 | 90 days after they are resolved | `apps/site/src/policy.test.ts` |
| i, AD-3 | Runs older than 13 months go daily, with their items | `packages/db/src/ads-rules.int.test.ts` |
| j, AD-3 | The 7-day wait of a weekday budget has a test, a runbook text and its Resolution line | the same |
| k, DEL-4 | A feedback text cleared by hand is in the off-site journal, by ID, and a restore clears it again | `apps/pii-vault/src/deletion.int.test.ts`, `packages/db/src/account-deletion.int.test.ts` |
| l, AD-6 | Both accounts leave and come back: yes, the adverts counted twice. They now count once when the old and the new seller account share an order number | `packages/db/src/profit.int.test.ts` |

## Tests that were green before the fix

1. **T-2103, "a label does not wait for a full queue":** each kind of job already had its own worker. The test stays as a guard.
2. **T-2104 j:** the code stays as it is (ADR-121), so its test only holds it.

Every other new test was seen red first.

## Where the acceptance is not fully met

1. **a, `different_service` is never raised.** No order stores the delivery service its buyer chose, so it cannot be known.
2. **l:** without an order number that both accounts have, nothing says that it is the same seller, and nothing is guessed. The charge then counts twice, as before.
3. **CAP-7, a year of 100,000 orders:** the speed test in `profit.int.test.ts` still takes 2.0 to 2.5 s on this PC against 2 s, as before these changes. Once, with other tests running beside it, one page took 4.5 s. CI is the judge.

## Risks

1. **Feedback cleared by hand is remembered per eBay account row.** After a disconnect, the deletion on day 10 and a new connection, eBay's words may come back (also S4's note).
2. **Feedback that came after the backup was taken and was cleared by hand** comes back with the next read after a restore. The runbook says how to find it.
3. **A suspicion, not tried:** a seller who is deleted and connected again within 90 days may have orders, VAT, fees and payouts stored a second time, because the new account is read from the start.
4. **Long lists in the audit log** show only what changed, then "… and N more", because one entry holds 8 KB. The transfer itself keeps every version whole.

## For S1 to decide

PS-059 has the choices to confirm. Still open from S5's audit: 01, point 4 (a suspended workspace's rules still run) and "at once or day 10"; and finding 04.

## Review

One `/code-review` per pull request, at high. Each important finding was fixed before the merge, with a test.

| Pull request | Important findings |
|---|---|
| #332 | 1: the change log of one SKU could name another SKU's listing as failed |
| #333 | 1: a deletion of eBay data that failed for good was never tried again |
| #334 | none |
| #335 | none |
