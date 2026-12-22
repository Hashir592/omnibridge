-- 0087 day 10 of a revoked or disconnected Amazon account (T-1804; AMZ-13, DEL-3, PRD 7.3). Runs
-- as ob_owner. Expand only.
--
-- * app.account_deletions: what was deleted from db-main for an account, and what stays, as counts
--   per store for the deletion certificate. IDs and counts only, never a value.
-- * app.amazon_account_purge: the one place that says what goes and what stays. The amazon.watch
--   job calls it on day 10, and a restore calls it again (infra/backup/apply-account-deletions.sql).
--
-- What stays: the order records and order lines, whole (they hold no PII by design), with the
-- listings those lines point to as IDs only. The workspace's own stock log stays too, without the
-- listing of a movement whose listing goes.

SET LOCAL lock_timeout = '1s';
SET LOCAL statement_timeout = '30s';

CREATE TABLE app.account_deletions (
  workspace_id uuid NOT NULL REFERENCES app.workspaces (id),
  channel_account_id uuid NOT NULL,
  company_id uuid NOT NULL,
  deleted_at timestamptz NOT NULL,
  deleted jsonb NOT NULL CHECK (jsonb_typeof(deleted) = 'object'),
  kept jsonb NOT NULL CHECK (jsonb_typeof(kept) = 'object'),
  PRIMARY KEY (workspace_id, channel_account_id),
  CONSTRAINT account_deletions_account_fk FOREIGN KEY (workspace_id, channel_account_id)
    REFERENCES app.channel_accounts (workspace_id, id),
  CONSTRAINT account_deletions_company_fk FOREIGN KEY (workspace_id, company_id)
    REFERENCES app.companies (workspace_id, id)
);
ALTER TABLE app.account_deletions ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.account_deletions FORCE ROW LEVEL SECURITY;
CREATE POLICY account_deletions_tenant ON app.account_deletions
  USING (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid)
  WITH CHECK (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid);
CREATE POLICY account_deletions_scope ON app.account_deletions AS RESTRICTIVE TO ob_tenant_rw
  USING (company_id = ANY (coalesce(nullif(current_setting('app.company_ids', true), '')::uuid[],
                                    '{}'::uuid[])))
  WITH CHECK (company_id = ANY (coalesce(nullif(current_setting('app.company_ids', true), '')::uuid[],
                                         '{}'::uuid[])));
-- Only the function below writes it; a record of a deletion is never changed or removed.
REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON app.account_deletions FROM ob_tenant_rw;

-- The movement log stays append-only for everyone. One more exception beside the 3-year purge:
-- inside app.amazon_account_purge, a movement gives up its listing, and nothing else of it changes.
CREATE OR REPLACE FUNCTION app.stock_movements_append_only() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF TG_OP = 'DELETE'
     AND current_user = 'ob_owner'
     AND current_setting('app.stock_purge', true) = 'on'
     AND OLD.created_at < now() - interval '3 years' THEN
    RETURN OLD;
  END IF;
  IF TG_OP = 'UPDATE'
     AND current_user = 'ob_owner'
     AND current_setting('app.account_purge', true) = 'on'
     AND NEW.listing_id IS NULL
     AND to_jsonb(NEW) - 'listing_id' = to_jsonb(OLD) - 'listing_id' THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'app.stock_movements is append-only: % is not allowed', TG_OP
    USING ERRCODE = 'OBS01';
END
$$;
REVOKE ALL ON FUNCTION app.stock_movements_append_only() FROM PUBLIC;

-- Deletes an Amazon account's data from the current workspace's db-main, records the counts and
-- returns them. Refused for an account that is not marked deleted. Safe to run again: it then finds
-- nothing, and the first record of the deletion stands.
CREATE FUNCTION app.amazon_account_purge(p_account uuid, p_at timestamptz) RETURNS jsonb
  LANGUAGE plpgsql SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  workspace uuid := nullif(current_setting('app.workspace_id', true), '')::uuid;
  company uuid;
  n bigint;
  gone jsonb := '{}'::jsonb;
  stays jsonb := '{}'::jsonb;
BEGIN
  SELECT a.company_id INTO company FROM app.amazon_accounts a
   WHERE a.workspace_id = workspace AND a.channel_account_id = p_account
     AND a.deleted_at IS NOT NULL
     FOR UPDATE;
  IF company IS NULL THEN
    RAISE EXCEPTION 'amazon_account_purge needs an account marked deleted in this workspace'
      USING ERRCODE = 'OBS01';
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
  DELETE FROM app.amazon_rate_buckets b
   WHERE b.workspace_id = workspace AND b.channel_account_id = p_account;
  GET DIAGNOSTICS n = ROW_COUNT;
  gone := gone || jsonb_build_object('amazon_rate_buckets', n);
  DELETE FROM app.api_usage_daily u
   WHERE u.workspace_id = workspace AND u.channel_account_id = p_account;
  GET DIAGNOSTICS n = ROW_COUNT;
  gone := gone || jsonb_build_object('api_usage_daily', n);
  -- Their read marks and emails go with them (ON DELETE CASCADE).
  DELETE FROM app.notifications t
   WHERE t.workspace_id = workspace AND t.channel_account_id = p_account;
  GET DIAGNOSTICS n = ROW_COUNT;
  gone := gone || jsonb_build_object('notifications', n);
  DELETE FROM app.oauth_states o
   WHERE o.workspace_id = workspace AND o.channel_account_id = p_account;
  GET DIAGNOSTICS n = ROW_COUNT;
  gone := gone || jsonb_build_object('oauth_states', n);
  -- The present token and the one kept inactive after re-authorising (AMZ-8).
  DELETE FROM app.credentials c
   WHERE c.workspace_id = workspace AND c.channel_account_id = p_account;
  GET DIAGNOSTICS n = ROW_COUNT;
  gone := gone || jsonb_build_object('credentials', n);

  SELECT count(*) INTO n FROM app.orders o
   WHERE o.workspace_id = workspace AND o.channel_account_id = p_account;
  stays := stays || jsonb_build_object('orders', n);
  SELECT count(*) INTO n FROM app.order_lines l
    JOIN app.orders o ON o.workspace_id = l.workspace_id AND o.id = l.order_id
   WHERE l.workspace_id = workspace AND o.channel_account_id = p_account;
  stays := stays || jsonb_build_object('order_lines', n);

  INSERT INTO app.account_deletions
    (workspace_id, channel_account_id, company_id, deleted_at, deleted, kept)
  VALUES (workspace, p_account, company, p_at, gone, stays)
  ON CONFLICT (workspace_id, channel_account_id) DO NOTHING;
  RETURN gone;
END
$$;
REVOKE ALL ON FUNCTION app.amazon_account_purge(uuid, timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.amazon_account_purge(uuid, timestamptz) TO ob_worker;
