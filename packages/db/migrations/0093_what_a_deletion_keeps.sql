-- 0093 what a deletion keeps (T-1805, ADR-108, ADR-109; PRD 7.3, AMZ-13, EBAY-11, DEL-3, CS-3).
-- Expand only: a nullable column, new functions, and three functions replaced under the same signature.
--
-- * account_data_purge is the one rule of what goes and what stays of an account in db-main, for an
--   Amazon account on day 10 and for every eBay account after an eBay termination. A new table that
--   reaches an account goes here or on the list of what stays (account-deletion.int.test.ts checks).
--   No app role may call it: amazon_account_purge and ebay_account_purge check first that the account
--   is to be deleted, and a restore calls it for the accounts its journal names.
-- * An eBay termination is complete only when every account's buyer records and its data in db-main
--   are both gone.
-- * ebay_feedback.text_removed_at: the comment and our reply went with the buyer (an eBay deletion
--   notice or an erasure request), so no later read brings them back.

SET LOCAL lock_timeout = '1s';
SET LOCAL statement_timeout = '30s';

ALTER TABLE app.ebay_feedback ADD COLUMN text_removed_at timestamptz;
-- 0094 validates it.
ALTER TABLE app.ebay_feedback ADD CONSTRAINT ebay_feedback_text_removed
  CHECK (text_removed_at IS NULL OR (comment IS NULL AND reply_text IS NULL)) NOT VALID;

-- Clears the comment and our reply of the feedback these buyers left, in the current workspace. A
-- reply not sent yet is dropped with its write. A rating that never had words is not marked: nothing
-- of it was removed (ADR-109). Runs as the caller; a restore runs it again.
CREATE FUNCTION app.ebay_feedback_remove_text(p_refs uuid[], p_at timestamptz) RETURNS bigint
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  workspace uuid := nullif(current_setting('app.workspace_id', true), '')::uuid;
  n bigint;
BEGIN
  UPDATE app.outbound_writes w SET state = 'cancelled', updated_at = p_at
    FROM app.ebay_feedback f
   WHERE f.workspace_id = workspace AND f.pii_ref = ANY (p_refs)
     AND w.workspace_id = workspace AND w.id = f.reply_write_id AND w.state = 'pending';
  UPDATE app.ebay_feedback f
     SET comment = NULL, reply_text = NULL, reply_by = NULL, reply_at = NULL, reply_state = NULL,
         reply_write_id = NULL, pii_ref = NULL,
         text_removed_at = CASE WHEN f.comment IS NOT NULL OR f.reply_text IS NOT NULL
                                THEN coalesce(f.text_removed_at, p_at) ELSE f.text_removed_at END
   WHERE f.workspace_id = workspace AND f.pii_ref = ANY (p_refs);
  GET DIAGNOSTICS n = ROW_COUNT;
  RETURN n;
END
$$;
REVOKE ALL ON FUNCTION app.ebay_feedback_remove_text(uuid[], timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.ebay_feedback_remove_text(uuid[], timestamptz) TO ob_tenant_rw;

-- Deletes an account's data from the current workspace's db-main, records the counts and returns
-- them. Safe to run again: it then finds nothing, and the first record of the deletion stands.
CREATE FUNCTION app.account_data_purge(p_account uuid, p_at timestamptz) RETURNS jsonb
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

  INSERT INTO app.account_deletions
    (workspace_id, channel_account_id, company_id, deleted_at, deleted, kept)
  VALUES (workspace, p_account, company, p_at, gone, stays)
  ON CONFLICT (workspace_id, channel_account_id) DO NOTHING;
  RETURN gone;
END
$$;
REVOKE ALL ON FUNCTION app.account_data_purge(uuid, timestamptz) FROM PUBLIC;

-- Day 10 (AMZ-13): refused for an account that is not marked deleted.
CREATE OR REPLACE FUNCTION app.amazon_account_purge(p_account uuid, p_at timestamptz) RETURNS jsonb
  LANGUAGE plpgsql SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  PERFORM 1 FROM app.amazon_accounts a
    WHERE a.workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid
      AND a.channel_account_id = p_account AND a.deleted_at IS NOT NULL
      FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'amazon_account_purge needs an account marked deleted in this workspace'
      USING ERRCODE = 'OBS01';
  END IF;
  RETURN app.account_data_purge(p_account, p_at);
END
$$;

-- An eBay termination (EBAY-11): refused before one is started, and for an account still in use.
CREATE FUNCTION app.ebay_account_purge(p_account uuid, p_at timestamptz) RETURNS jsonb
  LANGUAGE plpgsql SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  PERFORM 1 FROM app.channel_accounts c
    WHERE c.workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid
      AND c.id = p_account AND c.provider = 'ebay' AND c.archived_at IS NOT NULL
      AND EXISTS (SELECT 1 FROM app.ebay_terminations);
  IF NOT FOUND THEN
    RAISE EXCEPTION 'ebay_account_purge needs an archived eBay account and a started termination'
      USING ERRCODE = 'OBS01';
  END IF;
  RETURN app.account_data_purge(p_account, p_at);
END
$$;
REVOKE ALL ON FUNCTION app.ebay_account_purge(uuid, timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.ebay_account_purge(uuid, timestamptz) TO ob_worker;

-- ---- The termination's progress and certificate ------------------------------------------------

-- The console's definers read the records of the deletions too, as 0033 did for their other tables.
CREATE POLICY account_deletions_platform_console ON app.account_deletions FOR SELECT TO ob_owner
  USING (current_setting('app.platform_console', true) = 'on');

-- 0074's lines with the db-main half: when each account's data went, what went and what stays.
CREATE FUNCTION app.ebay_termination_accounts(p_started timestamptz)
  RETURNS TABLE (workspace_id uuid, channel_account_id uuid, run_id uuid,
                 finished_at timestamptz, records_deleted bigint, data_deleted_at timestamptz,
                 deleted jsonb, kept jsonb)
  LANGUAGE plpgsql SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  PERFORM set_config('app.platform_console', 'on', true);
  RETURN QUERY
    SELECT c.workspace_id, c.id, r.id, r.finished_at, r.records_deleted, d.deleted_at, d.deleted,
           d.kept
      FROM app.channel_accounts c
      LEFT JOIN LATERAL (
        SELECT x.id, x.finished_at, x.records_deleted FROM app.deletion_runs x
         WHERE x.workspace_id = c.workspace_id AND x.channel_account_id = c.id
           AND x.trigger = 'ebay_termination' AND x.finished_at >= p_started
         ORDER BY x.finished_at, x.id
         LIMIT 1) r ON true
      LEFT JOIN app.account_deletions d
        ON d.workspace_id = c.workspace_id AND d.channel_account_id = c.id
     -- One connected later, with new eBay keys, is no part of it.
     WHERE c.provider = 'ebay' AND (c.created_at <= p_started OR d.channel_account_id IS NOT NULL)
     ORDER BY c.workspace_id, c.id;
  PERFORM set_config('app.platform_console', '', true);
END
$$;

-- An account is done when both halves are; completed_at is the last half of the last account.
CREATE OR REPLACE FUNCTION app.ebay_termination_progress()
  RETURNS TABLE (id uuid, started_at timestamptz, deadline_at timestamptz,
                 completed_at timestamptz, overdue_at timestamptz, accounts_total bigint,
                 accounts_done bigint, records_deleted bigint)
  LANGUAGE sql SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $$
  SELECT t.id, t.started_at, t.deadline_at,
         CASE WHEN count(l.channel_account_id)
                   = count(*) FILTER (WHERE l.run_id IS NOT NULL AND l.data_deleted_at IS NOT NULL)
              THEN greatest(max(l.finished_at), max(l.data_deleted_at)) END,
         t.overdue_at, count(l.channel_account_id),
         count(*) FILTER (WHERE l.run_id IS NOT NULL AND l.data_deleted_at IS NOT NULL),
         coalesce(sum(l.records_deleted), 0)::bigint
    FROM app.ebay_terminations t
    LEFT JOIN LATERAL app.ebay_termination_accounts(t.started_at) l ON true
   GROUP BY t.id, t.started_at, t.deadline_at, t.overdue_at
$$;

-- Console: the certificate's accounts (DEL-3), IDs, times and counts only.
CREATE FUNCTION app.console_ebay_termination_accounts(p_user uuid)
  RETURNS TABLE (workspace_id uuid, channel_account_id uuid, run_id uuid,
                 finished_at timestamptz, records_deleted bigint, data_deleted_at timestamptz,
                 deleted jsonb, kept jsonb)
  LANGUAGE plpgsql SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  PERFORM app.console_require(p_user);
  RETURN QUERY SELECT l.* FROM app.ebay_terminations t,
                      LATERAL app.ebay_termination_accounts(t.started_at) l;
END
$$;
REVOKE ALL ON FUNCTION app.ebay_termination_accounts(timestamptz),
  app.console_ebay_termination_accounts(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.console_ebay_termination_accounts(uuid) TO ob_auth;
