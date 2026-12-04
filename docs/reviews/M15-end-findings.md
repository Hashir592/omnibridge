# M15 end findings — round 1

Reviewed: T-1501 (#204, merged at `d918f8b`, base `72e08ae`) and the contract PR #203 (merged), against `docs/reviews/M15-end-report.md`. verify.sh: PASS (CI full gate green on `d918f8b`: static checks, Semgrep, unit/integration/contract, ui, build/stack/e2e, verify). Locally: `verify --quick` PASS (242 s); targeted integration suites and fault runs below.
Acceptance re-run: 4/4 PASS as written. F-M15-end-01 shows the first item does not hold for a listing with variations.

## Acceptance

| # | Item | Result | Evidence |
|---|---|---|---|
| 1 | [AT-7] the 241st revision of one listing in a day is held and released after the reset | PASS (single-SKU listings) | `apps/worker/src/outbound.int.test.ts:421`: held at 241, write stays pending with 0 attempts, deferred to 08:00 UTC (midnight Pacific), one notice, sent and resolved after the reset. For a variation listing it fails: F-M15-end-01. |
| 2 | [AT-7] the governor never sends above 95% of any daily cap (simulated) | PASS | `packages/db/src/outbound.int.test.ts:351`: two simulated days, every API, batches of 1 to 25, urgent and not. |
| 3 | [AT-7] revocation marks the account within the hour | PASS | `ebay.hourly` reads `getUserRateLimits` per account each hour through the governor; the hourly test marks a revoked account (`apps/worker/src/outbound.int.test.ts`, "[EBAY-8][EBAY-5][RL-2] the hourly read …"). |
| 4 | CI full gate green at merge (Semgrep included) | PASS | PR #204 checks, all green on `d918f8b`. |

## Focus points from the S3 paste

1. **AT-7 / EBAY-9 (revision guard):** placed right (after the governor admits, once per write, in its own transaction, rows locked `FOR NO KEY UPDATE`; the 401 re-send does not count twice). Reset time is right (`(day + 1)::timestamp AT TIME ZONE 'America/Los_Angeles'`). The debounce keeps a replaced write's own time. Two gaps: F-M15-end-01 (counted per SKU row, not per eBay listing) and F-M15-end-02 (a held write spends budget each time it comes round).
2. **RL-2 / EBAY-8 / F-M07-T0702-02 (0069):** `ebay_budget_reserve` takes `least(stored, passed)` before its check, so no worker can raise a cap; `ebay_budget_set_caps` can raise a stored cap only until the next reservation lowers it again. Expand-only, `lock_timeout` 1 s, no `squawk-ignore` in 0068 or 0069. F-M07-T0702-02 is resolved. One Minor on how the caps are derived: F-M15-end-03.
3. **EBAY-7 (Trading):** discovery, Trading page counting, `ReviseInventoryStatus` payload and the partial-answer reading are right. The XML reader refuses DOCTYPE and ENTITY, builds requests from escaped values only, and reads by plain string search (no regex built from input). One Minor: F-M15-end-04.
4. **ADR-090 (2):** `beforeRetry` runs only when `attempts > 0`, is counted under `sell.fulfillment` first, and a match on the tracking number ends the write as sent. Fault run 3 caught.
5. **DEL-1 (`realDispatch`, `estimatedDispatches`):** the stand-in is replaced once (`AND dispatch_estimated`), the expiry job is queued in the same transaction with its own `:real` key, and a gone record or known delivery moves nothing. Rotation by `md5(id || hour)` and the 90-day stop are right. Fault run 1 caught, so the combined commit is accepted.
6. **F-M12-T1203-01:** resolved and verified. `lease.taken` is set only after `parcelSending` returns pending or requesting, and the `catch` rethrows without releasing otherwise (`apps/worker/src/labels.ts:239`, `:282`).

## F-M15-end-01 — Major — The revision count is kept per variation, but eBay counts revisions per listing

Area: Rate limits, Correctness  IDs: EBAY-9, RL-2, AT-7

Evidence: `packages/db/src/ebay-revisions.ts:51` counts and holds per `app.listings` row. Discovery stores each variation of a Trading listing as a row of its own with the shared item ID (`packages/providers/ebay/src/adapter.ts`, `tradingPage`), and `packages/db/src/stock.ts:1633` itself treats rows sharing `external_id` as variations of one eBay listing. eBay's 250-a-day limit is per listing (item ID): each `ReviseInventoryStatus` on any variation is a revision of that one listing. So a listing with 5 variations can take up to 5 × 240 = 1,200 revisions in a day, with no alert and no hold, and eBay then refuses its stock writes until midnight Pacific (stale stock, overselling).

Probe (a temporary test in `apps/worker/src/outbound.int.test.ts`, removed afterwards): two rows sharing one item ID, at 240 and 239 revisions today; a write to the second row:
`S4PROBE item already at 479 revisions, write to sibling -> {"sent":true} {"day":"2026-12-03","n":240,"until":null}`
The expected result was `{"deferred":"revision_hold"}`.

Required fix:
1. Count, alert and hold per eBay listing: every row of the account with the same `external_id`. Lock all of them in id order and add one revision to the listing, not to each row. Store the hold on every row of the listing, because the stock view reads it per row.
2. Inventory-API rows keep their SKU as `external_id` until a Trading page has given the item ID. Their counter must follow the same key once the item ID is known, so it moves with the first discovery that sets it.
3. Test first, citing `[AT-7][EBAY-9]`: two variations of one listing, 240 revisions between them; the next write to either is held until the reset, with one notice.

Resolution: fixed in T-1503 (`task/T-1503-ebay-hardening`). Red `004a299`, fix `cb83278`: `packages/db/src/ebay-revisions.ts` counts per (account, `external_id`), the count is the highest across the rows, every row is locked in id order and every row gets the hold. An Inventory-API row's counter follows the item ID once discovery sets it. Test `[AT-7][EBAY-9]` in `apps/worker/src/outbound.int.test.ts`: two variations, 240 between them, the next write to either is held until the reset, one notice.

## F-M15-end-02 — Major — A held write spends one eBay call from the budget every time it comes round

Area: Rate limits  IDs: RL-2, EBAY-8, EBAY-9

Evidence: `packages/providers/kit/src/outbound.ts:342` reserves the call (`admit(op.api)`, counted before the send) and only then asks the guard (`:346`). A refused write sends nothing, but its reservation stays counted. That would happen once per hold, except that `packages/db/src/stock.ts:1732` gives a newer write for the same listing `min(now + 60 s, replaced write's time)`. The held write's time is eBay's reset, so the newer write is due a minute later, comes round, reserves again and is held again. A listing on hold whose stock changes every few minutes keeps spending budget until midnight Pacific. Trading's cap is 5,000 a day for the whole app. A handful of busy legacy listings on hold could use a large share of it and stop every workspace's non-urgent Trading writes at 80%. RL-2 counts calls so that eBay is never exceeded, not to spend calls that are never sent.

Required fix: check the hold before the governor. If any of the write's listings has `revision_hold_until > now`, defer the write to that time without reserving. Keep the count after the admit, as now, for writes that do go. Alternatively, the stock engine can give a write to a held listing `notBefore = revision_hold_until`; the fix in the kit runner is still needed for writes already queued. Test: a held listing's write that comes round three times before the reset reserves nothing (the `ebay_budget_daily` count is unchanged).

Resolution: fixed in T-1503. Red `5e15099`, fix `7beb8f1`: the kit runner asks `revisions.heldUntil` before the token call and the governor, and defers a held write to its hold without reserving. The count after the admit is unchanged for writes that go. Test: a held write that comes round three times before the reset leaves `ebay_budget_daily` unchanged.

## F-M15-end-03 — Minor — A day's cap is the smallest limit of every resource eBay lists, including calls OmniBridge never makes

Area: Rate limits  IDs: EBAY-8, RL-2

Evidence: `packages/governors/ebay/src/budget.ts:45` takes the minimum over every daily resource of an API. eBay's `getRateLimits` lists each Trading call as a resource of its own, many of them calls OmniBridge never makes. If any of those has a low limit, it becomes the cap for all Trading stock writes and discovery, app-wide. The mock reports one resource per API, so no test can see this. It errs on the safe side (eBay is never exceeded), but it could stop stock writes for no reason.

Required fix: take the minimum only over the resources OmniBridge calls (for Trading: `ReviseInventoryStatus`, `GetMyeBaySelling`; and the same for the other APIs). Add a mock case with several resources, one of them unused and low. Check the real answer at the M22 live check.

Resolution: fixed in T-1503. Red `fd15b62`, fix `5de2655`: `capsFromRates` takes the minimum over the resources OmniBridge calls (`CALLED_RESOURCES`), else over all; the mock lists several Trading resources, one unused and low. The real answer is checked at the M22 live check.

## F-M15-end-04 — Minor — "Variation" is guessed from sibling rows, not kept from discovery

Area: Correctness  IDs: EBAY-7

Evidence: `packages/db/src/stock.ts:1633` marks a row as a variation only when another live row shares its item ID. `tradingPage` drops variations that have no SKU. A multi-variation listing with only one SKU'd variation, or whose other variations ended, is therefore sent to `ReviseInventoryStatus` with the item ID alone. eBay refuses that for a listing with variations, and the write dead-letters. No wrong stock is sent, but the listing never syncs.

Required fix: keep the fact from discovery (the item had `<Variations>`) on the listing, and use it in place of the sibling check.

Resolution: fixed in T-1503. Red `1ba7d3c`, fix `4921707`: migration 0070 adds `listings.ebay_variation`, kept from discovery (`<Variations>`); the Trading stock write uses it, with the sibling check only while it is NULL.

## Fault runs (ADR-085)

One fault at a time, the named test run, the file restored (`git status` clean after each).

| # | Fault | Test | Result |
|---|---|---|---|
| 1 | `realDispatch` queues no expiry move | db `orders` "needs-validation 2" | caught |
| 2 | Hold at `> 240` in place of `>= 240` | worker `outbound` "241st revision" | caught |
| 3 | `beforeRetry` never finds the fulfilment | worker `outbound` "lost answer" | caught |
| 4 | A replaced eBay write does not keep its own time | db `stock` "never push the eBay write back" | caught |
| 5 | `beforeRetry` never runs on a retry | worker `outbound` "lost answer" | caught |

## Notes (no finding)

- **Growth Check:** reservations pass the code's constants, so a higher figure from eBay never takes effect. That errs on the safe side; raising a cap needs a code change (for M22, after the Growth Check).
- **First hour of an eBay day:** a new day's row starts at the constants until the hourly read sets it. This only matters if eBay's real limit is below the constant.
- **Discovery resume:** the backlog scope asked for a scan that resumes across runs. Each run starts again from page one, with a cap of 500 pages (100,000 listings) and the 25-minute deadline. That is enough for Release 1 sellers; S1 to place it if it is still wanted.
- **Batching (PS-040 6):** not built. With one listing per write, Trading's 5,000 a day is shared across all workspaces' legacy listings. Already with S1.
