# STATE

This file is overwritten at each update, never appended. Keep it under 100 lines. Last updated: 18 Dec 2026 by S2 (T-0323).

## Now

- **Phase:** B, local Docker only. Plan of 12 Nov 2026 (ADR-054), fast lane from M07 (ADR-077), halfway pause (ADR-080). Module order is in `docs/plan/MODULES.md`. Closed: M01 to M05, M07 to M12, M15 (M06 waits on the client's legal details).
- **M16 Finance I** is accepted (ADR-103): #224 and #225. S4 reviews it now, together with T-2201 and T-0323, because it is in the first deploy.
- **Before the first release tag (ADR-103):** T-2201 (S3, high) is merged (#228, #229). T-0323 (S2, high) is merged (#230, list layout #232): the shell reads that session data. The tag is cut once S4 has passed all three.
- **Review (S4, 19 Dec):** M16, T-2201 and T-0323 APPROVED for the first release tag (ADR-103); one Minor for S2, F-T0323-01. `docs/reviews/M16-T2201-T0323-findings.md`.
- **Next for S3: M18 Amazon core, T-1801 (critical, ADR-104)**, Hashir's go given on 15 Dec. Contract PR first, then T-0324 for S2. M17 waits on FA-17, M13 on DPD's official spec.
- **Fault runs (ADR-085):** S3 proves tests by red-first commits and plants a fault by hand only for a guard, on that test alone; task-wide runs are S4's. Provider specs are in `docs/private/specs/` (git-ignored).
- **S2:** T-0324 next; still left are ADR-096's gaps and the eBay screens. `BUILT` in `apps/ui/src/app/nav.ts` is the one list of built screens (mock-ups show in dev only): a module that lands adds its screen there. Real-stack test: `tests/e2e/shell.spec.ts`, with a demo child in the dev seed.

## T-2201 in short (what later modules use)

- **Session:** `GET /auth/session` gives `tabs`, `companies` and `channel_accounts`, read in the member's own scope; all empty outside a workspace.
- **Company policies** name `ob_tenant_rw`, so they bind web and worker alike (0078). A new company-scoped table must do the same: `schema-rules.int.test.ts` checks it. Handlers still run with the whole workspace's companies (`runWorkspace`).
- **Backups (P-013):** `backup.sh` nightly, `main-6h.sh` every 6 hours (tag `db-main-6h`), `journal.sh` every 15 minutes; `retention.sh` daily. The drill takes the newest of the two db-main tags.
- **Files:** the daily `files.unlisted` job deletes stored files older than a day that have no row (`FileStore.purgeUnlisted`). Per-workspace daily jobs are listed once, in `WORKSPACE_JOBS` (`apps/worker/src/housekeeping.ts`).

## M16 in short (what later modules use)

- **Money:** `expenseAmounts` and `calculatedVat` (`packages/core/src/expense-vat.ts`); gross = net + VAT exactly, the rate in basis points. `paid_date`, `invoice_date` and `status` are what M17's P&L and VAT periods read, with `payroll_records.total_cost_pence` per company and month (PAY-2).
- **Repositories (db):** `FinanceRepository`, `RecurringRepository`, `PayrollRepository`, `ExpenseImporter`; shared rules in `finance-shared.ts` (`FinanceRefused` codes, `insertExpense`). Tables 0076 and 0077. System categories `payroll` and `intercompany` are found by `system_kind`.
- **Data keys:** `WorkspaceDataKeys` seals anything under the workspace key in db-main (credentials, supplier bank details). Uploads are base64 in JSON with `bodyLimitBytes` on the route, then `acceptUpload`.
- **Jobs:** `finance.daily-sweep` (06:15 London) queues `finance.daily` (entries, then reminders) and `finance.retention` per workspace. `pastRetention` (core) is the 6-year rule on entry. Notices: `finance.bill_due` (emailed by default, `emailed` mark) and `finance.recurring_created`.

## M15 in short (what later modules use)

- **eBay calls:** adapter `packages/providers/ebay/src/adapter.ts`; Trading through `trading()` and `xml.ts` (no XML dependency). Budget APIs: `sell.inventory`, `sell.fulfillment`, `trading`, `developer.analytics`, `identity.user_token`, `identity.app_token`.
- **Revision guard (EBAY-9):** `EbayRevisionGuard` (db), run by the kit runner for `revisionGuard` operations after the governor admits; 0068 columns on listings. eBay stock writes wait 60 s (`EBAY_DEBOUNCE_MS`).
- **Stock writes:** `ebay.stock_push` (Inventory API, max 25) or `ebay.trading_stock_push` (legacy listing, `inventory_api = false`, 1 to 4).
- **Hourly `ebay.hourly`:** user and app rate limits (0069, caps only lowered by reservations), revocation within the hour, real ship dates for stand-ins.
- **Daily `connections.token_watch`:** `channel.auth_expiring` 30 days ahead. **Kit:** `beforeRetry` (read before a retry), `runToken` (refresh race).
- **Termination and voids (T-1503):** `app.ebay_terminations` (0074), `ebay.terminate` per workspace, `ebay.termination-watch` hourly. `labels.create` reads `OutboundWriteRepository.gate` before the buyer read and each parcel. `orders.channel_cancelled_at` (0075): a void moves such an order on to Cancelled. Website signing is `websiteSignedPrefix` both ways.

## M12 in short (what later modules use)

- **Labels:** `ShippingRepository` (`packages/db/src/shipping.ts`). A request locks orders by id and writes shipment and parcels before any carrier call; the worker's `labels.create` buys each parcel once (EVRI-3). Label files are in pii-vault only (`LabelStore`), merged on download.
- **Dispatch:** `settle` dispatches on label when `auto_dispatch_on_label` (stock once per line, `dispatched_at`, the expiry job), then queues one push per member, held `tracking_hold_minutes`. Ports: `shippingDispatchPorts` (`packages/queue`), passed by worker and web.
- **Tracking:** `ebay.shipping_fulfilment` and `website.shipment`, both on `TRACKING_RETRY` (kit). Amazon's push comes with M18 (`trackingPush` in shipping.ts returns none for Amazon today). `shipping.watch` every 10 minutes: 4-hour alert, 30-day warning.
- **Void:** before any push was tried it undoes the dispatch (`StockEngine.reverseDispatch`, the FA-10 void move); after, 409 `tracking_sent`.
- **Partial (SHP-8):** eBay only, `shipment_orders.line_ids`. Rules: `matchShippingRule` (core) on the masked outward code.

## M11 in short (what later modules use)

- **Reads and Disconnect:** website orders are read nightly from 02:00 London, with no listing scan (products come by push). Disconnect archives, ends listings (C7.3), deletes credentials and audits once; history stays.
- **Website routes:** setup and Disconnect are session routes (Connections tab, admins); the website's own calls are signed routes under `/api/v1/website/{connectionId}` (`apps/web/src/website.ts`). Every one is behind the `website_connector` module (404 when off).
- **Inbound:** `once()` gives a call its Idempotency-Key handling (`app.website_idempotency`); the push runs `orderIngestStream`'s prepare with no transaction open, then `OrderIngest.apply`. Cancel and refund use `OrderIngest.asStored` and `apply`. Products upsert listings and reconcile them (FA-16 hold released on a clean first run).
- **Outbound:** `website.stock_push` (1 minute to 24 hours, 13 attempts) and `website.shipment` (TRK-2's schedule since M12), then one `website.delivery_failed` alert.
- **Credential:** `AccountCredentials.read(ctx, id, 'website')` gives `{ apiKey, signingSecret, baseUrl }` as one secret. `ProviderHttp.site(baseUrl)` allows HTTPS to a dotted public name only.
- **Kit:** `callSession` is the one place for token, governor, usage and health code of a run of reads.

## M10 in short (what later modules use)

- **Ingest:** `OrderIngest.apply(ctx, account, orders)` (`packages/db/src/orders.ts`) runs in the sync transaction, after the vault-first `prepare` (`apps/worker/src/orders.ts`, `orderIngestStream`). Streams: `ebay.orders` every 5 minutes, `website.orders` nightly (`orders.sync-sweep`).
- **PII:**
  - one vault record per order, subject `<channel_account_id>:<external_order_id>` (`orders.pii_subject`);
  - a record is written only once the order is paid and has a delivery address;
  - expiry: dispatch or delivery + 25 days, never past placement + 90 (`piiExpiryDate`, at ingest and in `orders.pii_expiry`, journalled); `effectiveDispatch()` is the one dispatch date;
  - an address the channel corrects before dispatch replaces the record in place (`/v1/replace`, worker only), and so does a newer block met by a repeat ingest; masks never overwrite;
  - a stand-in dispatch date is marked `dispatch_estimated`; the first real date replaces it once and the deletion date is worked out again;
  - cancellation calls `requestDeletion`; the nightly `orders.orphan-sweep` expires orphan records older than a day; eBay deletion entries are in `vault.ebay_deleted_buyers` (vault-wide, 180 days).
- **Status:** the FA-10 table is in `packages/core/src/order-status.ts`. M12's label and dispatch moves (label_created, the void back to awaiting_dispatch) go through `nextOrderStatus`.
- **VAT:** `computeOrderVat` / `computeRefundVat` (`packages/core/src/vat.ts`); append-only `app.vat_ledger` rows (sale, refund, adjustment) with `group_key`, `tax_point_date` and `period_date` (`vatPeriodDate()`, the hook for filed periods in the VAT quarters module).
- **Snapshots:** `order_lines` vat_type, vat_rate_bp, cogs_pence and master_sku_id are write-once (trigger). A provisional line counts at `provisional_rate_bp`.
- **Amounts (ADR-081 1 to 3):** until payment, a newer update replaces amounts and line prices, and a changed line is closed (`removed_at`) and a new one added; after payment nothing changes (0056 triggers) and `orders.amounts_differ` marks a late change, a channel total that differs or a refund above the order. Every read leaves closed lines out.
- **Sync:** `runIncrementalSync` stores 25 orders a transaction. Lock order everywhere: orders by id, then stock rows by component id (`StockEngine.lockFor`), then the rest; listings `FOR NO KEY UPDATE`.
- **Stock:** reserve, release and dispatch run with the order line id. `stock_moves` is false for orders placed before the account was connected; `stock_push_held_since` holds a new account's writes until a clean reconciliation.
- **Reads and groups:** `OrderReads` (`packages/db/src/order-reads.ts`) handles the list, detail, returns, export and groups.
  - `orders.group_recompute` makes one batched `vault.match` call, then calls `applyGroups`; it is queued once a minute per account at most, and only when an order joins or leaves the ones that can group;
  - the list pages through `orders_placed`; search is by prefix on the `search_*` columns (0059, 0060);
  - M12's Ship together locks the members of `order_groups` and re-checks them.

## M07 to M09 in short

- **Stock engine:** `StockEngine` (`packages/db/src/stock.ts`) joins the caller's transaction. Pushes go only through `OutboundQueue`, eBay and website only. Reconciliation runs after each complete listing scan (INV-7). Refunds call `returnToStock` (not yet wired: channel refunds carry no return-to-stock flag).
- **Catalogue:** `CatalogueRepository` (`packages/db/src/catalogue.ts`), with `cogsOn`, `vatTypeOn` and `vatRateOn` per London day. CAT-6 listeners `stock` and `orders` run in `catalogue.listing_mapped`.
- **Money:** `packages/core/src/money.ts`; the provider kit's `penceFromAmount` reads channel amounts by text.
- **Provider calls:** only through `ProviderHttp` in the worker (the OAuth exchange in web excepted), with mock-only hosts by `PROVIDER_MODE`.
- **Parsers:** `defineParser(provider, name, version, schema)`. A failure raises `platform.report_failure` once per version.
- **Sync:** `runIncrementalSync` (5-minute overlap, page-cap resume). The optional `prepare` hook runs with no transaction open.
- **Outbound writes:** go through `OutboundQueue.enqueue` in the caller's transaction. The kill switch and maintenance are read before each send.
- **Governors:** Amazon buckets and the eBay budget are separate packages (RL-3). Carriers and the website have a cap of 4.

## Follow-ups noted (for S1 to place)

- **From M07 to M10:** Amazon 429 metering and CS-6 (M18); credentials environment index (M22); settings route for `group_midnight_grace_hours`; return-to-stock flag on refunds; Amazon orders and returns report (M18); a visible flag for a channel total that does not add up.
- **M15 leftovers:** the eBay endpoint's token and keyset into app secrets.
- **M18:** LWA rotation reminders. **M21:** platform-audit read route.
- **M22 (backups):** apply `infra/backup/b2.md`; nightly `backup.sh` and `retention.sh`; the 6-hourly `main-6h.sh` and 15-minute journal timers; pin restic by digest on `ob_backup`; backup-age alert. Check eBay's live carrier code for Evri.

## Rules in force

- **Speed (ADR-056):** never wait for CI (auto-merge); one review per PR; browser only when it proves something.
- **Process (ADR-053, ADR-054, ADR-077, ADR-080):** sessions merge their own green PRs; CI is the only full gate; S3 takes a halfway pause per module.
- **Hashir's "go":** needed only for critical tasks, and comes with the module paste.
- **Hashir:** GitHub CLI on Hashir592. Docker Desktop must be running for integration tests.
