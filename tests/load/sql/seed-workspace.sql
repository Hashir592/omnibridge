-- One made-up workspace with a year of orders (T-2101). Runs as the database superuser, in one
-- transaction. Variables: w (number, 1 is the big one), skus, listings_per_sku, orders,
-- website_skus, expenses, notifications.
--
-- The bulk rows go in the way packages/db/src/profit.int.test.ts loads its year: without triggers
-- and foreign keys. CHECK and UNIQUE still hold, and check-seed.sql proves every foreign key
-- afterwards. What a trigger would have set (search_sku, search_ref) is set here.
--
-- No buyer anywhere: a seeded order has no pii_ref, like an order whose details were deleted.
\set ON_ERROR_STOP on
SET client_min_messages = warning;
BEGIN;

-- An id that says nothing but is the same every time, in the shape of a UUID v4: the API refuses
-- other ids.
CREATE FUNCTION pg_temp.lid(w bigint, kind text, n bigint) RETURNS uuid
  LANGUAGE sql IMMUTABLE
  AS $$ SELECT overlay(overlay(md5(w || ':' || kind || ':' || n)
                 PLACING '4' FROM 13 FOR 1) PLACING '8' FROM 17 FOR 1)::uuid $$;

SELECT ('10ad7e57-0000-4000-8000-' || lpad(to_hex(:w), 12, '0'))::uuid AS ws,
       (now() AT TIME ZONE 'Europe/London')::date - 365 AS first_day \gset
-- The triggers on new workspaces and accounts read this, like every request (invariant 2).
SELECT set_config('app.workspace_id', :'ws', true) \g /dev/null

-- ---- Workspace, companies, channel accounts (triggers on: they make the VAT rates) ------------
INSERT INTO app.workspaces (id, name, modules, created_at)
  VALUES (:'ws', 'Load test ' || :w, '{"website_connector": true}', now() - interval '400 days');

INSERT INTO app.companies (id, workspace_id, legal_name, trading_name, address_line1, address_city,
                           address_postcode, is_fulfilment_provider, is_purchasing_company,
                           vat_cycle_confirmed_at, created_at)
  SELECT pg_temp.lid(:w, 'company', c), :'ws', 'Load Company ' || c || ' Ltd', 'Load Company ' || c,
         c + 1 || ' Example Road', 'Exampleton', 'ZZ1 1ZZ', c = 0, c = 0, now(),
         now() - interval '400 days'
    FROM generate_series(0, 2) c;

-- 0 to 4 Amazon, 5 to 8 eBay, 9 Evri. They have no credentials, so nothing polls them, and their
-- stock pushes are held as for any new account (FA-16): only the run's websites push.
INSERT INTO app.channel_accounts (id, workspace_id, company_id, provider, display_name,
                                  orders_seen_at, stock_push_held_since, created_at)
  SELECT pg_temp.lid(:w, 'account', a), :'ws', pg_temp.lid(:w, 'company', a % 3),
         CASE WHEN a < 5 THEN 'amazon' WHEN a < 9 THEN 'ebay' ELSE 'evri' END,
         'Load account ' || a, CASE WHEN a < 9 THEN now() END, CASE WHEN a < 9 THEN now() END,
         now() - interval '400 days'
    FROM generate_series(0, 9) a;

SET LOCAL session_replication_role = replica;

-- ---- Catalogue (CAP-4) -------------------------------------------------------------------------
INSERT INTO app.master_skus (workspace_id, id, sku, search_sku, title, short_description, weight_g,
                             lead_time_days, safety_days, target_cover_days, created_at, updated_at)
  SELECT :'ws'::uuid, pg_temp.lid(:w, 'sku', s), 'LT-' || lpad(s::text, 6, '0'),
         'lt-' || lpad(s::text, 6, '0'), 'Made-up product ' || s, 'Product ' || s, 500,
         -- Every tenth has no settings yet (FC-2).
         CASE WHEN s % 10 = 0 THEN 0 ELSE 7 + s % 21 END, CASE WHEN s % 10 = 0 THEN 0 ELSE 7 END,
         CASE WHEN s % 10 = 0 THEN 0 ELSE 30 END, now() - interval '400 days', now()
    FROM generate_series(1, :skus) s;

INSERT INTO app.sku_vat_types (workspace_id, master_sku_id, vat_type, effective_from, created_at)
  SELECT :'ws'::uuid, pg_temp.lid(:w, 'sku', s), 'standard', :'first_day'::date - 35, now()
    FROM generate_series(1, :skus) s;

INSERT INTO app.cogs_history (workspace_id, master_sku_id, effective_from, cogs_pence, created_at)
  SELECT :'ws'::uuid, pg_temp.lid(:w, 'sku', s), :'first_day'::date - 35, 300, now()
    FROM generate_series(1, :skus) s;

-- SKU s is listed on the accounts s, s + 1, ... (mod 9), so each account has it at most once.
INSERT INTO app.listings (workspace_id, id, origin, channel_account_id, provider, external_sku,
                          external_id, title, fulfilment, inventory_api, channel_qty,
                          master_sku_id, mapping_source, mapped_at, discovered_at, last_seen_at,
                          updated_at)
  SELECT :'ws'::uuid, pg_temp.lid(:w, 'listing', s * 10 + j), p.provider, pg_temp.lid(:w, 'account', p.a),
         p.provider, 'LT-' || lpad(s::text, 6, '0'), 'LTX-' || s || '-' || j,
         'Made-up product ' || s, CASE p.provider WHEN 'amazon' THEN 'mfn' END,
         CASE p.provider WHEN 'ebay' THEN true END, 10, pg_temp.lid(:w, 'sku', s), 'auto', now(),
         now() - interval '400 days', now(), now()
    FROM generate_series(1, :skus) s
   CROSS JOIN generate_series(0, :listings_per_sku - 1) j
   CROSS JOIN LATERAL (SELECT (s + j) % 9 AS a,
                              CASE WHEN (s + j) % 9 < 5 THEN 'amazon' ELSE 'ebay' END AS provider) p;

-- ---- Orders (CAP-2 over a year) ----------------------------------------------------------------
-- Every second order has two lines. The SKUs are spread over the whole catalogue, the slowest
-- case for By SKU. The second SKU is nine further on, so it is listed on the same account.
CREATE TEMP TABLE load_order ON COMMIT DROP AS
  SELECT i, pg_temp.lid(:w, 'order', i) AS id, j, s1,
         CASE WHEN i % 2 = 1 THEN NULL WHEN s1 + 9 <= :skus THEN s1 + 9 ELSE s1 - 9 END AS s2,
         a, CASE WHEN a < 5 THEN 'amazon' ELSE 'ebay' END AS provider,
         pg_temp.lid(:w, 'account', a) AS account_id, pg_temp.lid(:w, 'company', a % 3) AS company_id,
         day_no, :'first_day'::date + day_no AS day,
         -- Between 12:00 and 20:00 UTC: the same day in London all year.
         (:'first_day'::date + day_no + time '12:00') AT TIME ZONE 'UTC'
           + i % 28800 * interval '1 second' AS sold_at,
         -- Yesterday's orders still wait for their labels.
         day_no < 364 AS sent,
         CASE WHEN i % 2 = 1 THEN 1200 ELSE 2400 END AS gross
    FROM (SELECT i, (i % 365)::int AS day_no, i % :listings_per_sku AS j,
                 (i * 7919) % :skus + 1 AS s1
            FROM generate_series(1::bigint, :orders) i) n
   CROSS JOIN LATERAL (SELECT ((s1 + j) % 9)::int AS a) x;

INSERT INTO app.orders (workspace_id, id, company_id, channel_account_id, origin, provider,
                        external_order_id, search_ref, pii_subject, pii_deleted_at, status,
                        raw_status, placed_at, paid_at, ship_by, dispatched_at, source_updated_at,
                        tax_point_date, goods_pence, gross_pence, vat_pence, ship_to_country,
                        vat_recorded_at, stock_moves, created_at, updated_at)
  SELECT :'ws'::uuid, id, company_id, account_id, provider, provider, 'LT-' || :w || '-' || i,
         'lt-' || :w || '-' || i, account_id::text || ':LT-' || :w || '-' || i,
         CASE WHEN day_no < 335 THEN sold_at + interval '25 days' END,
         CASE WHEN sent THEN 'dispatched' ELSE 'awaiting_dispatch' END,
         CASE WHEN sent THEN 'Shipped' ELSE 'Unshipped' END, sold_at, sold_at, sold_at + interval '1 day',
         CASE WHEN sent THEN sold_at + interval '4 hours' END, sold_at, day, gross, gross, gross / 6, 'GB',
         sold_at, day_no >= 275, sold_at, sold_at
    FROM load_order;

CREATE TEMP TABLE load_line ON COMMIT DROP AS
  SELECT o.i, l.n, pg_temp.lid(:w, 'line', o.i * 10 + l.n) AS id, l.s, o.id AS order_id,
         pg_temp.lid(:w, 'listing', l.s * 10 + o.j) AS listing_id, o.company_id, o.sold_at, o.sent,
         o.day_no
    FROM load_order o CROSS JOIN LATERAL (VALUES (1, o.s1), (2, o.s2)) l (n, s)
   WHERE l.s IS NOT NULL;

INSERT INTO app.order_lines (workspace_id, id, company_id, order_id, line_no, external_line_id,
                             listing_id, external_sku, search_sku, title, quantity,
                             unit_gross_pence, line_gross_pence, vat_pence, master_sku_id, vat_type,
                             vat_rate_bp, cogs_pence, provisional_rate_bp, snapshot_at,
                             stored_unmapped, created_at)
  SELECT :'ws'::uuid, id, company_id, order_id, n, n::text, listing_id, 'LT-' || lpad(s::text, 6, '0'),
         'lt-' || lpad(s::text, 6, '0'), 'Made-up product ' || s, 1, 1200, 1200, 200,
         pg_temp.lid(:w, 'sku', s), 'standard', 2000, 300, 2000, sold_at, false, sold_at
    FROM load_line;

-- One group per order: gross / 6 is 20% VAT without a rounding (VAT-3).
INSERT INTO app.vat_ledger (workspace_id, id, company_id, order_id, entry_key, kind, group_key,
                            vat_type, rate_bp, provisional, gross_pence, vat_pence, net_pence,
                            tax_point_date, period_date, created_at)
  SELECT :'ws'::uuid, pg_temp.lid(:w, 'vat', i), company_id, id, 'load:' || i, 'sale', 'standard:2000',
         'standard', 2000, false, gross, gross / 6, gross - gross / 6, day, day, sold_at
    FROM load_order;

-- ---- Fees and payouts --------------------------------------------------------------------------
INSERT INTO app.fee_types (workspace_id, id, provider, code, treatment, amount_includes_vat,
                           decided_by, decided_at, created_at)
  SELECT :'ws'::uuid, pg_temp.lid(:w, 'fee_type', n), p, 'LoadCommission', 'uk_vat', true, 'default',
         now(), now()
    FROM (VALUES (1, 'amazon'), (2, 'ebay')) v (n, p);

INSERT INTO app.channel_entries (workspace_id, id, company_id, channel_account_id, transaction_ref,
                                 line, revision, kind, code, order_ref, payout_ref, posted_at,
                                 posted_on, period_date, amount_pence, created_at)
  SELECT :'ws'::uuid, pg_temp.lid(:w, 'sale', i), company_id, account_id, 'LT-' || i, 'sale', 1, 'sale',
         'Principal', 'LT-' || :w || '-' || i, 'LP-' || day_no / 14, sold_at, day, day, gross, sold_at
    FROM load_order WHERE sent;

-- 15% with the VAT in it.
INSERT INTO app.channel_entries (workspace_id, id, company_id, channel_account_id, transaction_ref,
                                 line, revision, kind, code, order_ref, payout_ref, posted_at,
                                 posted_on, period_date, amount_pence, fee_type_id, treatment,
                                 vat_source, net_pence, vat_pence, gross_pence,
                                 reverse_charge_vat_pence, created_at)
  SELECT :'ws'::uuid, pg_temp.lid(:w, 'fee', i), company_id, account_id, 'LT-' || i, 'fee', 1, 'fee',
         'LoadCommission', 'LT-' || :w || '-' || i, 'LP-' || day_no / 14, sold_at, day, day, -fee,
         pg_temp.lid(:w, 'fee_type', CASE provider WHEN 'amazon' THEN 1 ELSE 2 END), 'uk_vat',
         'derived', fee - fee / 6, fee / 6, fee, 0, sold_at
    FROM (SELECT *, gross * 15 / 100 AS fee FROM load_order WHERE sent) f;

-- Every account is paid out every 14 days; the last one is still open.
INSERT INTO app.channel_payouts (workspace_id, id, company_id, channel_account_id, payout_ref,
                                 state, net_pence, opening_pence, period_from, period_to, paid_on,
                                 first_seen_at, updated_at, rows_read_at)
  SELECT :'ws'::uuid, pg_temp.lid(:w, 'payout', a * 100 + p), company_id, account_id, 'LP-' || p,
         CASE WHEN p < 26 THEN 'paid' ELSE 'open' END, sum(gross - gross * 15 / 100), 0,
         :'first_day'::date + p * 14, least(:'first_day'::date + p * 14 + 13,
                                            :'first_day'::date + 364),
         CASE WHEN p < 26 THEN :'first_day'::date + p * 14 + 15 END, now(), now(), now()
    FROM (SELECT *, day_no / 14 AS p FROM load_order WHERE sent) e
   GROUP BY a, p, company_id, account_id;

-- ---- Labels ------------------------------------------------------------------------------------
INSERT INTO app.shipments (workspace_id, id, company_id, carrier_account_id, provider,
                           service_code, status, idempotency_key, label_format, tracking_number,
                           cost_pence, vat_rate_bp, created_at, updated_at, labelled_at)
  SELECT :'ws'::uuid, pg_temp.lid(:w, 'shipment', i), company_id, pg_temp.lid(:w, 'account', 9), 'evri',
         'standard', 'created', 'load:' || i, 'THERMAL', 'LT' || :w || 'P' || i, 295, 2000,
         sold_at + interval '3 hours', sold_at + interval '4 hours', sold_at + interval '3 hours'
    FROM load_order WHERE sent;

INSERT INTO app.shipment_orders (workspace_id, shipment_id, order_id, company_id, position,
                                 cost_share_pence, live, dispatched_at)
  SELECT :'ws'::uuid, pg_temp.lid(:w, 'shipment', i), id, company_id, 1, 295, true,
         sold_at + interval '4 hours'
    FROM load_order WHERE sent;

INSERT INTO app.parcels (workspace_id, id, shipment_id, company_id, carrier_account_id, parcel_no,
                         client_uid, weight_g, state, barcode, created_at, updated_at)
  SELECT :'ws'::uuid, pg_temp.lid(:w, 'parcel', i), pg_temp.lid(:w, 'shipment', i), company_id,
         pg_temp.lid(:w, 'account', 9), 1, 'load-' || :w || '-' || i, 500, 'created',
         'LT' || :w || 'P' || i, sold_at + interval '3 hours', sold_at + interval '3 hours'
    FROM load_order WHERE sent;

-- ---- Stock -------------------------------------------------------------------------------------
-- What came in once, long ago. The SKUs the run's websites sell never run out.
CREATE TEMP TABLE load_stock ON COMMIT DROP AS
  SELECT s, 40 + s % 20 * 25 + CASE WHEN :w = 1 AND s <= :website_skus THEN 100000 ELSE 0 END AS units
    FROM generate_series(1::bigint, :skus) s;

INSERT INTO app.stock_movements (workspace_id, id, master_sku_id, kind, source_kind, source_id,
                                 on_hand_change, reserved_change, on_hand_after, reserved_after,
                                 created_at)
  SELECT :'ws'::uuid, pg_temp.lid(:w, 'stock_in', s), pg_temp.lid(:w, 'sku', s), 'stock_in', 'user',
         'load:' || s, units, 0, units, 0, now() - interval '399 days'
    FROM load_stock;

-- The orders of the last 90 days took stock, which is what the forecast counts (FC-1): a line
-- reserves, and its dispatch takes the unit away.
CREATE TEMP TABLE load_move ON COMMIT DROP AS
  SELECT e.*, st.units + sum(on_hand) OVER w AS on_hand_after, sum(reserved) OVER w AS reserved_after
    FROM (SELECT id, s, listing_id, company_id, 'reserve' AS kind, 0 AS step, sold_at, 0 AS on_hand,
                 1 AS reserved
            FROM load_line WHERE day_no >= 275
          UNION ALL
          SELECT id, s, listing_id, company_id, 'dispatch', 1, sold_at + interval '4 hours', -1, -1
            FROM load_line WHERE day_no >= 275 AND sent) e
    JOIN load_stock st USING (s)
  WINDOW w AS (PARTITION BY s ORDER BY sold_at, id, step ROWS UNBOUNDED PRECEDING);

INSERT INTO app.stock_movements (workspace_id, id, master_sku_id, kind, source_kind, source_id,
                                 order_line_id, on_hand_change, reserved_change, on_hand_after,
                                 reserved_after, listing_id, order_company_id, created_at)
  SELECT :'ws'::uuid, gen_random_uuid(), pg_temp.lid(:w, 'sku', s), kind, 'order_line', id::text,
         id::text, on_hand, reserved, on_hand_after, reserved_after, listing_id, company_id, sold_at
    FROM load_move;

INSERT INTO app.stock_levels (workspace_id, master_sku_id, on_hand, reserved, version,
                              last_movement_at, updated_at)
  SELECT :'ws'::uuid, pg_temp.lid(:w, 'sku', st.s), st.units + coalesce(sum(m.on_hand), 0),
         coalesce(sum(m.reserved), 0), 1 + count(m.id),
         coalesce(max(m.sold_at), now() - interval '399 days'), now()
    FROM load_stock st LEFT JOIN load_move m USING (s) GROUP BY st.s, st.units;

-- ---- Expenses and notices ----------------------------------------------------------------------
INSERT INTO app.expense_categories (workspace_id, id, name, name_key)
  SELECT :'ws'::uuid, pg_temp.lid(:w, 'category', n), 'Load category ' || n, 'load category ' || n
    FROM generate_series(1, 8) n;

INSERT INTO app.suppliers (workspace_id, id, name, name_key)
  SELECT :'ws'::uuid, pg_temp.lid(:w, 'supplier', n), 'Load supplier ' || n, 'load supplier ' || n
    FROM generate_series(1, 50) n;

-- No due date: an overdue one would send reminders.
INSERT INTO app.expenses (workspace_id, id, company_id, supplier_id, category_id, invoice_date,
                          basis, net_pence, vat_pence, gross_pence, vat_rate_bp, vat_edited,
                          invoice_number, status, paid_date, created_at, updated_at)
  SELECT :'ws'::uuid, pg_temp.lid(:w, 'expense', n), pg_temp.lid(:w, 'company', n % 3),
         pg_temp.lid(:w, 'supplier', n % 50 + 1), pg_temp.lid(:w, 'category', n % 8 + 1),
         :'first_day'::date + n % 365, 'exclusive', net, net / 5, net + net / 5, 2000, false,
         'LINV-' || n, CASE WHEN n % 4 = 0 THEN 'unpaid' ELSE 'paid' END,
         CASE WHEN n % 4 <> 0 THEN :'first_day'::date + n % 365 END, now(), now()
    FROM (SELECT n, 10000 + n % 500 * 10 AS net FROM generate_series(1, :expenses) n) e;

INSERT INTO app.notifications (workspace_id, id, type, severity, signal, tab, company_id,
                               channel_account_id, record_kind, record_id, created_at, updated_at,
                               resolved_at)
  SELECT :'ws'::uuid, pg_temp.lid(:w, 'notification', n), 'inventory.sync_failed', 'warning', 'derived',
         'stock-catalogue', pg_temp.lid(:w, 'company', n % 9 % 3), pg_temp.lid(:w, 'account', n % 9),
         'listing', pg_temp.lid(:w, 'notice', n)::text, now() - n * interval '10 minutes',
         now() - n * interval '10 minutes',
         CASE WHEN n % 4 <> 0 THEN now() - n * interval '5 minutes' END
    FROM generate_series(1, :notifications) n;

COMMIT;
