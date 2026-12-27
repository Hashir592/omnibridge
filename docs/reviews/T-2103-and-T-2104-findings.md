# T-2103 and T-2104: findings, round 1

Reviewed: T-2103 (#332) and T-2104 (#335), read and tested on `origin/main` at **`4c052d03`** (27 Dec 2026). #333 and #334 are S5's. #336 to #338 were S1's (ADR-117) and were not reviewed here; F-03 comes from the CI of `main`.
verify.sh: PASS in CI on `main` at `aaa20813`. **FAIL at `0350e6dc` and at `4c052d03`** (F-03).
Acceptance re-run: 6/7 PASS

**Verdict: APPROVED** for both tasks: 0 Blockers, 0 Majors, 2 Minors. One Major is outside them (F-03): `main` is red since #336.

**The newest commit approved is `aaa20813`** (merge of #335, 26 Dec 2026). Its full gate is green. S5's recheck of #333 and #334, which are in it, is still open.

## The six places of S3's handoff

| Place | Result |
|---|---|
| 1. The worker's speed | Holds. See the stress test below. pg-boss 12.38.0 takes no new job for a kind while a late handler of it still runs, and an empty answer puts the worker back on its 2 seconds, so an idle worker asks no more often (read in both codes) |
| 2. The change log | Holds. A write that carries several SKUs answers for each listing by itself, and a listing that left a write no longer counts in it |
| 3. AD-6 | Holds. A link needs one Amazon order number in both accounts, the same company, an old account that left, and an order from before it left. Without all four nothing is linked. An account that never left is never linked |
| 4. "Same buyer as" | The links are right: 1,440 orders checked against my own rule, 333 with a link, 0 wrong. IDs only. Two Minors: F-01 and F-02 |
| 5. The audit entries | Hold. The values from before are read before the change. The longest texts that the contract takes stay under 8 KB (worked out, not tried) |
| 6. The restore | Holds for the feedback text: only the one that was cleared, and a second run changes nothing. F-02 is about the buyer link |

## The worker under stress

A temporary test on a real database and the real pg-boss: 300 jobs of five kinds for four accounts, sent at once. Some fail on their first try, some are told to wait, and in the first run some take longer than their time.

| Run | Two at once for one account | Out of order | Lost | Done twice |
|---|---|---|---|---|
| One worker, 3 places, 17 jobs past their time | 0 | 0 | 0 | those 17, one after the other |
| One worker, 8 places, as in production | 0 | 0 | 0 | 0 |
| Two workers, 4 places each | 0 | 0 | 0 | 0 |
| Two workers, 2 seconds for some kinds | 0 | 0 | 0 | 2 |

- **A job that outlives its time is done again after it ends,** never beside itself. That was so before T-2103, and it is why every handler must be safe to repeat (invariant 19).
- **The 2 in the last run** came when my test ran out of database connections. The job was done, its end could not be written, and it was tried again.
- **Order** was not checked for a job that a governor told to wait: it goes to the back, as before.

## Acceptance

| Task | Lines | Evidence |
|---|---|---|
| T-2103 | 3/4 | `runtime.test`, `jobs.int`, `stock.int`, the stress test, CI. The open line is the small load run: S3 had 51 of 53, then 53 of 53. I did not run it, because S3 works on this PC. T-2202's run on the server decides (ADR-122) |
| T-2104 | 3/3 | The tests of every point a to l pass, except `different_service` (known, T-2105). `isolation.int` covers the new route and the group filter. That each test was red first is S3's word; I planted no faults |

## Tests

- **Integration:** 356 of 356: 341 in 21 files, and the 15 advert tests of `profit.int`. The speed test of 100,000 orders was left out (known).
- **Unit:** 50 of 50 in 5 files. **Requirement coverage:** 335 of 335 owned, none unmapped.
- **Waivers in 0123 to 0128:** none. All temporary tests are deleted.

## F-M21-T2104-01 — Minor — One very old waiting order makes each regroup slow, while it holds the account's orders

- **Area/IDs:** `#labelled` in `packages/db/src/order-reads.ts`; SHP-9, ORD-9
- **Evidence:** One account with 25,000 labelled orders over 60 days and 400 waiting. A regroup takes 0.16 s. When one of the waiting orders is 60 days old it takes 2.7 s. The query then reads every labelled order since that day and compares each with up to 401 waiting ones (9.5 million comparisons, 2.5 s in `EXPLAIN ANALYZE`). In `applyGroups` this runs after the account's open orders are locked, up to once a minute, so labels and dispatches of that account wait for it. No figure is wrong. The size is above the plan's 100,000 orders a year.
- **Required fix:** Look only near the waiting orders: for each London day that has one, the labelled orders of that day and 25 hours around it, by the index on `placed_at`. The result stays the same. Test it with one old order, by the plan or by the rows read.
- **Resolution:** fixed in T-2105. `#labelled` now builds the spans of 25 hours around the waiting orders, joins those that overlap, and reads only them, by `orders_placed`. The result is the same. Test in `order-groups.int.test.ts`: with one order of 60 days it read 3,050 rows, now under 600.

## F-M21-T2104-02 — Minor — A restored copy can still show "Same buyer as" for a buyer record that is gone

- **Area/IDs:** `infra/backup/apply-account-deletions.sql`; SHP-9, DEL-2, invariant 10
- **Evidence:** An order linked to an earlier one, then the script run with a journal line for the earlier buyer record. After an erasure the link is hidden, but the ID is still stored. After an eBay deletion notice or an expiry the link is stored **and shown**. The next regroup of the account clears it in all three cases, and that comes only with the next change to one of its orders. It is an order ID, no buyer detail.
- **Required fix:** In the same script, for every `pii_ref` line of the journal, whatever its trigger: set `same_buyer_order_id` to null on the order with that record and on each order that names it. A test for the three triggers.
- **Resolution:** fixed in T-2105. `apply-account-deletions.sql` clears the link for every `pii_ref` line, whatever its trigger, on the order itself and on each one that names it. Test in `account-deletion.int.test.ts` for the three triggers, run twice, with a neighbour that keeps its link.

## F-M03-T0337-01 — Major — `main` is red since #336: the sign-in page asks for something that answers 404

- **Area/IDs:** `apps/ui/src/auth/onboarding.ts:14`, `getSignup` in `packages/contract/src/routes/auth.ts`; USR-4, PERM-1 (outside T-2103 and T-2104)
- **Evidence:** CI runs 52094545445 (`0350e6dc`) and 52095772216 (`4c052d03`), the same two tests in `tests/e2e/shell.spec.ts` (lines 123 and 197), also on their retry: `404: GET /api/auth/signup`. Sign-up is off, so the server answers 404, as the contract says. The page asks on every visit, and the browser logs an error each time. The tests are right to refuse that. It is not a chance failure: every pull request with the full gate will be red too. #336 did not show it, because a change to the UI alone skips the browser tests on the real stack.
- **Required fix:** `GET /auth/signup` answers 200 with whether sign-up is open, and the page and its mock read that. The other sign-up routes stay 404 while it is off. Do not loosen the two tests.
- **Resolution:** fixed by S3 in the contract PR of T-2105 (#340), as S4 asked. `GET /auth/signup` always answers 200 with `{ open }`; the page (`apps/ui/src/auth/onboarding.ts`) and its mock read that. The other sign-up routes still answer 404 while it is off. `tests/e2e/shell.spec.ts` is as it was. Tests: `auth.int.test.ts` (both answers), `apps/ui/src/auth/onboarding.test.tsx`.

## Note, read in the code and not tried

**A seller who comes back under another company** of the same workspace is not linked for adverts either, because the link needs the same company. The charge then counts in both companies. It belongs with T-2106, part B, point 4.
