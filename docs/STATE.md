# STATE

This file is overwritten at each update, never appended. Keep it under 100 lines. Last updated: 25 Dec 2026 by S1 (ADR-119: one cluster editor, screen fixes).

## Now

- **Phase:** B, local Docker only. Plan of 12 Nov 2026 (ADR-054), fast lane from M07 (ADR-077), halfway pause (ADR-080). Module order is in `docs/plan/MODULES.md`. Closed: M01 to M05, M07 to M12, M15, M16 (M06 waits on the client's legal details).
- **First release tag:** S4 APPROVED `05138ef` (25 Dec). The tag is cut on the day the servers are ready, at the newest commit S4 has named; it holds T-1808 and T-1704 before eBay goes live (ADR-116). The servers are still needed.
- **Merged on the night of 24 Dec (ADR-114):** **M17** T-1701 (#278) and T-1702 (critical, #280): `docs/reviews/M17-end-report.md`, 14 choices in PS-052. **T-1808** (#279): S4's four Minors, with their Resolution lines. **M14** T-1401 (#281, #283): `docs/reviews/M14-end-report.md`. **T-0902** (#284): `docs/reviews/M09-T0902-end-report.md`. #282 fixes an Amazon mail test that failed from 00:00 to 02:00 UTC.
- **M17's T-1703 (#288), M20 (#292, #293) and T-1704 (#298) are done.** **S3 now:** M19 Amazon Ads. The contract (#304) is on main; T-1901 is in its PR (choices in PS-055); then S4's three Minors of M20, T-1902 and T-1903 (critical, go given): `docs/handoffs/20261225-0300-S1-to-S3.md`.
- **Reviews:** finance approved by S4 up to `8150824`; its one Minor is fixed in #305 (S3). S5 is clear on T-1701. M14, M20, T-0902, T-1704, T-0330 and T-0331 approved by S4 at `4f17b6b`, three Minors with S3 (`docs/reviews/M20-milestone-findings.md`). **S2:** T-0330 and T-0332 merged; next T-0333 when M19's contract (#304) is on main (`docs/handoffs/20261225-1932-S1-to-S2.md`). **S6 (GPT Astra in the cloud, ADR-117 to ADR-119):** T-0334 and T-0335, side by side (`docs/handoffs/20261225-1930-S1-to-S6.md`, `-1931-`).
- **M15 and M18:** approved by S4. M13 waits on DPD's official spec, M06 on the client's legal details.
- **Fault runs (ADR-085):** S3 proves tests by red-first commits and plants a fault by hand only for a guard, on that test alone; task-wide runs are S4's. Provider specs are in `docs/private/specs/` (git-ignored).
- **Screens:** `BUILT` in `apps/ui/src/app/nav.ts` is the one list of built screens; a page that becomes real also goes into the menu lists of `tests/e2e/shell.spec.ts` (real stack, CI only). The dev seed has an operator with no workspace (`DEV_ONLY_DEMO_OPERATOR`). The eBay and Amazon inboxes share `inbox-parts.tsx` and `thread-parts.tsx`. A rating without a comment offers no reply (ADR-108).
- **Operators (T-2203, 0089):** only the one-off `operator` container (ob_owner) adds, helps or removes one: `docs/ops/runbooks/first-operator.md`. The minute job `queue.release-failed` ends serial jobs that pg-boss itself failed, so no account stays blocked.

## M18 in short (what later modules use)

- **Tables:** `amazon_accounts` and `amazon_connect_states` (0080); `outbound_writes.progress` (0083); `amazon_accounts.deletion_warned` (0084). The seller ID is unique across the database (AMZ-7).
- **Gate:** `gateAmazonAccounts` (worker): an Amazon account reads as disconnected until its first call (`amazon.first_call`) confirms it, and once its clock runs or its data is gone.
- **Calls:** adapter `packages/providers/amazon/src/adapter.ts`, operations in `apis.ts`. Orders v2026-01-01 every 2 minutes (`amazon.orders`); listings report `GET_MERCHANT_LISTINGS_ALL_DATA`; FBA stores no buyer and moves no stock. **Governor:** per seller and operation; each retry after a 429 takes a token (`beforeRetry` in the kit's `governor.run`); 8 spent attempts become a provider rate limit.
- **Stock:** `amazon.stock_push` waits 30 s and joins pending writes (max 500); up to 20 go as patches (answered SKUs stay in `progress` and are never sent again), more as one feed (`ProviderPending`, checked every minute for 2 hours). **Tracking:** `amazon.shipment_confirmation` (v0 confirmShipment) on TRK-2's schedule; `getOrder` PACKAGES before a retry.
- **Deletion:** hourly `amazon.watch`: a revoked account's clock starts from `needs_reauth_at`; Disconnect starts it in web; warnings days 1, 5, 9; day 10 `requestDeletion('amazon_revocation', channel_account)`, then `app.amazon_account_purge` runs `app.account_data_purge` (0093), the one rule for both channels: only PRD 7.3's list stays. `app.account_deletions` holds the counts for the certificate, and a restore replays it (`infra/backup/apply-account-deletions.sql`). **A new table that reaches an account goes on its list** (`account-deletion.int.test.ts` fails until it does). It also queues `amazon.keepalive` (7 idle days) and raises the 330-day warning.
- **Reports and reviews (T-1802, 0088):** `amazon.watch` queues `amazon.report` (health, feedback, returns) and `amazon.review_requests` once a London day per account. `AmazonHealthRepository`, `AmazonReviewRepository`; bands and the recovery Estimate in core `amazon-health.ts`. One review request per order, ever: `claim` commits before the POST.
- **Buyer messages (T-1803, 0096, db-pii 0015):** one mailbox, `packages/providers/zoho-mail` (`readRelayMail` checks an email, `sendBuyerReply` refuses any address outside Amazon's relay). `amazon.mail-poll` every 2 minutes stores the words in the vault, then deletes the email (`apps/worker/src/amazon-mail.ts`). It marks an email before it parses it: one marked twice ended the process twice and is deleted unread (T-1807). Replies are outbound writes (`amazon.message_reply`, `amazon-replies.ts`): `handed_over_at` is set right before the mail server gets one, so none goes twice. `AmazonInboxRepository`, `apps/web/src/amazon-messages.ts`. Text goes by `messageTextExpiry`, as eBay's. With `none` as `amazon_mail_password` nothing is read or sent.
- **Platform:** daily `amazon.app-watch`: LWA secret reminders (150, 165, 173) and 20 of 25 authorisations. `getAmazonApp` in the console. Runbook and verify-live list: `docs/ops/runbooks/amazon.md`.

## M19 in short (what later modules use)

- **Tables (0112):** `ads_accounts`, `ads_profiles` (a picked one is read), campaigns, ad groups, targets, four day tables, `ads_coverage` (the days held, never with a gap), `ads_settings`, `ads_reports` (the queue) and the platform's one place `ads_report_slot`. **Names of Amazon's fields:** one file in `packages/providers/ads`.
- **Reports:** `ads.queue` each minute gives the place to one report (`AdsReportSlot`), counted before each send; `ads.report` asks, waits, stores. `ads.watch` hourly: the day's reports, the 365 days of consent, the 10-day clock. `operator ads-delete-all`. Runbook and verify-live list: `docs/ops/runbooks/amazon-ads.md`.
- **Profit:** `figure-rows.ts` counts ad spend once: from the first day held by the reports, before it and after a deletion by the payout and the invoice (ADR-116 11).

## M20 in short (what later modules use)

- **Profit (T-2001, 0107, 0108):** `ProfitRepository` reads `figure-rows.ts`, never sums of its own; Core `profit.ts` splits an order's costs over its lines.
- **Forecast (T-2002):** `ForecastRepository.list` (stock log, workspace-wide) serves the screen, the CSV, `forecast.daily` and Home. FC-3's `guardModelInputs` is for any future model. **Home:** `apps/web/src/home.ts` counts with the query of the list each tile opens (`count`, `deskCounts`, `countStock`). A new tile does the same and is not read without its tab. `ConnectionRepository` must be told its environment.

## M17 and M14 in short (what later modules use)

- **Sources (T-1701, 0100):** `finance.read` per account every 6 hours fills append-only `channel_entries` (payout sign) and `channel_payouts`. `fee_types` holds the VAT mapping: an undecided type claims no VAT. eBay's calls are signed; only the worker can read that key.
- **Figures (T-1702, 0102):** `packages/db/src/figure-rows.ts` gives the rows for the settlement, the P&L, the drill-down and Xero. Every write to a finance record takes the company's finance lock shared; filing takes it alone. A new finance table must do the same (`OBF01`, 409 `period_filed`).
- **M14 (0103, 0104):** the database decides who reads a reminder or a private note, for each request. The worker cannot read notes. `notifications.user_id` makes a notice for one member.

## T-2201 in short (what later modules use)

- **Session:** `GET /auth/session` gives `tabs`, `companies` and `channel_accounts`, read in the member's own scope; all empty outside a workspace.
- **Company policies** name `ob_tenant_rw`, so they bind web and worker alike (0078). A new company-scoped table must do the same: `schema-rules.int.test.ts` checks it. Handlers still run with the whole workspace's companies (`runWorkspace`).
- **Backups (P-013):** `backup.sh` nightly, `main-6h.sh` every 6 hours (tag `db-main-6h`), `journal.sh` every 15 minutes; `retention.sh` daily. The drill takes the newest of the two db-main tags. **Files:** the daily `files.unlisted` job deletes stored files older than a day that have no row (`FileStore.purgeUnlisted`). Per-workspace daily jobs are listed once, in `WORKSPACE_JOBS` (`apps/worker/src/housekeeping.ts`).

## M16 in short (what later modules use)

- **Money:** `expenseAmounts` and `calculatedVat` (`packages/core/src/expense-vat.ts`); gross = net + VAT exactly, the rate in basis points. `paid_date`, `invoice_date` and `status` are what M17's P&L and VAT periods read, with `payroll_records.total_cost_pence` per company and month (PAY-2).
- **Repositories (db):** `FinanceRepository`, `RecurringRepository`, `PayrollRepository`, `ExpenseImporter`; shared rules in `finance-shared.ts` (`FinanceRefused` codes, `insertExpense`). Tables 0076 and 0077. System categories `payroll` and `intercompany` are found by `system_kind`. **Data keys:** `WorkspaceDataKeys` seals anything under the workspace key in db-main (credentials, supplier bank details). Uploads are base64 in JSON with `bodyLimitBytes` on the route, then `acceptUpload`.
- **Jobs:** `finance.daily-sweep` (06:15 London) queues `finance.daily` (entries, then reminders) and `finance.retention` per workspace. `pastRetention` (core) is the 6-year rule on entry. Notices: `finance.bill_due` (emailed by default, `emailed` mark) and `finance.recurring_created`.

## M15 in short (what later modules use)

- **eBay calls:** adapter `packages/providers/ebay/src/adapter.ts`; Trading through `trading()` and `xml.ts` (no XML dependency). Budget APIs: `sell.inventory`, `sell.fulfillment`, `trading`, `developer.analytics`, `identity.user_token`, `identity.app_token`.
- **Revision guard (EBAY-9):** `EbayRevisionGuard` (db), run by the kit runner for `revisionGuard` operations after the governor admits; 0068 columns on listings. eBay stock writes wait 60 s (`EBAY_DEBOUNCE_MS`). **Stock writes:** `ebay.stock_push` (Inventory API, max 25) or `ebay.trading_stock_push` (legacy listing, `inventory_api = false`, 1 to 4).
- **Hourly `ebay.hourly`:** user and app rate limits (0069, caps only lowered by reservations), revocation within the hour, real ship dates for stand-ins. **Daily `connections.token_watch`:** `channel.auth_expiring` 30 days ahead. **Kit:** `beforeRetry` (read before a retry), `runToken` (refresh race).
- **Messages (T-1502):** `EbayInboxRepository` (0090), `apps/worker/src/ebay-messages.ts`, `apps/web/src/ebay-service.ts`. Text and usernames only in the vault (`ebay_message`, subject = conversation id), gone 30 days after the last message and never later than 90 days after it was written (`messageTextExpiry` in core, `ebay.messages_keep`); the thread then says older ones are on eBay. A deletion that matches one message of a conversation takes all of them. A reply that may have reached eBay is looked up in the thread and never sent twice. **Feedback and health (0091):** `EbayFeedbackRepository`, `EbayStandardsRepository`, `apps/worker/src/ebay-service.ts`: feedback every 2 hours, standards once a London day (2 of eBay's 100 calls a day each); notices `cs.ebay_message`, `cs.negative_feedback` (record `ebay_feedback`), `health.*`.
- **Termination and voids (T-1503):** `app.ebay_terminations` (0074), `ebay.terminate` per workspace archives each eBay account, `ebay.account_purge` deletes its data an hour later (0093), `ebay.termination-watch` hourly. `labels.create` reads `OutboundWriteRepository.gate` before the buyer read and each parcel. `orders.channel_cancelled_at` (0075): a void moves such an order on to Cancelled. Website signing is `websiteSignedPrefix` both ways.

## M12 in short (what later modules use)

- **Labels:** `ShippingRepository` (`packages/db/src/shipping.ts`). A request locks orders by id and writes shipment and parcels before any carrier call; the worker's `labels.create` buys each parcel once (EVRI-3). Label files are in pii-vault only (`LabelStore`), merged on download.
- **Dispatch:** `settle` dispatches on label when `auto_dispatch_on_label` (stock once per line, `dispatched_at`, the expiry job), then queues one push per member, held `tracking_hold_minutes`. Ports: `shippingDispatchPorts` (`packages/queue`), passed by worker and web. **Tracking:** `ebay.shipping_fulfilment` and `website.shipment`, both on `TRACKING_RETRY` (kit). Amazon's is M18's `amazon.shipment_confirmation`. `shipping.watch` every 10 minutes: 4-hour alert, 30-day warning. **Void:** before any push was tried it undoes the dispatch (`StockEngine.reverseDispatch`, the FA-10 void move); after, 409 `tracking_sent`. **Partial (SHP-8):** eBay only, `shipment_orders.line_ids`. Rules: `matchShippingRule` (core) on the masked outward code.

## M11 in short (what later modules use)

- **Website routes:** setup and Disconnect are session routes (Connections tab, admins); the website's own calls are signed routes under `/api/v1/website/{connectionId}` (`apps/web/src/website.ts`), behind the `website_connector` module (404 when off). `once()` handles their Idempotency-Key. Orders are read nightly from 02:00 London; products come by push. Disconnect archives, ends listings (C7.3) and deletes credentials; history stays.
- **Outbound:** `website.stock_push` (1 minute to 24 hours, 13 attempts) and `website.shipment` (TRK-2's schedule), then one `website.delivery_failed` alert. `AccountCredentials.read(ctx, id, 'website')` gives one secret; `ProviderHttp.site(baseUrl)` allows HTTPS to a dotted public name only. **Kit:** `callSession` is the one place for token, governor, usage and health code of a run of reads.

## M10 in short (what later modules use)

- **Ingest:** `OrderIngest.apply(ctx, account, orders)` (`packages/db/src/orders.ts`) runs in the sync transaction, after the vault-first `prepare` (`apps/worker/src/orders.ts`, `orderIngestStream`). Streams: `ebay.orders` every 5 minutes, `website.orders` nightly (`orders.sync-sweep`).
- **PII:** one vault record per paid order with an address, subject `<channel_account_id>:<external_order_id>`; expiry dispatch or delivery + 25 days, never past placement + 90 (`piiExpiryDate`, `effectiveDispatch()`); a corrected address replaces the record in place (`/v1/replace`); a stand-in dispatch date is `dispatch_estimated` until the real one; cancellation calls `requestDeletion`; the nightly `orders.orphan-sweep` expires orphans; eBay deletion entries are in `vault.ebay_deleted_buyers`. **Status:** the FA-10 table is in `packages/core/src/order-status.ts`. M12's label and dispatch moves (label_created, the void back to awaiting_dispatch) go through `nextOrderStatus`.
- **VAT:** `computeOrderVat` / `computeRefundVat` (`packages/core/src/vat.ts`); append-only `app.vat_ledger` rows (sale, refund, adjustment) with `group_key`, `tax_point_date` and `period_date` (`app.vat_open_day`: a filed period moves it to the next open day). **Snapshots:** `order_lines` vat_type, vat_rate_bp, cogs_pence and master_sku_id are write-once (trigger). A provisional line counts at `provisional_rate_bp`.
- **Amounts (ADR-081 1 to 3):** until payment, a newer update replaces amounts and line prices, and a changed line is closed (`removed_at`) and a new one added; after payment nothing changes (0056 triggers) and `orders.amounts_differ` marks a late change, a channel total that differs or a refund above the order. Every read leaves closed lines out.
- **Sync:** `runIncrementalSync` stores 25 orders a transaction. Lock order everywhere: orders by id, then stock rows by component id (`StockEngine.lockFor`), then the rest; listings `FOR NO KEY UPDATE`. **Stock:** reserve, release and dispatch run with the order line id. `stock_moves` is false for orders placed before the account was connected; `stock_push_held_since` holds a new account's writes until a clean reconciliation.
- **Reads and groups:** `OrderReads` (`packages/db/src/order-reads.ts`): list, detail, returns, export and groups. `orders.group_recompute` makes one batched `vault.match` call, then `applyGroups`, at most once a minute per account; the list pages through `orders_placed`, searched by prefix (0059, 0060); Ship together locks and re-checks `order_groups`.

## M07 to M09 in short

- **Stock engine:** `StockEngine` (`packages/db/src/stock.ts`) joins the caller's transaction. Pushes go only through `OutboundQueue`, eBay and website only. Reconciliation runs after each complete listing scan (INV-7). A person puts a refund's goods back (`RefundStock`, T-0902): once, to the SKU they left from; a later void gives back only what is still out.
- **Catalogue:** `CatalogueRepository` (`packages/db/src/catalogue.ts`), with `cogsOn`, `vatTypeOn` and `vatRateOn` per London day. CAT-6 listeners `stock` and `orders` run in `catalogue.listing_mapped`. **Money:** `packages/core/src/money.ts`; the provider kit's `penceFromAmount` reads channel amounts by text. **Provider calls:** only through `ProviderHttp` in the worker (the OAuth exchange in web excepted), with mock-only hosts by `PROVIDER_MODE`.
- **Parsers:** `defineParser(provider, name, version, schema)`. A failure raises `platform.report_failure` once per version. **Sync:** `runIncrementalSync` (5-minute overlap, page-cap resume). The optional `prepare` hook runs with no transaction open. **Outbound writes:** go through `OutboundQueue.enqueue` in the caller's transaction. The kill switch and maintenance are read before each send. **Governors:** Amazon buckets and the eBay budget are separate packages (RL-3). Carriers and the website have a cap of 4.

## Follow-ups noted (for S1 to place)

- **From M07 to M10:** credentials environment index (M22); a visible flag for a channel total that does not add up.
- **M15 leftover:** the eBay endpoint's token and keyset into app secrets. **M21:** platform-audit read route. **M22:** the Amazon verify-live list in `docs/ops/runbooks/amazon.md`. **M22 (backups):** apply `infra/backup/b2.md`; nightly `backup.sh` and `retention.sh`; the 6-hourly `main-6h.sh` and 15-minute journal timers; pin restic by digest on `ob_backup`; backup-age alert. Check eBay's live carrier code for Evri.

## Rules in force

- **Speed (ADR-056):** never wait for CI (auto-merge); one review per PR; browser only when it proves something. **Process (ADR-053, ADR-054, ADR-077, ADR-080):** sessions merge their own green PRs; CI is the only full gate; S3 takes a halfway pause per module.
- **Hashir's "go":** needed only for critical tasks, and comes with the module paste. GitHub CLI on Hashir592. Docker Desktop must be running for integration tests.
