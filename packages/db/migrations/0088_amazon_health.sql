-- 0088 Amazon's daily reports (health, feedback, returns) and review requests (T-1802; HLT-1, HLT-4
-- to HLT-6, CS-4, CS-5, ORD-7). Runs as ob_owner. Expand only: new tables, two nullable columns on
-- orders, and the day-10 deletion covers the new tables (AMZ-13).
--
-- * amazon_reports: per account and kind, the report Amazon is preparing now, and when the last one
--   was read or could not be.
-- * amazon_health_snapshots: one reading per account and London day; the newest is the card.
-- * amazon_health_thresholds: a workspace's own, once an admin changed them.
-- * amazon_feedback: at most one per order, as Amazon has it. The rater's email never gets here, and
--   an email address or phone number in a comment is taken out before it is stored (HLT-6).
-- * amazon_returns: one per order and Amazon return number. claim_seen_on is the first day a report
--   showed the A-to-z flag; null when it was there on the account's first report (its age is unknown).
-- * amazon_review_settings: per account, off until an admin turns it on (CS-5).
-- * amazon_solicitations: one row per order, ever. requested_at is written before the request is
--   sent and is what makes a second one impossible; order IDs only.
-- * orders.deliver_from, deliver_by: the delivery window Amazon promised the buyer (CS-5).

SET LOCAL lock_timeout = '1s';
SET LOCAL statement_timeout = '30s';

CREATE TABLE app.amazon_reports (
  workspace_id uuid NOT NULL REFERENCES app.workspaces (id),
  channel_account_id uuid NOT NULL,
  company_id uuid NOT NULL,
  kind text NOT NULL CHECK (kind IN ('health', 'feedback', 'returns')),
  report_id text CHECK (char_length(report_id) BETWEEN 1 AND 200),
  asked_at timestamptz,
  read_at timestamptz,
  failed_at timestamptz,
  PRIMARY KEY (workspace_id, channel_account_id, kind),
  CONSTRAINT amazon_reports_asked CHECK (report_id IS NULL OR asked_at IS NOT NULL),
  CONSTRAINT amazon_reports_account_fk FOREIGN KEY (workspace_id, channel_account_id)
    REFERENCES app.channel_accounts (workspace_id, id),
  CONSTRAINT amazon_reports_company_fk FOREIGN KEY (workspace_id, company_id)
    REFERENCES app.companies (workspace_id, id)
);
ALTER TABLE app.amazon_reports ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.amazon_reports FORCE ROW LEVEL SECURITY;
CREATE POLICY amazon_reports_tenant ON app.amazon_reports
  USING (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid)
  WITH CHECK (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid);
CREATE POLICY amazon_reports_scope ON app.amazon_reports AS RESTRICTIVE TO ob_tenant_rw
  USING (company_id = ANY (coalesce(nullif(current_setting('app.company_ids', true), '')::uuid[],
                                    '{}'::uuid[])))
  WITH CHECK (company_id = ANY (coalesce(nullif(current_setting('app.company_ids', true), '')::uuid[],
                                         '{}'::uuid[])));
REVOKE DELETE ON app.amazon_reports FROM ob_tenant_rw;

CREATE TABLE app.amazon_health_snapshots (
  workspace_id uuid NOT NULL REFERENCES app.workspaces (id),
  channel_account_id uuid NOT NULL,
  company_id uuid NOT NULL,
  day date NOT NULL,
  account_status text NOT NULL CHECK (account_status IN ('normal', 'at_risk', 'deactivated')),
  rating text CHECK (rating IN ('good', 'at_risk', 'critical')),
  -- Per metric: its value, and the first and last day Amazon counted.
  metrics jsonb NOT NULL CHECK (jsonb_typeof(metrics) = 'object'),
  parser_version bigint NOT NULL,
  captured_at timestamptz NOT NULL,
  PRIMARY KEY (workspace_id, channel_account_id, day),
  CONSTRAINT amazon_health_snapshots_account_fk FOREIGN KEY (workspace_id, channel_account_id)
    REFERENCES app.channel_accounts (workspace_id, id),
  CONSTRAINT amazon_health_snapshots_company_fk FOREIGN KEY (workspace_id, company_id)
    REFERENCES app.companies (workspace_id, id)
);
ALTER TABLE app.amazon_health_snapshots ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.amazon_health_snapshots FORCE ROW LEVEL SECURITY;
CREATE POLICY amazon_health_snapshots_tenant ON app.amazon_health_snapshots
  USING (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid)
  WITH CHECK (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid);
CREATE POLICY amazon_health_snapshots_scope ON app.amazon_health_snapshots AS RESTRICTIVE TO ob_tenant_rw
  USING (company_id = ANY (coalesce(nullif(current_setting('app.company_ids', true), '')::uuid[],
                                    '{}'::uuid[])))
  WITH CHECK (company_id = ANY (coalesce(nullif(current_setting('app.company_ids', true), '')::uuid[],
                                         '{}'::uuid[])));
REVOKE DELETE ON app.amazon_health_snapshots FROM ob_tenant_rw;

CREATE TABLE app.amazon_health_thresholds (
  workspace_id uuid NOT NULL REFERENCES app.workspaces (id),
  thresholds jsonb NOT NULL CHECK (jsonb_typeof(thresholds) = 'object'),
  updated_at timestamptz NOT NULL,
  PRIMARY KEY (workspace_id)
);
ALTER TABLE app.amazon_health_thresholds ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.amazon_health_thresholds FORCE ROW LEVEL SECURITY;
CREATE POLICY amazon_health_thresholds_tenant ON app.amazon_health_thresholds
  USING (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid)
  WITH CHECK (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid);
REVOKE DELETE ON app.amazon_health_thresholds FROM ob_tenant_rw;

CREATE TABLE app.amazon_feedback (
  workspace_id uuid NOT NULL REFERENCES app.workspaces (id),
  id uuid NOT NULL,
  channel_account_id uuid NOT NULL,
  company_id uuid NOT NULL,
  order_ref text NOT NULL CHECK (char_length(order_ref) BETWEEN 1 AND 50),
  stars bigint NOT NULL CHECK (stars BETWEEN 1 AND 5),
  left_on date NOT NULL,
  comment text CHECK (char_length(comment) BETWEEN 1 AND 2000),
  first_seen_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL,
  PRIMARY KEY (workspace_id, id),
  CONSTRAINT amazon_feedback_order UNIQUE (workspace_id, channel_account_id, order_ref),
  CONSTRAINT amazon_feedback_account_fk FOREIGN KEY (workspace_id, channel_account_id)
    REFERENCES app.channel_accounts (workspace_id, id),
  CONSTRAINT amazon_feedback_company_fk FOREIGN KEY (workspace_id, company_id)
    REFERENCES app.companies (workspace_id, id)
);
ALTER TABLE app.amazon_feedback ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.amazon_feedback FORCE ROW LEVEL SECURITY;
CREATE POLICY amazon_feedback_tenant ON app.amazon_feedback
  USING (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid)
  WITH CHECK (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid);
CREATE POLICY amazon_feedback_scope ON app.amazon_feedback AS RESTRICTIVE TO ob_tenant_rw
  USING (company_id = ANY (coalesce(nullif(current_setting('app.company_ids', true), '')::uuid[],
                                    '{}'::uuid[])))
  WITH CHECK (company_id = ANY (coalesce(nullif(current_setting('app.company_ids', true), '')::uuid[],
                                         '{}'::uuid[])));
CREATE INDEX amazon_feedback_newest ON app.amazon_feedback (workspace_id, left_on DESC, id);

CREATE TABLE app.amazon_returns (
  workspace_id uuid NOT NULL REFERENCES app.workspaces (id),
  id uuid NOT NULL,
  channel_account_id uuid NOT NULL,
  company_id uuid NOT NULL,
  order_ref text NOT NULL CHECK (char_length(order_ref) BETWEEN 1 AND 50),
  rma text NOT NULL CHECK (char_length(rma) <= 100),
  requested_on date NOT NULL,
  status text NOT NULL CHECK (char_length(status) BETWEEN 1 AND 100),
  reason text CHECK (char_length(reason) BETWEEN 1 AND 200),
  skus text[] NOT NULL,
  refunded_pence bigint NOT NULL CHECK (refunded_pence >= 0),
  a_to_z boolean NOT NULL,
  claim_seen_on date,
  first_seen_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL,
  PRIMARY KEY (workspace_id, id),
  CONSTRAINT amazon_returns_one UNIQUE (workspace_id, channel_account_id, order_ref, rma),
  CONSTRAINT amazon_returns_claim CHECK (a_to_z OR claim_seen_on IS NULL),
  CONSTRAINT amazon_returns_account_fk FOREIGN KEY (workspace_id, channel_account_id)
    REFERENCES app.channel_accounts (workspace_id, id),
  CONSTRAINT amazon_returns_company_fk FOREIGN KEY (workspace_id, company_id)
    REFERENCES app.companies (workspace_id, id)
);
ALTER TABLE app.amazon_returns ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.amazon_returns FORCE ROW LEVEL SECURITY;
CREATE POLICY amazon_returns_tenant ON app.amazon_returns
  USING (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid)
  WITH CHECK (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid);
CREATE POLICY amazon_returns_scope ON app.amazon_returns AS RESTRICTIVE TO ob_tenant_rw
  USING (company_id = ANY (coalesce(nullif(current_setting('app.company_ids', true), '')::uuid[],
                                    '{}'::uuid[])))
  WITH CHECK (company_id = ANY (coalesce(nullif(current_setting('app.company_ids', true), '')::uuid[],
                                         '{}'::uuid[])));
REVOKE DELETE ON app.amazon_returns FROM ob_tenant_rw;

CREATE TABLE app.amazon_review_settings (
  workspace_id uuid NOT NULL REFERENCES app.workspaces (id),
  channel_account_id uuid NOT NULL,
  company_id uuid NOT NULL,
  enabled boolean NOT NULL,
  excluded_skus text[] NOT NULL,
  updated_at timestamptz NOT NULL,
  PRIMARY KEY (workspace_id, channel_account_id),
  CONSTRAINT amazon_review_settings_account_fk FOREIGN KEY (workspace_id, channel_account_id)
    REFERENCES app.channel_accounts (workspace_id, id),
  CONSTRAINT amazon_review_settings_company_fk FOREIGN KEY (workspace_id, company_id)
    REFERENCES app.companies (workspace_id, id)
);
ALTER TABLE app.amazon_review_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.amazon_review_settings FORCE ROW LEVEL SECURITY;
CREATE POLICY amazon_review_settings_tenant ON app.amazon_review_settings
  USING (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid)
  WITH CHECK (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid);
CREATE POLICY amazon_review_settings_scope ON app.amazon_review_settings AS RESTRICTIVE TO ob_tenant_rw
  USING (company_id = ANY (coalesce(nullif(current_setting('app.company_ids', true), '')::uuid[],
                                    '{}'::uuid[])))
  WITH CHECK (company_id = ANY (coalesce(nullif(current_setting('app.company_ids', true), '')::uuid[],
                                         '{}'::uuid[])));
REVOKE DELETE ON app.amazon_review_settings FROM ob_tenant_rw;

CREATE TABLE app.amazon_solicitations (
  workspace_id uuid NOT NULL REFERENCES app.workspaces (id),
  order_id uuid NOT NULL,
  channel_account_id uuid NOT NULL,
  company_id uuid NOT NULL,
  state text NOT NULL CHECK (state IN ('sent', 'not_eligible', 'error')),
  checked_at timestamptz NOT NULL,
  requested_at timestamptz,
  PRIMARY KEY (workspace_id, order_id),
  CONSTRAINT amazon_solicitations_sent CHECK (state <> 'sent' OR requested_at IS NOT NULL),
  CONSTRAINT amazon_solicitations_order_fk FOREIGN KEY (workspace_id, order_id)
    REFERENCES app.orders (workspace_id, id),
  CONSTRAINT amazon_solicitations_account_fk FOREIGN KEY (workspace_id, channel_account_id)
    REFERENCES app.channel_accounts (workspace_id, id),
  CONSTRAINT amazon_solicitations_company_fk FOREIGN KEY (workspace_id, company_id)
    REFERENCES app.companies (workspace_id, id)
);
ALTER TABLE app.amazon_solicitations ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.amazon_solicitations FORCE ROW LEVEL SECURITY;
CREATE POLICY amazon_solicitations_tenant ON app.amazon_solicitations
  USING (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid)
  WITH CHECK (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid);
CREATE POLICY amazon_solicitations_scope ON app.amazon_solicitations AS RESTRICTIVE TO ob_tenant_rw
  USING (company_id = ANY (coalesce(nullif(current_setting('app.company_ids', true), '')::uuid[],
                                    '{}'::uuid[])))
  WITH CHECK (company_id = ANY (coalesce(nullif(current_setting('app.company_ids', true), '')::uuid[],
                                         '{}'::uuid[])));
REVOKE DELETE ON app.amazon_solicitations FROM ob_tenant_rw;
CREATE INDEX amazon_solicitations_newest
  ON app.amazon_solicitations (workspace_id, channel_account_id, checked_at DESC);

ALTER TABLE app.orders ADD COLUMN deliver_from timestamptz;
ALTER TABLE app.orders ADD COLUMN deliver_by timestamptz;

-- 0087's function, with the stores above that belong to the account.
-- Deletes an Amazon account's data from the current workspace's db-main, records the counts and
-- returns them. Refused for an account that is not marked deleted. Safe to run again: it then finds
-- nothing, and the first record of the deletion stands.
CREATE OR REPLACE FUNCTION app.amazon_account_purge(p_account uuid, p_at timestamptz) RETURNS jsonb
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
