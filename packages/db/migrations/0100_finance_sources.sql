-- 0100 Finance II, the sources (T-1701: FEE-1 to FEE-4, ICT-1 to ICT-4, ADR-112). Runs as ob_owner.
-- Expand only: new tables, one nullable column, and the purge's list.
--
-- * channel_entries: the money rows of Amazon and eBay, append-only. A row's facts never change; a
--   correction from the channel is a new row (`revision`). A fee also has its VAT, which a decision
--   about its type works out again. No column can hold a buyer's name, a memo or bank details (FIN-4).
-- * A transfer is seen and changed only by somebody with both of its companies. Its versions and
--   their PDFs are kept (ICT-4).
-- * eBay's signing key (ADR-108 5): a platform admin asks, the worker makes it and seals it.

SET LOCAL lock_timeout = '1s';
SET LOCAL statement_timeout = '30s';

-- ---- Fee types (FEE-2, FEE-3): shared by the workspace -----------------------------------------
CREATE TABLE app.fee_types (
  workspace_id uuid NOT NULL REFERENCES app.workspaces (id),
  id uuid NOT NULL,
  provider text NOT NULL CHECK (provider IN ('amazon', 'ebay')),
  code text NOT NULL CHECK (char_length(code) BETWEEN 1 AND 80),
  -- Null: nobody decided. Its fees claim no VAT.
  treatment text CHECK (treatment IN ('uk_vat', 'reverse_charge', 'no_vat')),
  amount_includes_vat boolean,
  decided_by text CHECK (decided_by IN ('default', 'admin')),
  decided_at timestamptz,
  created_at timestamptz NOT NULL,
  PRIMARY KEY (workspace_id, id),
  CONSTRAINT fee_types_code UNIQUE (workspace_id, provider, code),
  CONSTRAINT fee_types_decided CHECK ((treatment IS NULL) = (decided_by IS NULL)
                                  AND (treatment IS NULL) = (decided_at IS NULL)),
  CONSTRAINT fee_types_includes CHECK (
    (treatment IS NOT DISTINCT FROM 'uk_vat') = (amount_includes_vat IS NOT NULL))
);
ALTER TABLE app.fee_types ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.fee_types FORCE ROW LEVEL SECURITY;
CREATE POLICY fee_types_tenant ON app.fee_types
  USING (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid)
  WITH CHECK (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid);
REVOKE DELETE ON app.fee_types FROM ob_tenant_rw;

-- ---- Channel money rows (FEE-1) ----------------------------------------------------------------
CREATE TABLE app.channel_entries (
  workspace_id uuid NOT NULL REFERENCES app.workspaces (id),
  id uuid NOT NULL,
  company_id uuid NOT NULL,
  channel_account_id uuid NOT NULL,
  -- The channel's transaction and the part of it. `revision` above 1 is a later correction.
  transaction_ref text NOT NULL CHECK (char_length(transaction_ref) BETWEEN 1 AND 300),
  line text NOT NULL CHECK (char_length(line) BETWEEN 1 AND 300),
  revision bigint NOT NULL CHECK (revision >= 1),
  kind text NOT NULL CHECK (kind IN ('sale', 'refund', 'fee', 'reserve', 'other')),
  code text NOT NULL CHECK (char_length(code) BETWEEN 1 AND 80),
  -- The channel's order number: the order itself may not be here.
  order_ref text CHECK (char_length(order_ref) BETWEEN 1 AND 200),
  payout_ref text CHECK (char_length(payout_ref) BETWEEN 1 AND 200),
  posted_at timestamptz NOT NULL,
  -- The London day of posted_at, and the day it counts from for VAT (VQ-3).
  posted_on date NOT NULL,
  period_date date NOT NULL,
  -- The sign it has in the payout: money to the seller is positive.
  amount_pence bigint NOT NULL,
  channel_vat_pence bigint,
  -- A fee's own figures: a cost is positive (FEE-2). Null for every other kind.
  fee_type_id uuid,
  treatment text CHECK (treatment IN ('uk_vat', 'reverse_charge', 'no_vat')),
  vat_source text CHECK (vat_source IN ('channel', 'derived', 'undecided')),
  net_pence bigint,
  vat_pence bigint,
  gross_pence bigint,
  reverse_charge_vat_pence bigint,
  created_at timestamptz NOT NULL,
  PRIMARY KEY (workspace_id, id),
  CONSTRAINT channel_entries_once UNIQUE
    (workspace_id, channel_account_id, transaction_ref, line, revision),
  CONSTRAINT channel_entries_fee CHECK (
    CASE WHEN kind = 'fee'
         THEN num_nulls(fee_type_id, vat_source, net_pence, vat_pence, gross_pence,
                        reverse_charge_vat_pence) = 0
              AND (treatment IS NULL) = (vat_source = 'undecided')
         ELSE num_nonnulls(fee_type_id, treatment, vat_source, net_pence, vat_pence, gross_pence,
                           reverse_charge_vat_pence) = 0 END),
  CONSTRAINT channel_entries_adds_up CHECK (gross_pence = net_pence + vat_pence),
  -- Nobody decided it: it claims nothing (FEE-2).
  CONSTRAINT channel_entries_undecided CHECK (
    vat_source <> 'undecided' OR (vat_pence = 0 AND reverse_charge_vat_pence = 0)),
  CONSTRAINT channel_entries_reverse CHECK (
    reverse_charge_vat_pence = 0 OR (treatment = 'reverse_charge' AND vat_pence = 0)),
  CONSTRAINT channel_entries_type_fk FOREIGN KEY (workspace_id, fee_type_id)
    REFERENCES app.fee_types (workspace_id, id),
  CONSTRAINT channel_entries_company_fk FOREIGN KEY (workspace_id, company_id)
    REFERENCES app.companies (workspace_id, id),
  CONSTRAINT channel_entries_account_fk FOREIGN KEY (workspace_id, channel_account_id)
    REFERENCES app.channel_accounts (workspace_id, id)
);
CREATE INDEX channel_entries_fees ON app.channel_entries (workspace_id, posted_on DESC, id)
  WHERE kind = 'fee';
CREATE INDEX channel_entries_type ON app.channel_entries (workspace_id, fee_type_id, posted_on)
  WHERE kind = 'fee';
CREATE INDEX channel_entries_period ON app.channel_entries (workspace_id, company_id, period_date);
CREATE INDEX channel_entries_payout
  ON app.channel_entries (workspace_id, channel_account_id, payout_ref) WHERE payout_ref IS NOT NULL;
CREATE INDEX channel_entries_order
  ON app.channel_entries (workspace_id, channel_account_id, order_ref) WHERE order_ref IS NOT NULL;
ALTER TABLE app.channel_entries ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.channel_entries FORCE ROW LEVEL SECURITY;
CREATE POLICY channel_entries_tenant ON app.channel_entries
  USING (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid)
  WITH CHECK (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid);
CREATE POLICY channel_entries_scope ON app.channel_entries AS RESTRICTIVE TO ob_tenant_rw
  USING (company_id = ANY (coalesce(nullif(current_setting('app.company_ids', true), '')::uuid[],
                                    '{}'::uuid[])))
  WITH CHECK (company_id = ANY (coalesce(nullif(current_setting('app.company_ids', true), '')::uuid[],
                                    '{}'::uuid[])));
REVOKE DELETE ON app.channel_entries FROM ob_tenant_rw;

-- FEE-1: only the payout a row went into and a fee's VAT may change; what the channel said may not.
CREATE FUNCTION app.channel_entries_facts() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF (NEW.workspace_id, NEW.id, NEW.company_id, NEW.channel_account_id, NEW.transaction_ref,
      NEW.line, NEW.revision, NEW.kind, NEW.code, NEW.order_ref, NEW.posted_at, NEW.posted_on,
      NEW.amount_pence, NEW.channel_vat_pence, NEW.fee_type_id, NEW.created_at)
     IS DISTINCT FROM
     (OLD.workspace_id, OLD.id, OLD.company_id, OLD.channel_account_id, OLD.transaction_ref,
      OLD.line, OLD.revision, OLD.kind, OLD.code, OLD.order_ref, OLD.posted_at, OLD.posted_on,
      OLD.amount_pence, OLD.channel_vat_pence, OLD.fee_type_id, OLD.created_at) THEN
    RAISE EXCEPTION 'a channel entry''s facts never change' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END
$$;
REVOKE ALL ON FUNCTION app.channel_entries_facts() FROM PUBLIC;
CREATE TRIGGER channel_entries_facts BEFORE UPDATE ON app.channel_entries
  FOR EACH ROW EXECUTE FUNCTION app.channel_entries_facts();

-- ---- Payouts (FEE-4) ---------------------------------------------------------------------------
CREATE TABLE app.channel_payouts (
  workspace_id uuid NOT NULL REFERENCES app.workspaces (id),
  id uuid NOT NULL,
  company_id uuid NOT NULL,
  channel_account_id uuid NOT NULL,
  payout_ref text NOT NULL CHECK (char_length(payout_ref) BETWEEN 1 AND 200),
  state text NOT NULL CHECK (state IN ('open', 'on_its_way', 'paid', 'failed')),
  net_pence bigint NOT NULL,
  -- Carried over from the payout before it; part of net_pence.
  opening_pence bigint NOT NULL,
  period_from date,
  period_to date,
  paid_on date,
  first_seen_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL,
  -- When its rows were last read whole; null: they still have to be.
  rows_read_at timestamptz,
  PRIMARY KEY (workspace_id, id),
  CONSTRAINT channel_payouts_ref UNIQUE (workspace_id, channel_account_id, payout_ref),
  CONSTRAINT channel_payouts_company_fk FOREIGN KEY (workspace_id, company_id)
    REFERENCES app.companies (workspace_id, id),
  CONSTRAINT channel_payouts_account_fk FOREIGN KEY (workspace_id, channel_account_id)
    REFERENCES app.channel_accounts (workspace_id, id)
);
CREATE INDEX channel_payouts_list ON app.channel_payouts (workspace_id, paid_on DESC, id);
ALTER TABLE app.channel_payouts ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.channel_payouts FORCE ROW LEVEL SECURITY;
CREATE POLICY channel_payouts_tenant ON app.channel_payouts
  USING (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid)
  WITH CHECK (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid);
CREATE POLICY channel_payouts_scope ON app.channel_payouts AS RESTRICTIVE TO ob_tenant_rw
  USING (company_id = ANY (coalesce(nullif(current_setting('app.company_ids', true), '')::uuid[],
                                    '{}'::uuid[])))
  WITH CHECK (company_id = ANY (coalesce(nullif(current_setting('app.company_ids', true), '')::uuid[],
                                    '{}'::uuid[])));
REVOKE DELETE ON app.channel_payouts FROM ob_tenant_rw;

-- ---- How far each account is read --------------------------------------------------------------
CREATE TABLE app.channel_finance_reads (
  workspace_id uuid NOT NULL REFERENCES app.workspaces (id),
  channel_account_id uuid NOT NULL,
  company_id uuid NOT NULL,
  -- The first time of the history, and how far it is read.
  history_from timestamptz NOT NULL,
  read_to timestamptz NOT NULL,
  -- The last run that read everything up to its start; null until the first one.
  last_read_at timestamptz,
  failed_at timestamptz,
  PRIMARY KEY (workspace_id, channel_account_id),
  CONSTRAINT channel_finance_reads_order CHECK (read_to >= history_from),
  CONSTRAINT channel_finance_reads_company_fk FOREIGN KEY (workspace_id, company_id)
    REFERENCES app.companies (workspace_id, id),
  CONSTRAINT channel_finance_reads_account_fk FOREIGN KEY (workspace_id, channel_account_id)
    REFERENCES app.channel_accounts (workspace_id, id)
);
ALTER TABLE app.channel_finance_reads ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.channel_finance_reads FORCE ROW LEVEL SECURITY;
CREATE POLICY channel_finance_reads_tenant ON app.channel_finance_reads
  USING (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid)
  WITH CHECK (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid);
CREATE POLICY channel_finance_reads_scope ON app.channel_finance_reads AS RESTRICTIVE TO ob_tenant_rw
  USING (company_id = ANY (coalesce(nullif(current_setting('app.company_ids', true), '')::uuid[],
                                    '{}'::uuid[])))
  WITH CHECK (company_id = ANY (coalesce(nullif(current_setting('app.company_ids', true), '')::uuid[],
                                    '{}'::uuid[])));
REVOKE DELETE ON app.channel_finance_reads FROM ob_tenant_rw;

-- ---- The VAT total on the channel's own invoice (ADR-112 5) ------------------------------------
CREATE TABLE app.channel_invoice_vat (
  workspace_id uuid NOT NULL REFERENCES app.workspaces (id),
  channel_account_id uuid NOT NULL,
  -- The first day of the month.
  month date NOT NULL CHECK (extract(day FROM month) = 1),
  company_id uuid NOT NULL,
  vat_pence bigint NOT NULL,
  updated_at timestamptz NOT NULL,
  PRIMARY KEY (workspace_id, channel_account_id, month),
  CONSTRAINT channel_invoice_vat_company_fk FOREIGN KEY (workspace_id, company_id)
    REFERENCES app.companies (workspace_id, id),
  CONSTRAINT channel_invoice_vat_account_fk FOREIGN KEY (workspace_id, channel_account_id)
    REFERENCES app.channel_accounts (workspace_id, id)
);
ALTER TABLE app.channel_invoice_vat ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.channel_invoice_vat FORCE ROW LEVEL SECURITY;
CREATE POLICY channel_invoice_vat_tenant ON app.channel_invoice_vat
  USING (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid)
  WITH CHECK (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid);
CREATE POLICY channel_invoice_vat_scope ON app.channel_invoice_vat AS RESTRICTIVE TO ob_tenant_rw
  USING (company_id = ANY (coalesce(nullif(current_setting('app.company_ids', true), '')::uuid[],
                                    '{}'::uuid[])))
  WITH CHECK (company_id = ANY (coalesce(nullif(current_setting('app.company_ids', true), '')::uuid[],
                                    '{}'::uuid[])));

-- ---- Transfers between companies (ICT-1 to ICT-4) ----------------------------------------------
CREATE TABLE app.intercompany_transfers (
  workspace_id uuid NOT NULL REFERENCES app.workspaces (id),
  id uuid NOT NULL,
  -- The request that made it: a repeat makes no second one.
  client_ref uuid NOT NULL,
  -- The number on its PDF, one series per workspace. A draft has none.
  number bigint CHECK (number >= 1),
  state text NOT NULL CHECK (state IN ('draft', 'posted', 'dismissed', 'deleted')),
  from_company_id uuid NOT NULL,
  to_company_id uuid NOT NULL,
  type text NOT NULL
    CHECK (type IN ('fulfilment_service', 'overhead_recharge', 'stock_recharge', 'other')),
  transfer_date date NOT NULL,
  description text NOT NULL CHECK (char_length(description) BETWEEN 1 AND 500),
  net_pence bigint NOT NULL CHECK (net_pence > 0),
  vat_pence bigint NOT NULL CHECK (vat_pence >= 0),
  gross_pence bigint NOT NULL,
  version bigint NOT NULL CHECK (version >= 1),
  created_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL,
  PRIMARY KEY (workspace_id, id),
  CONSTRAINT intercompany_transfers_client UNIQUE (workspace_id, client_ref),
  CONSTRAINT intercompany_transfers_number UNIQUE (workspace_id, number),
  CONSTRAINT intercompany_transfers_numbered CHECK (
    (state IN ('posted', 'deleted')) = (number IS NOT NULL)),
  CONSTRAINT intercompany_transfers_two CHECK (from_company_id <> to_company_id),
  CONSTRAINT intercompany_transfers_adds_up CHECK (gross_pence = net_pence + vat_pence),
  CONSTRAINT intercompany_transfers_from_fk FOREIGN KEY (workspace_id, from_company_id)
    REFERENCES app.companies (workspace_id, id),
  CONSTRAINT intercompany_transfers_to_fk FOREIGN KEY (workspace_id, to_company_id)
    REFERENCES app.companies (workspace_id, id)
);
CREATE INDEX intercompany_transfers_list
  ON app.intercompany_transfers (workspace_id, transfer_date DESC, id);
ALTER TABLE app.intercompany_transfers ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.intercompany_transfers FORCE ROW LEVEL SECURITY;
CREATE POLICY intercompany_transfers_tenant ON app.intercompany_transfers
  USING (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid)
  WITH CHECK (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid);
-- ADR-112 (6): both companies, to see it and to change it.
CREATE POLICY intercompany_transfers_scope ON app.intercompany_transfers AS RESTRICTIVE TO ob_tenant_rw
  USING (from_company_id = ANY (coalesce(nullif(current_setting('app.company_ids', true), '')::uuid[],
                                    '{}'::uuid[]))
         AND to_company_id = ANY (coalesce(nullif(current_setting('app.company_ids', true), '')::uuid[],
                                    '{}'::uuid[])))
  WITH CHECK (from_company_id = ANY (coalesce(nullif(current_setting('app.company_ids', true), '')::uuid[],
                                    '{}'::uuid[]))
         AND to_company_id = ANY (coalesce(nullif(current_setting('app.company_ids', true), '')::uuid[],
                                    '{}'::uuid[])));
REVOKE DELETE ON app.intercompany_transfers FROM ob_tenant_rw;

-- The last number given. One series per workspace, whichever companies a user may see.
CREATE TABLE app.intercompany_numbers (
  workspace_id uuid PRIMARY KEY REFERENCES app.workspaces (id),
  last_number bigint NOT NULL CHECK (last_number >= 1)
);
ALTER TABLE app.intercompany_numbers ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.intercompany_numbers FORCE ROW LEVEL SECURITY;
CREATE POLICY intercompany_numbers_tenant ON app.intercompany_numbers
  USING (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid)
  WITH CHECK (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid);
REVOKE DELETE ON app.intercompany_numbers FROM ob_tenant_rw;

-- Every version as it was, who made it and why, with the PDF of a posted one. Added, never changed.
CREATE TABLE app.intercompany_transfer_versions (
  workspace_id uuid NOT NULL REFERENCES app.workspaces (id),
  transfer_id uuid NOT NULL,
  version bigint NOT NULL CHECK (version >= 1),
  from_company_id uuid NOT NULL,
  to_company_id uuid NOT NULL,
  action text NOT NULL
    CHECK (action IN ('suggested', 'created', 'edited', 'confirmed', 'dismissed', 'deleted')),
  -- Null: OmniBridge itself.
  user_id uuid REFERENCES app.users (id),
  reason text CHECK (char_length(reason) BETWEEN 1 AND 500),
  type text NOT NULL,
  transfer_date date NOT NULL,
  description text NOT NULL,
  -- [{description, net_pence, vat_treatment}], in their order.
  lines jsonb NOT NULL CHECK (jsonb_typeof(lines) = 'array'),
  pdf bytea CHECK (octet_length(pdf) BETWEEN 1 AND 5000000),
  created_at timestamptz NOT NULL,
  PRIMARY KEY (workspace_id, transfer_id, version),
  CONSTRAINT intercompany_transfer_versions_transfer_fk FOREIGN KEY (workspace_id, transfer_id)
    REFERENCES app.intercompany_transfers (workspace_id, id),
  CONSTRAINT intercompany_transfer_versions_from_fk FOREIGN KEY (workspace_id, from_company_id)
    REFERENCES app.companies (workspace_id, id),
  CONSTRAINT intercompany_transfer_versions_to_fk FOREIGN KEY (workspace_id, to_company_id)
    REFERENCES app.companies (workspace_id, id)
);
ALTER TABLE app.intercompany_transfer_versions ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.intercompany_transfer_versions FORCE ROW LEVEL SECURITY;
CREATE POLICY intercompany_transfer_versions_tenant ON app.intercompany_transfer_versions
  USING (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid)
  WITH CHECK (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid);
CREATE POLICY intercompany_transfer_versions_scope ON app.intercompany_transfer_versions AS RESTRICTIVE TO ob_tenant_rw
  USING (from_company_id = ANY (coalesce(nullif(current_setting('app.company_ids', true), '')::uuid[],
                                    '{}'::uuid[]))
         AND to_company_id = ANY (coalesce(nullif(current_setting('app.company_ids', true), '')::uuid[],
                                    '{}'::uuid[])))
  WITH CHECK (from_company_id = ANY (coalesce(nullif(current_setting('app.company_ids', true), '')::uuid[],
                                    '{}'::uuid[]))
         AND to_company_id = ANY (coalesce(nullif(current_setting('app.company_ids', true), '')::uuid[],
                                    '{}'::uuid[])));
REVOKE UPDATE, DELETE ON app.intercompany_transfer_versions FROM ob_tenant_rw;

-- ---- eBay's signing key (EBAY-6, ADR-108 5) ----------------------------------------------------
-- When the sealed value ends, for the credential calendar. Only the worker sets it.
ALTER TABLE app.app_secrets ADD COLUMN expires_at timestamptz;

CREATE TABLE app.ebay_signing_key_requests (
  id uuid PRIMARY KEY,
  requested_by uuid NOT NULL REFERENCES app.users (id),
  requested_at timestamptz NOT NULL,
  state text NOT NULL CHECK (state IN ('waiting', 'made', 'failed')),
  finished_at timestamptz,
  -- A stable code, never eBay's words.
  error_code text CHECK (error_code ~ '^[a-z][a-z0-9_.]{0,79}$'),
  CONSTRAINT ebay_signing_key_requests_done CHECK ((state = 'waiting') = (finished_at IS NULL)),
  CONSTRAINT ebay_signing_key_requests_error CHECK ((state = 'failed') = (error_code IS NOT NULL))
);
CREATE UNIQUE INDEX ebay_signing_key_requests_one ON app.ebay_signing_key_requests (state)
  WHERE state = 'waiting';
ALTER TABLE app.ebay_signing_key_requests ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.ebay_signing_key_requests FORCE ROW LEVEL SECURITY;
CREATE POLICY ebay_signing_key_requests_definer_only ON app.ebay_signing_key_requests
  TO ob_owner USING (true) WITH CHECK (true);
REVOKE ALL ON app.ebay_signing_key_requests FROM PUBLIC, ob_tenant_rw;

-- A platform admin asks for a new key. False while one is being made.
CREATE FUNCTION app.ebay_signing_key_request(p_user uuid, p_id uuid, p_now timestamptz, p_ip inet)
  RETURNS boolean
  LANGUAGE plpgsql SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  PERFORM app.console_require(p_user);
  INSERT INTO app.ebay_signing_key_requests (id, requested_by, requested_at, state)
    VALUES (p_id, p_user, p_now, 'waiting') ON CONFLICT DO NOTHING;
  IF NOT FOUND THEN RETURN false; END IF;
  INSERT INTO app.platform_audit_events (occurred_at, user_id, action, params, ip)
    VALUES (p_now, p_user, 'ebay_signing_key.requested', jsonb_build_object('request_id', p_id), p_ip);
  RETURN true;
END
$$;

-- What the console shows: the newest request and when each slot was set and ends. Never the key.
CREATE FUNCTION app.ebay_signing_key_status(p_user uuid)
  RETURNS TABLE (state text, requested_at timestamptz, error_code text,
                 current_set_at timestamptz, current_expires_at timestamptz,
                 next_set_at timestamptz, next_expires_at timestamptz)
  LANGUAGE plpgsql SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  PERFORM app.console_require(p_user);
  RETURN QUERY
    SELECT r.state, r.requested_at, r.error_code, c.set_at, c.expires_at, n.set_at, n.expires_at
      FROM (SELECT 1) one
      LEFT JOIN LATERAL (SELECT q.state, q.requested_at, q.error_code
                           FROM app.ebay_signing_key_requests q
                          ORDER BY q.requested_at DESC, q.id LIMIT 1) r ON true
      LEFT JOIN app.app_secrets c ON c.name = 'ebay.signing_key' AND c.slot = 'current'
      LEFT JOIN app.app_secrets n ON n.name = 'ebay.signing_key' AND n.slot = 'next';
END
$$;

-- One app-wide eBay call that belongs to no seller, counted before it is sent (invariant 16) as
-- app.ebay_budget_reserve does for an account's calls, at the limit of urgent work (95%).
CREATE FUNCTION app.ebay_app_call_reserve(p_api text, p_day date, p_cap bigint, p_now timestamptz)
  RETURNS boolean
  LANGUAGE plpgsql SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  INSERT INTO app.ebay_budget_daily AS b (api, day, calls, cap, updated_at)
    VALUES (p_api, p_day, 0, p_cap, p_now) ON CONFLICT (api, day) DO NOTHING;
  UPDATE app.ebay_budget_daily b SET calls = b.calls + 1, updated_at = p_now
   WHERE b.api = p_api AND b.day = p_day AND (b.calls + 1) * 100 <= b.cap * 95;
  RETURN FOUND;
END
$$;

-- The request the worker has to do, if there is one.
CREATE FUNCTION app.ebay_signing_key_waiting() RETURNS uuid
  LANGUAGE sql STABLE SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $$
  SELECT id FROM app.ebay_signing_key_requests WHERE state = 'waiting'
$$;

-- Whether there is a key eBay still takes, for the Finance tab: no date and no key.
CREATE FUNCTION app.ebay_signing_key_ready(p_now timestamptz) RETURNS boolean
  LANGUAGE sql STABLE SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $$
  SELECT EXISTS (SELECT 1 FROM app.app_secrets s
                  WHERE s.name = 'ebay.signing_key' AND s.slot = 'current' AND s.expires_at > p_now)
$$;

-- The worker seals the new key: as `current` when there is none, else as `next` until an admin makes
-- it current. Only for a request that waits, so nothing else can put a key here.
CREATE FUNCTION app.ebay_signing_key_made(p_id uuid, p_ciphertext bytea, p_key_version bigint,
                                          p_expires_at timestamptz, p_now timestamptz)
  RETURNS boolean
  LANGUAGE plpgsql SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  asked_by uuid;
  into_slot text;
BEGIN
  UPDATE app.ebay_signing_key_requests r SET state = 'made', finished_at = p_now
   WHERE r.id = p_id AND r.state = 'waiting' RETURNING r.requested_by INTO asked_by;
  IF asked_by IS NULL THEN RETURN false; END IF;
  into_slot := CASE WHEN EXISTS (SELECT 1 FROM app.app_secrets s
                                  WHERE s.name = 'ebay.signing_key' AND s.slot = 'current')
                    THEN 'next' ELSE 'current' END;
  INSERT INTO app.app_secrets (name, slot, ciphertext, key_version, set_at, set_by, expires_at)
    VALUES ('ebay.signing_key', into_slot, p_ciphertext, p_key_version, p_now, asked_by, p_expires_at)
  ON CONFLICT (name, slot) DO UPDATE
    SET ciphertext = excluded.ciphertext, key_version = excluded.key_version,
        set_at = excluded.set_at, set_by = excluded.set_by, expires_at = excluded.expires_at;
  INSERT INTO app.platform_audit_events (occurred_at, user_id, action, params)
    VALUES (p_now, asked_by, 'ebay_signing_key.made',
            jsonb_build_object('request_id', p_id, 'slot', into_slot));
  RETURN true;
END
$$;

CREATE FUNCTION app.ebay_signing_key_failed(p_id uuid, p_code text, p_now timestamptz) RETURNS void
  LANGUAGE sql SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $$
  UPDATE app.ebay_signing_key_requests SET state = 'failed', finished_at = p_now, error_code = p_code
   WHERE id = p_id AND state = 'waiting'
$$;

-- A person can set every app secret but this one: only the worker has it (ADR-108 5).
CREATE OR REPLACE FUNCTION app.app_secret_put(p_user uuid, p_name text, p_slot text,
                                              p_ciphertext bytea, p_key_version bigint,
                                              p_now timestamptz, p_ip inet)
  RETURNS void
  LANGUAGE plpgsql SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  PERFORM app.console_require(p_user);
  IF p_name = 'ebay.signing_key' THEN
    RAISE EXCEPTION 'only the worker makes the eBay signing key' USING ERRCODE = '42501';
  END IF;
  INSERT INTO app.app_secrets (name, slot, ciphertext, key_version, set_at, set_by)
    VALUES (p_name, p_slot, p_ciphertext, p_key_version, p_now, p_user)
  ON CONFLICT (name, slot) DO UPDATE
    SET ciphertext = excluded.ciphertext, key_version = excluded.key_version,
        set_at = excluded.set_at, set_by = excluded.set_by;
  INSERT INTO app.platform_audit_events (occurred_at, user_id, action, params, ip)
    VALUES (p_now, p_user, 'app_secret.set', jsonb_build_object('name', p_name, 'slot', p_slot),
            p_ip);
END
$$;

-- Web can see that there is a signing key and since when, but only the worker gets the sealed key.
CREATE OR REPLACE FUNCTION app.app_secret_read(p_name text, p_slot text)
  RETURNS TABLE (ciphertext bytea, key_version bigint, set_at timestamptz)
  LANGUAGE sql STABLE SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $$
  SELECT CASE WHEN p_name <> 'ebay.signing_key' OR pg_has_role(session_user, 'ob_worker', 'MEMBER')
              THEN s.ciphertext END,
         s.key_version, s.set_at
    FROM app.app_secrets s
   WHERE s.name = p_name AND s.slot = p_slot
$$;

REVOKE ALL ON FUNCTION
  app.ebay_signing_key_request(uuid, uuid, timestamptz, inet),
  app.ebay_signing_key_status(uuid),
  app.ebay_signing_key_ready(timestamptz),
  app.ebay_app_call_reserve(text, date, bigint, timestamptz),
  app.ebay_signing_key_waiting(),
  app.ebay_signing_key_made(uuid, bytea, bigint, timestamptz, timestamptz),
  app.ebay_signing_key_failed(uuid, text, timestamptz)
  FROM PUBLIC;
GRANT EXECUTE ON FUNCTION
  app.ebay_signing_key_request(uuid, uuid, timestamptz, inet),
  app.ebay_signing_key_status(uuid),
  app.ebay_signing_key_ready(timestamptz)
  TO ob_auth;
GRANT EXECUTE ON FUNCTION
  app.ebay_app_call_reserve(text, date, bigint, timestamptz),
  app.ebay_signing_key_waiting(),
  app.ebay_signing_key_made(uuid, bytea, bigint, timestamptz, timestamptz),
  app.ebay_signing_key_failed(uuid, text, timestamptz)
  TO ob_worker;

-- ---- What a deletion keeps (PRD 7.3, ADR-112 10) ----------------------------------------------
-- 0096's function with two changes: the reading position goes; the fees, the payouts and the entered
-- invoice totals stay and are counted.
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
