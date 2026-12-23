-- 0096 Amazon buyer messages (T-1803; CS-6, DP-5, AMZ-13). Runs as ob_owner. Expand only: new tables,
-- three functions, and the account purge replaced under the same signature.
--
-- * amazon_message_accounts: the account's own inbound address, by its token (128 random bits), when
--   Amazon last sent a buyer message to it, and the last test email.
-- * amazon_mailbox: when the one mailbox was last read to its end (one row, no workspace).
-- * amazon_conversations: what stays of a conversation: dates, the order, read and done. The buyer is
--   known only by the vault. older_deleted: messages went at 90 days while the conversation goes on.
--   waiting_since: the first buyer message not answered yet; Amazon expects an answer in 24 hours.
-- * amazon_messages: who wrote and when. The text, subject, address and file names are in db-pii behind
--   pii_ref only (DP-5); the row goes when they do. external_id is a hash of the email's Message-ID.
-- * amazon_message_files: a file's type, size and scan result. Its content is in the vault, and only
--   when the scan was clean.

SET LOCAL lock_timeout = '1s';
SET LOCAL statement_timeout = '30s';

CREATE TABLE app.amazon_message_accounts (
  workspace_id uuid NOT NULL REFERENCES app.workspaces (id),
  channel_account_id uuid NOT NULL,
  company_id uuid NOT NULL,
  token text NOT NULL CHECK (token ~ '^[0-9a-f]{32}$'),
  created_at timestamptz NOT NULL,
  last_received_at timestamptz,
  -- The test email carries this id, so that only our own one counts as arrived.
  test_id uuid,
  test_sent_at timestamptz,
  test_state text CHECK (test_state IN ('sending', 'arrived', 'failed')),
  PRIMARY KEY (workspace_id, channel_account_id),
  CONSTRAINT amazon_message_accounts_token UNIQUE (token),
  CONSTRAINT amazon_message_accounts_test CHECK (
    (test_sent_at IS NULL) = (test_state IS NULL) AND (test_id IS NULL) = (test_state IS NULL)),
  CONSTRAINT amazon_message_accounts_account_fk FOREIGN KEY (workspace_id, channel_account_id)
    REFERENCES app.channel_accounts (workspace_id, id),
  CONSTRAINT amazon_message_accounts_company_fk FOREIGN KEY (workspace_id, company_id)
    REFERENCES app.companies (workspace_id, id)
);
ALTER TABLE app.amazon_message_accounts ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.amazon_message_accounts FORCE ROW LEVEL SECURITY;
CREATE POLICY amazon_message_accounts_tenant ON app.amazon_message_accounts
  USING (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid)
  WITH CHECK (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid);
CREATE POLICY amazon_message_accounts_scope ON app.amazon_message_accounts AS RESTRICTIVE TO ob_tenant_rw
  USING (company_id = ANY (coalesce(nullif(current_setting('app.company_ids', true), '')::uuid[],
                                    '{}'::uuid[])))
  WITH CHECK (company_id = ANY (coalesce(nullif(current_setting('app.company_ids', true), '')::uuid[],
                                         '{}'::uuid[])));
-- The lookup below reads the one address it names, as ob_owner, and nothing else.
CREATE POLICY amazon_message_accounts_inbound ON app.amazon_message_accounts FOR SELECT TO ob_owner
  USING (token = nullif(current_setting('app.amazon_message_token', true), ''));
REVOKE DELETE ON app.amazon_message_accounts FROM ob_tenant_rw;

CREATE TABLE app.amazon_mailbox (
  id boolean PRIMARY KEY DEFAULT true CHECK (id),
  read_at timestamptz NOT NULL
);
ALTER TABLE app.amazon_mailbox ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.amazon_mailbox FORCE ROW LEVEL SECURITY;
CREATE POLICY amazon_mailbox_definer_only ON app.amazon_mailbox TO ob_owner
  USING (true) WITH CHECK (true);
REVOKE ALL ON app.amazon_mailbox FROM PUBLIC, ob_tenant_rw;

CREATE TABLE app.amazon_conversations (
  workspace_id uuid NOT NULL REFERENCES app.workspaces (id),
  id uuid NOT NULL,
  company_id uuid NOT NULL,
  order_id uuid,
  last_message_at timestamptz NOT NULL,
  last_message_from text NOT NULL CHECK (last_message_from IN ('buyer', 'seller')),
  unread bigint NOT NULL CHECK (unread >= 0),
  done boolean NOT NULL DEFAULT false,
  waiting_since timestamptz,
  older_deleted boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL,
  PRIMARY KEY (workspace_id, id),
  CONSTRAINT amazon_conversations_order_fk FOREIGN KEY (workspace_id, order_id)
    REFERENCES app.orders (workspace_id, id),
  CONSTRAINT amazon_conversations_company_fk FOREIGN KEY (workspace_id, company_id)
    REFERENCES app.companies (workspace_id, id)
);
-- INT-6: the origin tag and the account, as every table of a channel's records.
CALL app.add_origin_columns('app.amazon_conversations');
ALTER TABLE app.amazon_conversations ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.amazon_conversations FORCE ROW LEVEL SECURITY;
CREATE POLICY amazon_conversations_tenant ON app.amazon_conversations
  USING (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid)
  WITH CHECK (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid);
CREATE POLICY amazon_conversations_scope ON app.amazon_conversations AS RESTRICTIVE TO ob_tenant_rw
  USING (company_id = ANY (coalesce(nullif(current_setting('app.company_ids', true), '')::uuid[],
                                    '{}'::uuid[])))
  WITH CHECK (company_id = ANY (coalesce(nullif(current_setting('app.company_ids', true), '')::uuid[],
                                         '{}'::uuid[])));
REVOKE DELETE ON app.amazon_conversations FROM ob_tenant_rw;
CREATE INDEX amazon_conversations_newest
  ON app.amazon_conversations (workspace_id, last_message_at DESC, id);

CREATE TABLE app.amazon_messages (
  workspace_id uuid NOT NULL REFERENCES app.workspaces (id),
  id uuid NOT NULL,
  company_id uuid NOT NULL,
  conversation_id uuid NOT NULL,
  -- Null for a reply written here.
  external_id text CHECK (external_id ~ '^[0-9a-f]{64}$'),
  sender text NOT NULL CHECK (sender IN ('buyer', 'seller')),
  sent_by uuid REFERENCES app.users (id),
  written_at timestamptz NOT NULL,
  files_left_out bigint NOT NULL DEFAULT 0 CHECK (files_left_out >= 0),
  pii_ref uuid NOT NULL,
  state text NOT NULL DEFAULT 'sent' CHECK (state IN ('sending', 'sent', 'failed')),
  client_ref uuid,
  write_id uuid,
  -- A reply's email went to the mail server: from here on it may have been sent, so never again.
  handed_over_at timestamptz,
  PRIMARY KEY (workspace_id, id),
  CONSTRAINT amazon_messages_client_ref UNIQUE (workspace_id, conversation_id, client_ref),
  CONSTRAINT amazon_messages_source CHECK (external_id IS NOT NULL OR client_ref IS NOT NULL),
  CONSTRAINT amazon_messages_conversation_fk FOREIGN KEY (workspace_id, conversation_id)
    REFERENCES app.amazon_conversations (workspace_id, id),
  CONSTRAINT amazon_messages_write_fk FOREIGN KEY (workspace_id, write_id)
    REFERENCES app.outbound_writes (workspace_id, id),
  CONSTRAINT amazon_messages_company_fk FOREIGN KEY (workspace_id, company_id)
    REFERENCES app.companies (workspace_id, id)
);
CALL app.add_origin_columns('app.amazon_messages');
-- One email is one message, however often its delivery is tried.
ALTER TABLE app.amazon_messages ADD CONSTRAINT amazon_messages_external
  UNIQUE (workspace_id, channel_account_id, external_id);
ALTER TABLE app.amazon_messages ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.amazon_messages FORCE ROW LEVEL SECURITY;
CREATE POLICY amazon_messages_tenant ON app.amazon_messages
  USING (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid)
  WITH CHECK (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid);
CREATE POLICY amazon_messages_scope ON app.amazon_messages AS RESTRICTIVE TO ob_tenant_rw
  USING (company_id = ANY (coalesce(nullif(current_setting('app.company_ids', true), '')::uuid[],
                                    '{}'::uuid[])))
  WITH CHECK (company_id = ANY (coalesce(nullif(current_setting('app.company_ids', true), '')::uuid[],
                                         '{}'::uuid[])));
CREATE INDEX amazon_messages_newest
  ON app.amazon_messages (workspace_id, conversation_id, written_at DESC, id);
-- A deletion run names its records by reference (DEL-1).
CREATE UNIQUE INDEX amazon_messages_pii_ref ON app.amazon_messages (workspace_id, pii_ref);
CREATE INDEX amazon_messages_write ON app.amazon_messages (workspace_id, write_id)
  WHERE write_id IS NOT NULL;

CREATE TABLE app.amazon_message_files (
  workspace_id uuid NOT NULL REFERENCES app.workspaces (id),
  id uuid NOT NULL,
  company_id uuid NOT NULL,
  message_id uuid NOT NULL,
  -- Its place in the message, and in the list of names the vault keeps.
  position bigint NOT NULL CHECK (position >= 0),
  content_type text NOT NULL CHECK (char_length(content_type) BETWEEN 3 AND 130),
  size_bytes bigint NOT NULL CHECK (size_bytes BETWEEN 1 AND 10485760),
  state text NOT NULL CHECK (state IN ('clean', 'infected', 'scan_failed')),
  PRIMARY KEY (workspace_id, id),
  CONSTRAINT amazon_message_files_position UNIQUE (workspace_id, message_id, position),
  CONSTRAINT amazon_message_files_message_fk FOREIGN KEY (workspace_id, message_id)
    REFERENCES app.amazon_messages (workspace_id, id) ON DELETE CASCADE,
  CONSTRAINT amazon_message_files_company_fk FOREIGN KEY (workspace_id, company_id)
    REFERENCES app.companies (workspace_id, id)
);
ALTER TABLE app.amazon_message_files ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.amazon_message_files FORCE ROW LEVEL SECURITY;
CREATE POLICY amazon_message_files_tenant ON app.amazon_message_files
  USING (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid)
  WITH CHECK (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid);
CREATE POLICY amazon_message_files_scope ON app.amazon_message_files AS RESTRICTIVE TO ob_tenant_rw
  USING (company_id = ANY (coalesce(nullif(current_setting('app.company_ids', true), '')::uuid[],
                                    '{}'::uuid[])))
  WITH CHECK (company_id = ANY (coalesce(nullif(current_setting('app.company_ids', true), '')::uuid[],
                                         '{}'::uuid[])));

-- CS-6: whose address an email came to, before any tenant context. Answers nothing for an unknown
-- token or an account that is archived or no longer Amazon's.
CREATE FUNCTION app.amazon_message_address(p_token text)
  RETURNS TABLE (workspace_id uuid, company_id uuid, channel_account_id uuid)
  LANGUAGE plpgsql SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  outer_workspace text := current_setting('app.workspace_id', true);
  a record;
BEGIN
  PERFORM set_config('app.workspace_id', '', true);
  PERFORM set_config('app.amazon_message_token', p_token, true);
  SELECT m.workspace_id, m.company_id, m.channel_account_id INTO a
    FROM app.amazon_message_accounts m WHERE m.token = p_token;
  PERFORM set_config('app.amazon_message_token', '', true);
  IF a.workspace_id IS NOT NULL THEN
    -- The workspace policy applies to ob_owner too: look at that workspace only.
    PERFORM set_config('app.workspace_id', a.workspace_id::text, true);
    RETURN QUERY
      SELECT a.workspace_id, a.company_id, a.channel_account_id
        FROM app.channel_accounts c
       WHERE c.workspace_id = a.workspace_id AND c.id = a.channel_account_id
         AND c.provider = 'amazon' AND c.archived_at IS NULL;
  END IF;
  PERFORM set_config('app.workspace_id', coalesce(outer_workspace, ''), true);
END
$$;
REVOKE ALL ON FUNCTION app.amazon_message_address(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.amazon_message_address(text) TO ob_worker;

CREATE FUNCTION app.amazon_mailbox_read(p_at timestamptz) RETURNS void
  LANGUAGE sql SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $$
  INSERT INTO app.amazon_mailbox AS m (read_at) VALUES (p_at)
  ON CONFLICT (id) DO UPDATE SET read_at = greatest(m.read_at, excluded.read_at)
$$;
REVOKE ALL ON FUNCTION app.amazon_mailbox_read(timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.amazon_mailbox_read(timestamptz) TO ob_worker;

CREATE FUNCTION app.amazon_mailbox_read_at() RETURNS timestamptz
  LANGUAGE sql STABLE SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $$
  SELECT m.read_at FROM app.amazon_mailbox m
$$;
REVOKE ALL ON FUNCTION app.amazon_mailbox_read_at() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.amazon_mailbox_read_at() TO ob_tenant_rw;

-- 0093's purge, with the Amazon messages added; nothing else of it changes.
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
