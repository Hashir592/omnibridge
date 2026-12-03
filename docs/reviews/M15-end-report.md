# M15 eBay core: end report (S3, 3 Dec 2026)

Module: M15, eBay core only (ADR-079 6, ADR-095). One task, T-1501 (high), plus the contract PR. T-1502 (messages, feedback, health, finances) stays in Release 2/3. This module closes the last Release 1 milestone: S4 reviews eBay core next, then S5 runs the Release 1 audit.

## PRs

- **#203, the contract** (merged 3 Dec). It closes S2's four route gaps from T-0320 (ADR-096) with real data:
  - `shipments` on getOrder;
  - `lines` on DeskRow;
  - pill counts on the desk, and `view_counts` on listOrders (`counts=true`);
  - `any_flag` on listOrders.

  For eBay it adds the RuName accept and decline URLs (`/connect/ebay/callback`, `/connect/ebay/declined`), `revision_hold` and `channel_read_at` on listings, and `ebay_rate_limits` in the console's live usage.
- **T-1501** (`task/T-1501-ebay-core`, PR with auto-merge): everything below.

## How it was built

**First commits (ADR-095):**
- **F-M12-T1203-01:** a label attempt now releases a parcel lease only when it took it. S4's two worker tests are in; the full-cap one was red first, and the lost-answer one goes red with fault 7.
- **ADR-090 (4):** an Evri clientUID is the parcel's own UUID. PRD v1.4 already said so; the old `{orderRef}-{n}` helper and its test went with the old rule.
- **ADR-090 (6):** a channel cancellation after auto-dispatch leaves the order Dispatched and cancels its held push. It resolves the 4-hour alert and raises one `shipping.cancelled_after_dispatch` notice, which the label's void resolves.

**The mock against eBay's official files:** the 9 OpenAPI files and the Trading XSD v1489 were downloaded once from developer.ebay.com, into `docs/private/specs/ebay/` (git-ignored). Five corrections came out of the check:
- `getInventoryItems`' `offset` is a page number. The adapter and mock used a record offset, so real discovery would have skipped items.
- The XSD names Evri `Hermes` (ADR-090 3).
- `bulkUpdatePriceQuantity` takes at most 25 items. One write is one counted call, so the adapter refuses more rather than make calls the governor never counted.
- The Message API's scope is `commerce.message`, so consent now asks for all eight EBAY-4 scopes.
- The rate-limit, fulfilment-list and Trading shapes now follow the spec.

**EBAY-9 revision guard (AT-7):**
- db-main 0068 adds `revision_day`, `revisions_today` and `revision_hold_until` to listings.
- `EbayRevisionGuard` counts each listing of a write once the governor has admitted the send, just before it goes. A deferred delivery spends nothing.
- At 240 the write waits until midnight US Pacific, with one `ebay.revision_hold` notice. At 200 there is one `ebay.revisions_high` warning.
- eBay stock writes wait 60 s, so changes inside the minute make one revision. A replaced write keeps its own send time, so a busy listing is never pushed back for ever.
- The stock view shows the hold until the reset.

**EBAY-8, F-M07-T0702-02:**
- db-main 0069 adds `app.ebay_rate_limits`, a once-an-hour claim for the app read, and the day's caps set from `getRateLimits`. Each cap is the smallest daily limit of the API's resources. `ebay_budget_reserve` can now only lower a stored cap.
- `ebay.hourly` (one job per workspace, from an hourly sweep) reads each account's `getUserRateLimits` through the governor. A revoked token is therefore marked Needs re-authorisation within the hour (EBAY-5).
- One job an hour reads the app's limits. A failure there is logged, never counted against a seller.
- The console shows the figures.
- The simulated-days test shows no API is ever sent above 95% (AT-7).

**EBAY-5:**
- The M07 token refresh race is fixed: `runToken` counts a refresh the run joined as its own.
- A daily `connections.token_watch` raises `channel.auth_expiring` 30 days before a refresh token ends. Reconnecting resolves it.

**EBAY-7:**
- A discovery scan reads the Inventory API's pages, then Trading's `GetMyeBaySelling` active list. Trading's pages are counted as `trading` (5,000 a day). Every active listing comes with its item ID (the listing ID) and its variations.
- A listing is Inventory-API-managed only when the same scan's Inventory API pages found its SKU.
- Legacy listings get stock through `ebay.trading_stock_push` (`ReviseInventoryStatus`, item ID, plus the SKU for a variation, 1 to 4 per call).
- A small strict XML reader (no new dependency) refuses a DOCTYPE.

**ADR-090 (2):** after a failed attempt, a fulfilment retry first reads the order's fulfilments (counted) and skips the write if eBay holds the tracking number.

**S5 T-1001 needs-validation:**
1. eBay's spec says `buyer.username` is the user ID. #160's ID tombstone, which refuses either field, covers it. The parser keeps it in the buyer block only (EBAY-11 test).
2. `ebay.hourly` reads real ship dates for orders stored with a stand-in: 20 per account an hour, rotating, up to 90 days. The deletion date moves as at ingest (PS-036 a).

**Other items:**
- **F-M10-end-16:** fixed in #160. The spec's total rule (without `TAX_BREAKDOWN`) matches the existing test.
- **`ebay.account_deletion.too_large`:** now a critical platform notice, one an hour, still with the 503.
- **EBAY-10:** `channel_read_at` comes from the last discovery. **EBAY-11:** buyer IDs stay in the PII store, and nothing goes to the website (WEB-6). The rest is in PS-040.

## Decisions made

- Listing IDs come from Trading's active list, not one `getOffers` per SKU: one counted call per 200 listings, never hidden calls.
- A variation is told by an item ID shared with another listing of the account.
- The hourly job is per workspace; the app read is claimed once an hour app-wide and counted under the account that makes it.
- Caps: the hourly read sets them; reservations take `least(stored, passed)`.
- `shipping.cancelled_after_dispatch` is a `native` signal; `channel.auth_expiring` covers any provider that states a refresh-token end.

**cross-spawn:** not removed. Before 5 Dec 2026, 18:49 UTC, removing the `minimumReleaseAgeExclude` entry fails CI's frozen install (`ERR_PNPM_MINIMUM_RELEASE_AGE_VIOLATION`, checked locally). The first PR after that time removes it (ADR-093).

## Risks and open points (PS-040)

- eBay termination has no starter yet.
- Four notice types are missing from the PRD table.
- The void of a channel-cancelled dispatched order goes back to Awaiting dispatch.
- Evri's live carrier code needs checking at M22.
- **Batching when the budget is tight is not built.**
- The analytics caps are provisional.

## Test evidence

- Every T-1501 ID is cited (EBAY-1, 3 to 11, RL-2, AT-7).
- `verify --quick` passes locally. Integration suites run locally: labels, shipping, shipping-dispatch, orders, order-list, stock, outbound (db and worker), discovery, connections (db and web), switches, migrate, isolation, audit-retention.
- Red-first commits for every fix. One exception: the real-ship-date step landed together with its test, because the lint hook refused the test-only commit. Its db test was then shown to go red with the deletion-date move removed.
- Review: `/code-review` high, 6 findings, all fixed, each with a red test first.
