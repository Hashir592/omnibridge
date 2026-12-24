-- 0107 Sales & Profit (T-2001: PRF-3, ADR-115 8). Runs as ob_owner. Expand only: two new tables, two
-- indexes on tables that hold no rows in production yet, one function replaced under its signature.
--
-- * A cluster is a saved group of channel accounts. An account is in one cluster at most (the
--   primary key), so the clusters of a breakdown add up to its total.
-- * A member's account rows follow the company scope; the cluster itself is of the workspace. The
--   repository lists only those with an account the user can see.
-- * The indexes: the P&L and Sales & Profit read a range of days, not a VAT period.

SET LOCAL lock_timeout = '1s';
SET LOCAL statement_timeout = '30s';

CREATE TABLE app.profit_clusters (
  workspace_id uuid NOT NULL REFERENCES app.workspaces (id),
  id uuid NOT NULL,
  name text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 80 AND name = btrim(name)),
  name_key text NOT NULL GENERATED ALWAYS AS (lower(name)) STORED,
  version bigint NOT NULL DEFAULT 1 CHECK (version >= 1),
  created_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL,
  PRIMARY KEY (workspace_id, id),
  CONSTRAINT profit_clusters_name UNIQUE (workspace_id, name_key)
);
ALTER TABLE app.profit_clusters ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.profit_clusters FORCE ROW LEVEL SECURITY;
CREATE POLICY profit_clusters_tenant ON app.profit_clusters
  USING (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid)
  WITH CHECK (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid);

CREATE TABLE app.profit_cluster_accounts (
  workspace_id uuid NOT NULL REFERENCES app.workspaces (id),
  channel_account_id uuid NOT NULL,
  company_id uuid NOT NULL,
  cluster_id uuid NOT NULL,
  PRIMARY KEY (workspace_id, channel_account_id),
  CONSTRAINT profit_cluster_accounts_cluster_fk FOREIGN KEY (workspace_id, cluster_id)
    REFERENCES app.profit_clusters (workspace_id, id) ON DELETE CASCADE,
  CONSTRAINT profit_cluster_accounts_account_fk FOREIGN KEY (workspace_id, channel_account_id)
    REFERENCES app.channel_accounts (workspace_id, id),
  CONSTRAINT profit_cluster_accounts_company_fk FOREIGN KEY (workspace_id, company_id)
    REFERENCES app.companies (workspace_id, id)
);
CREATE INDEX profit_cluster_accounts_cluster
  ON app.profit_cluster_accounts (workspace_id, cluster_id);
ALTER TABLE app.profit_cluster_accounts ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.profit_cluster_accounts FORCE ROW LEVEL SECURITY;
CREATE POLICY profit_cluster_accounts_tenant ON app.profit_cluster_accounts
  USING (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid)
  WITH CHECK (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid);
CREATE POLICY profit_cluster_accounts_scope ON app.profit_cluster_accounts AS RESTRICTIVE
  TO ob_tenant_rw
  USING (company_id = ANY (coalesce(nullif(current_setting('app.company_ids', true), '')::uuid[],
                                    '{}'::uuid[])))
  WITH CHECK (company_id = ANY (coalesce(nullif(current_setting('app.company_ids', true), '')::uuid[],
                                         '{}'::uuid[])));

CREATE INDEX vat_ledger_tax_point ON app.vat_ledger (workspace_id, tax_point_date);
CREATE INDEX orders_tax_point ON app.orders (workspace_id, tax_point_date);

-- ---- What a deletion keeps (PRD 7.3) -----------------------------------------------------------
-- 0100's function with one change: the account leaves its cluster, and an empty cluster goes.
CREATE OR REPLACE FUNCTION app.account_data_purge(p_account uuid, p_at timestamptz) RETURNS jsonb
  LANGUAGE plpgsql SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  workspace uuid := nullif(current_setting('app.workspace_id', true), '')::uuid;
  company uuid;
  channel text;
  batches uuid[];
  n bigint;
  gone jsonb := '{}'::jsonb;
  stays jsonb := '{}'::jsonb;
BEGIN
  SELECT c.company_id, c.provider INTO company, channel FROM app.channel_accounts c
   WHERE c.workspace_id = workspace AND c.id = p_account AND c.provider IN ('amazon', 'ebay')
     FOR UPDATE;
  IF company IS NULL THEN
    RAISE EXCEPTION 'account_data_purge needs an Amazon or eBay account of this workspace'
      USING ERRCODE = 'OBS01';
  END IF;

  -- Notices about the account and about its orders, lines and listings. Their read marks and emails
  -- go with them (ON DELETE CASCADE).
  DELETE FROM app.notifications t
   WHERE t.workspace_id = workspace
     AND (t.channel_account_id = p_account OR t.record_id = p_account::text
          OR (t.record_kind IN ('order', 'order_line', 'listing', 'listing_drift')
              AND t.record_id ~ '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$'
              AND CASE t.record_kind
                  WHEN 'order' THEN EXISTS (
                    SELECT 1 FROM app.orders o
                     WHERE o.workspace_id = workspace AND o.channel_account_id = p_account
                       AND o.id = t.record_id::uuid)
                  WHEN 'order_line' THEN EXISTS (
                    SELECT 1 FROM app.order_lines l
                      JOIN app.orders o ON o.workspace_id = l.workspace_id AND o.id = l.order_id
                     WHERE l.workspace_id = workspace AND o.channel_account_id = p_account
                       AND l.id = t.record_id::uuid)
                  ELSE EXISTS (
                    SELECT 1 FROM app.listings l
                     WHERE l.workspace_id = workspace AND l.channel_account_id = p_account
                       AND l.id = t.record_id::uuid)
                  END));
  GET DIAGNOSTICS n = ROW_COUNT;
  gone := gone || jsonb_build_object('notifications', n);

  -- Same-buyer groups and the pairs kept apart. The orders and a "Ship together" shipment stay, and
  -- name the group no more (the shipment's key holds the group's ID and its orders').
  UPDATE app.orders o SET order_group_id = NULL
   WHERE o.workspace_id = workspace AND o.channel_account_id = p_account
     AND o.order_group_id IS NOT NULL;
  UPDATE app.shipments s SET group_id = NULL, idempotency_key = 'deleted:' || s.id
    FROM app.order_groups g
   WHERE s.workspace_id = workspace AND g.workspace_id = workspace
     AND g.id = s.group_id AND g.channel_account_id = p_account;
  DELETE FROM app.order_groups g
   WHERE g.workspace_id = workspace AND g.channel_account_id = p_account;
  GET DIAGNOSTICS n = ROW_COUNT;
  gone := gone || jsonb_build_object('order_groups', n);
  DELETE FROM app.order_group_exclusions x
   WHERE x.workspace_id = workspace
     AND (x.order_a IN (SELECT o.id FROM app.orders o
                   WHERE o.workspace_id = workspace AND o.channel_account_id = p_account)
          OR x.order_b IN (SELECT o.id FROM app.orders o
                   WHERE o.workspace_id = workspace AND o.channel_account_id = p_account));
  GET DIAGNOSTICS n = ROW_COUNT;
  gone := gone || jsonb_build_object('order_group_exclusions', n);

  -- Label request lists. One that also names another account's orders loses only this account's.
  SELECT coalesce(array_agg(DISTINCT i.batch_id), '{}') INTO batches
    FROM app.label_batch_items i
    JOIN app.orders o ON o.workspace_id = i.workspace_id AND o.id = i.order_id
   WHERE i.workspace_id = workspace AND o.channel_account_id = p_account;
  DELETE FROM app.label_batch_items i USING app.orders o
   WHERE i.workspace_id = workspace AND o.workspace_id = workspace
     AND o.id = i.order_id AND o.channel_account_id = p_account;
  GET DIAGNOSTICS n = ROW_COUNT;
  gone := gone || jsonb_build_object('label_batch_items', n);
  DELETE FROM app.label_batches b
   WHERE b.workspace_id = workspace AND b.id = ANY (batches)
     AND NOT EXISTS (SELECT 1 FROM app.label_batch_items i
                      WHERE i.workspace_id = workspace AND i.batch_id = b.id);
  GET DIAGNOSTICS n = ROW_COUNT;
  gone := gone || jsonb_build_object('label_batches', n);
  DELETE FROM app.bulk_confirmations b
   WHERE b.workspace_id = workspace AND p_account = ANY (b.account_ids);
  GET DIAGNOSTICS n = ROW_COUNT;
  gone := gone || jsonb_build_object('bulk_confirmations', n);

  -- Messages, feedback and standards, before the writes some of them name.
  IF channel = 'ebay' THEN
    DELETE FROM app.ebay_messages e
     WHERE e.workspace_id = workspace AND e.channel_account_id = p_account;
    GET DIAGNOSTICS n = ROW_COUNT;
    gone := gone || jsonb_build_object('ebay_messages', n);
    DELETE FROM app.ebay_conversations e
     WHERE e.workspace_id = workspace AND e.channel_account_id = p_account;
    GET DIAGNOSTICS n = ROW_COUNT;
    gone := gone || jsonb_build_object('ebay_conversations', n);
    DELETE FROM app.ebay_feedback e
     WHERE e.workspace_id = workspace AND e.channel_account_id = p_account;
    GET DIAGNOSTICS n = ROW_COUNT;
    gone := gone || jsonb_build_object('ebay_feedback', n);
    DELETE FROM app.ebay_standards_snapshots e
     WHERE e.workspace_id = workspace AND e.channel_account_id = p_account;
    GET DIAGNOSTICS n = ROW_COUNT;
    gone := gone || jsonb_build_object('ebay_standards_snapshots', n);
    DELETE FROM app.ebay_accounts e
     WHERE e.workspace_id = workspace AND e.channel_account_id = p_account;
    GET DIAGNOSTICS n = ROW_COUNT;
    gone := gone || jsonb_build_object('ebay_accounts', n);
    -- eBay's own limits for this account (no workspace: keyed by the account).
    DELETE FROM app.ebay_rate_limits r WHERE r.scope_key = p_account::text;
    GET DIAGNOSTICS n = ROW_COUNT;
    gone := gone || jsonb_build_object('ebay_rate_limits', n);
  END IF;
  IF channel = 'amazon' THEN
    -- Its buyer messages and their address (T-1803): an email to it is refused from now on.
    DELETE FROM app.amazon_message_files m
     WHERE m.workspace_id = workspace AND m.message_id IN (
             SELECT x.id FROM app.amazon_messages x
              WHERE x.workspace_id = workspace AND x.channel_account_id = p_account);
    GET DIAGNOSTICS n = ROW_COUNT;
    gone := gone || jsonb_build_object('amazon_message_files', n);
    DELETE FROM app.amazon_messages m
     WHERE m.workspace_id = workspace AND m.channel_account_id = p_account;
    GET DIAGNOSTICS n = ROW_COUNT;
    gone := gone || jsonb_build_object('amazon_messages', n);
    DELETE FROM app.amazon_conversations m
     WHERE m.workspace_id = workspace AND m.channel_account_id = p_account;
    GET DIAGNOSTICS n = ROW_COUNT;
    gone := gone || jsonb_build_object('amazon_conversations', n);
    DELETE FROM app.amazon_message_accounts m
     WHERE m.workspace_id = workspace AND m.channel_account_id = p_account;
    GET DIAGNOSTICS n = ROW_COUNT;
    gone := gone || jsonb_build_object('amazon_message_accounts', n);
  END IF;

  -- Stock and tracking writes with their payloads, results and feed records.
  UPDATE app.shipment_orders so SET tracking_write_id = NULL
    FROM app.outbound_writes w
   WHERE so.workspace_id = workspace AND w.workspace_id = workspace
     AND w.id = so.tracking_write_id AND w.channel_account_id = p_account;
  DELETE FROM app.movement_pushes p USING app.outbound_writes w
   WHERE p.workspace_id = workspace AND w.workspace_id = workspace
     AND w.id = p.outbound_write_id AND w.channel_account_id = p_account;
  DELETE FROM app.listing_writes lw USING app.outbound_writes w
   WHERE lw.workspace_id = workspace AND w.workspace_id = workspace
     AND w.id = lw.outbound_write_id AND w.channel_account_id = p_account;
  DELETE FROM app.outbound_writes w
   WHERE w.workspace_id = workspace AND w.channel_account_id = p_account;
  GET DIAGNOSTICS n = ROW_COUNT;
  gone := gone || jsonb_build_object('outbound_writes', n);

  DELETE FROM app.stock_reconciliations r
   WHERE r.workspace_id = workspace AND r.channel_account_id = p_account;
  GET DIAGNOSTICS n = ROW_COUNT;
  gone := gone || jsonb_build_object('stock_reconciliations', n);

  -- Listings: one that no order line points to goes; the others stay as their IDs.
  PERFORM set_config('app.account_purge', 'on', true);
  UPDATE app.stock_movements m SET listing_id = NULL
    FROM app.listings l
   WHERE m.workspace_id = workspace AND l.workspace_id = workspace
     AND l.id = m.listing_id AND l.channel_account_id = p_account
     AND NOT EXISTS (SELECT 1 FROM app.order_lines o
                      WHERE o.workspace_id = workspace AND o.listing_id = l.id);
  PERFORM set_config('app.account_purge', '', true);
  DELETE FROM app.listings l
   WHERE l.workspace_id = workspace AND l.channel_account_id = p_account
     AND NOT EXISTS (SELECT 1 FROM app.order_lines o
                      WHERE o.workspace_id = workspace AND o.listing_id = l.id);
  GET DIAGNOSTICS n = ROW_COUNT;
  gone := gone || jsonb_build_object('listings', n);
  UPDATE app.listings l
     SET title = NULL, fulfilment = NULL, inventory_api = NULL, channel_qty = NULL,
         master_sku_id = NULL, mapping_source = NULL, mapped_at = NULL, mapped_by = NULL,
         discovered_at = p_at, last_seen_at = p_at, ended_at = p_at, updated_at = p_at,
         stock_mode = 'auto', manual_qty = NULL, manual_sold = 0, manual_set_at = NULL,
         manual_set_by = NULL, buffer_override = NULL, last_queued_qty = NULL,
         last_sent_qty = NULL, pending_write_id = NULL, push_seq = 0, sync_failed_at = NULL,
         drift_count = 0, last_order_at = NULL, revision_day = NULL, revisions_today = 0,
         revision_hold_until = NULL, ebay_variation = NULL
   WHERE l.workspace_id = workspace AND l.channel_account_id = p_account;
  GET DIAGNOSTICS n = ROW_COUNT;
  stays := stays || jsonb_build_object('listing_ids', n);

  DELETE FROM app.channel_stock_settings s
   WHERE s.workspace_id = workspace AND s.channel_account_id = p_account;
  GET DIAGNOSTICS n = ROW_COUNT;
  gone := gone || jsonb_build_object('channel_stock_settings', n);
  DELETE FROM app.profit_cluster_accounts c
   WHERE c.workspace_id = workspace AND c.channel_account_id = p_account;
  GET DIAGNOSTICS n = ROW_COUNT;
  gone := gone || jsonb_build_object('profit_cluster_accounts', n);
  -- A cluster without an account is on no list, and would keep its name for good.
  DELETE FROM app.profit_clusters c
   WHERE c.workspace_id = workspace AND NOT EXISTS (
           SELECT 1 FROM app.profit_cluster_accounts a
            WHERE a.workspace_id = workspace AND a.cluster_id = c.id);
  DELETE FROM app.sync_cursors c
   WHERE c.workspace_id = workspace AND c.channel_account_id = p_account;
  GET DIAGNOSTICS n = ROW_COUNT;
  gone := gone || jsonb_build_object('sync_cursors', n);
  DELETE FROM app.api_usage_daily u
   WHERE u.workspace_id = workspace AND u.channel_account_id = p_account;
  GET DIAGNOSTICS n = ROW_COUNT;
  gone := gone || jsonb_build_object('api_usage_daily', n);
  DELETE FROM app.oauth_states o
   WHERE o.workspace_id = workspace AND o.channel_account_id = p_account;
  GET DIAGNOSTICS n = ROW_COUNT;
  gone := gone || jsonb_build_object('oauth_states', n);
  -- The present token and the one kept inactive after re-authorising (AMZ-8).
  DELETE FROM app.credentials c
   WHERE c.workspace_id = workspace AND c.channel_account_id = p_account;
  GET DIAGNOSTICS n = ROW_COUNT;
  gone := gone || jsonb_build_object('credentials', n);

  DELETE FROM app.channel_finance_reads r
   WHERE r.workspace_id = workspace AND r.channel_account_id = p_account;
  GET DIAGNOSTICS n = ROW_COUNT;
  gone := gone || jsonb_build_object('channel_finance_reads', n);

  IF channel = 'amazon' THEN
    DELETE FROM app.amazon_rate_buckets b
     WHERE b.workspace_id = workspace AND b.channel_account_id = p_account;
    GET DIAGNOSTICS n = ROW_COUNT;
    gone := gone || jsonb_build_object('amazon_rate_buckets', n);
    -- What its daily reports said, and its review requests (T-1802).
    DELETE FROM app.amazon_health_snapshots h
     WHERE h.workspace_id = workspace AND h.channel_account_id = p_account;
    GET DIAGNOSTICS n = ROW_COUNT;
    gone := gone || jsonb_build_object('amazon_health_snapshots', n);
    DELETE FROM app.amazon_feedback f
     WHERE f.workspace_id = workspace AND f.channel_account_id = p_account;
    GET DIAGNOSTICS n = ROW_COUNT;
    gone := gone || jsonb_build_object('amazon_feedback', n);
    DELETE FROM app.amazon_reports r
     WHERE r.workspace_id = workspace AND r.channel_account_id = p_account;
    GET DIAGNOSTICS n = ROW_COUNT;
    gone := gone || jsonb_build_object('amazon_reports', n);
    DELETE FROM app.amazon_returns t
     WHERE t.workspace_id = workspace AND t.channel_account_id = p_account;
    GET DIAGNOSTICS n = ROW_COUNT;
    gone := gone || jsonb_build_object('amazon_returns', n);
    DELETE FROM app.amazon_solicitations s
     WHERE s.workspace_id = workspace AND s.channel_account_id = p_account;
    GET DIAGNOSTICS n = ROW_COUNT;
    gone := gone || jsonb_build_object('amazon_solicitations', n);
    DELETE FROM app.amazon_review_settings s
     WHERE s.workspace_id = workspace AND s.channel_account_id = p_account;
    GET DIAGNOSTICS n = ROW_COUNT;
    gone := gone || jsonb_build_object('amazon_review_settings', n);
  END IF;

  -- What stays, part by part (PRD 7.3; the listings were counted above).
  SELECT count(*) INTO n FROM app.orders o
   WHERE o.workspace_id = workspace AND o.channel_account_id = p_account;
  stays := stays || jsonb_build_object('orders', n);
  SELECT count(*) INTO n FROM app.order_lines t
    JOIN app.orders o ON o.workspace_id = t.workspace_id AND o.id = t.order_id
   WHERE t.workspace_id = workspace AND o.channel_account_id = p_account;
  stays := stays || jsonb_build_object('order_lines', n);
  SELECT count(*) INTO n FROM app.vat_ledger t
    JOIN app.orders o ON o.workspace_id = t.workspace_id AND o.id = t.order_id
   WHERE t.workspace_id = workspace AND o.channel_account_id = p_account;
  stays := stays || jsonb_build_object('vat_ledger', n);
  SELECT count(*) INTO n FROM app.refunds t
    JOIN app.orders o ON o.workspace_id = t.workspace_id AND o.id = t.order_id
   WHERE t.workspace_id = workspace AND o.channel_account_id = p_account;
  stays := stays || jsonb_build_object('refunds', n);
  SELECT count(*) INTO n FROM app.refund_lines l
    JOIN app.refunds r ON r.workspace_id = l.workspace_id AND r.id = l.refund_id
    JOIN app.orders o ON o.workspace_id = r.workspace_id AND o.id = r.order_id
   WHERE l.workspace_id = workspace AND o.channel_account_id = p_account;
  stays := stays || jsonb_build_object('refund_lines', n);
  SELECT count(*) INTO n FROM app.order_status_events t
    JOIN app.orders o ON o.workspace_id = t.workspace_id AND o.id = t.order_id
   WHERE t.workspace_id = workspace AND o.channel_account_id = p_account;
  stays := stays || jsonb_build_object('order_status_events', n);
  SELECT count(DISTINCT t.shipment_id) INTO n FROM app.shipment_orders t
    JOIN app.orders o ON o.workspace_id = t.workspace_id AND o.id = t.order_id
   WHERE t.workspace_id = workspace AND o.channel_account_id = p_account;
  stays := stays || jsonb_build_object('shipments', n);
  SELECT count(*) INTO n FROM app.shipment_orders t
    JOIN app.orders o ON o.workspace_id = t.workspace_id AND o.id = t.order_id
   WHERE t.workspace_id = workspace AND o.channel_account_id = p_account;
  stays := stays || jsonb_build_object('shipment_orders', n);
  SELECT count(*) INTO n FROM app.parcels p
   WHERE p.workspace_id = workspace
     AND p.shipment_id IN (SELECT t.shipment_id FROM app.shipment_orders t
                             JOIN app.orders o ON o.workspace_id = t.workspace_id AND o.id = t.order_id
                            WHERE t.workspace_id = workspace AND o.channel_account_id = p_account);
  stays := stays || jsonb_build_object('parcels', n);

  SELECT count(*) INTO n FROM app.channel_entries e
   WHERE e.workspace_id = workspace AND e.channel_account_id = p_account;
  stays := stays || jsonb_build_object('channel_entries', n);
  SELECT count(*) INTO n FROM app.channel_payouts y
   WHERE y.workspace_id = workspace AND y.channel_account_id = p_account;
  stays := stays || jsonb_build_object('channel_payouts', n);
  SELECT count(*) INTO n FROM app.channel_invoice_vat v
   WHERE v.workspace_id = workspace AND v.channel_account_id = p_account;
  stays := stays || jsonb_build_object('channel_invoice_vat', n);

  INSERT INTO app.account_deletions
    (workspace_id, channel_account_id, company_id, deleted_at, deleted, kept)
  VALUES (workspace, p_account, company, p_at, gone, stays)
  ON CONFLICT (workspace_id, channel_account_id) DO NOTHING;
  RETURN gone;
END
$$;
