-- 0102 Finance II, the figures (T-1702: VQ-1 to VQ-4, PL-1 to PL-3, XP-2, FIN-5, ICT-5, ADR-112).
-- Runs as ob_owner. Expand only: new tables, one nullable column, and triggers that refuse nothing
-- until a VAT period is filed, which only this version can do.
--
-- * A filing freezes a period's figures (ADR-112 7). Filing, and a change of the VAT cycle, take the
--   company's finance lock alone; every write to a finance record takes it shared, in its trigger,
--   and looks for a filing after it has the lock. So no row can slip into a filed period.
-- * SQLSTATE OBF01: the record is in a filed period. OBF02: the filing itself is not possible.

SET LOCAL lock_timeout = '1s';
SET LOCAL statement_timeout = '30s';

-- ---- VAT cycles (VQ-1) -------------------------------------------------------------------------
-- When an admin confirmed companies.vat_period from the HMRC account. Null: highlight it.
ALTER TABLE app.companies ADD COLUMN vat_cycle_confirmed_at timestamptz;

-- The cycles a company had before the one it has now: each was in use up to and with `until_day`,
-- the last day that was filed when the cycle changed.
CREATE TABLE app.vat_cycles (
  workspace_id uuid NOT NULL REFERENCES app.workspaces (id),
  company_id uuid NOT NULL,
  until_day date NOT NULL,
  cycle text NOT NULL CHECK (cycle IN ('stagger_1', 'stagger_2', 'stagger_3', 'monthly')),
  created_at timestamptz NOT NULL,
  PRIMARY KEY (workspace_id, company_id, until_day),
  CONSTRAINT vat_cycles_company_fk FOREIGN KEY (workspace_id, company_id)
    REFERENCES app.companies (workspace_id, id)
);
ALTER TABLE app.vat_cycles ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.vat_cycles FORCE ROW LEVEL SECURITY;
CREATE POLICY vat_cycles_tenant ON app.vat_cycles
  USING (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid)
  WITH CHECK (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid);
CREATE POLICY vat_cycles_scope ON app.vat_cycles AS RESTRICTIVE TO ob_tenant_rw
  USING (company_id = ANY (coalesce(nullif(current_setting('app.company_ids', true), '')::uuid[],
                                    '{}'::uuid[])))
  WITH CHECK (company_id = ANY (coalesce(nullif(current_setting('app.company_ids', true), '')::uuid[],
                                    '{}'::uuid[])));

-- ---- Filed periods (VQ-3) ----------------------------------------------------------------------
-- One row per filing. Unlocking marks it and keeps it, so the rows of a period are its history.
CREATE TABLE app.vat_filings (
  workspace_id uuid NOT NULL REFERENCES app.workspaces (id),
  id uuid NOT NULL,
  company_id uuid NOT NULL,
  period_from date NOT NULL,
  period_to date NOT NULL,
  -- The settlement as it was filed: figures, accounts and checks. Pence, dates and IDs only.
  figures jsonb NOT NULL CHECK (jsonb_typeof(figures) = 'object'),
  figures_key text NOT NULL CHECK (figures_key ~ '^[0-9a-f]{64}$'),
  settlement_pence bigint NOT NULL,
  filed_at timestamptz NOT NULL,
  filed_by uuid NOT NULL REFERENCES app.users (id),
  unlocked_at timestamptz,
  unlocked_by uuid REFERENCES app.users (id),
  unlock_reason text CHECK (char_length(unlock_reason) BETWEEN 10 AND 500),
  PRIMARY KEY (workspace_id, id),
  CONSTRAINT vat_filings_order CHECK (period_from <= period_to),
  CONSTRAINT vat_filings_unlocked CHECK (
    num_nulls(unlocked_at, unlocked_by, unlock_reason) IN (0, 3)),
  CONSTRAINT vat_filings_company_fk FOREIGN KEY (workspace_id, company_id)
    REFERENCES app.companies (workspace_id, id)
);
CREATE UNIQUE INDEX vat_filings_one ON app.vat_filings (workspace_id, company_id, period_from)
  WHERE unlocked_at IS NULL;
CREATE INDEX vat_filings_period ON app.vat_filings (workspace_id, company_id, period_from, filed_at);
ALTER TABLE app.vat_filings ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.vat_filings FORCE ROW LEVEL SECURITY;
CREATE POLICY vat_filings_tenant ON app.vat_filings
  USING (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid)
  WITH CHECK (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid);
CREATE POLICY vat_filings_scope ON app.vat_filings AS RESTRICTIVE TO ob_tenant_rw
  USING (company_id = ANY (coalesce(nullif(current_setting('app.company_ids', true), '')::uuid[],
                                    '{}'::uuid[])))
  WITH CHECK (company_id = ANY (coalesce(nullif(current_setting('app.company_ids', true), '')::uuid[],
                                    '{}'::uuid[])));
REVOKE DELETE ON app.vat_filings FROM ob_tenant_rw;

-- The key of a company's finance lock.
CREATE FUNCTION app.finance_lock_key(p_company uuid) RETURNS bigint
  LANGUAGE sql IMMUTABLE
  SET search_path = pg_catalog, pg_temp
AS $$ SELECT hashtextextended('finance:' || p_company::text, 0) $$;

-- For filing, unlocking and a new cycle: waits for the finance writes under way, and lets no other
-- one start until this transaction ends. Read the figures in a later statement.
CREATE FUNCTION app.finance_lock(p_company uuid) RETURNS void
  LANGUAGE sql
  SET search_path = pg_catalog, pg_temp
AS $$ SELECT pg_advisory_xact_lock(app.finance_lock_key(p_company)) $$;

-- The first open day on or after p_day: the day itself, or the day after the filed periods it lies
-- in (VQ-3: a late item counts from there). Takes the lock shared first, so the answer holds until
-- this transaction ends. VOLATILE: each statement in it sees what was committed before it.
CREATE FUNCTION app.vat_open_day(p_company uuid, p_day date) RETURNS date
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  day date := p_day;
  filed_to date;
BEGIN
  PERFORM pg_advisory_xact_lock_shared(app.finance_lock_key(p_company));
  LOOP
    SELECT f.period_to INTO filed_to FROM app.vat_filings f
     WHERE f.workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid
       AND f.company_id = p_company AND f.unlocked_at IS NULL
       AND day BETWEEN f.period_from AND f.period_to;
    IF NOT FOUND THEN RETURN day; END IF;
    day := filed_to + 1;
  END LOOP;
END
$$;

-- Refuses a day in a filed period.
CREATE FUNCTION app.vat_require_open(p_company uuid, p_day date) RETURNS void
  LANGUAGE plpgsql VOLATILE
  SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF p_company IS NOT NULL AND p_day IS NOT NULL AND app.vat_open_day(p_company, p_day) <> p_day THEN
    RAISE EXCEPTION 'the VAT period of % is filed', p_day USING ERRCODE = 'OBF01';
  END IF;
END
$$;

-- A filing is written once and only unlocked; two never cover the same day.
CREATE FUNCTION app.vat_filings_guard() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  PERFORM app.finance_lock(NEW.company_id);
  IF TG_OP = 'UPDATE' THEN
    IF OLD.unlocked_at IS NOT NULL OR NEW.unlocked_at IS NULL
       OR (to_jsonb(NEW) - ARRAY['unlocked_at', 'unlocked_by', 'unlock_reason'])
          <> (to_jsonb(OLD) - ARRAY['unlocked_at', 'unlocked_by', 'unlock_reason']) THEN
      RAISE EXCEPTION 'a VAT filing never changes; it can only be unlocked, once'
        USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
  END IF;
  IF EXISTS (SELECT 1 FROM app.vat_filings f
              WHERE f.workspace_id = NEW.workspace_id AND f.company_id = NEW.company_id
                AND f.unlocked_at IS NULL
                AND f.period_from <= NEW.period_to AND f.period_to >= NEW.period_from) THEN
    RAISE EXCEPTION 'some of this period is filed already' USING ERRCODE = 'OBF02';
  END IF;
  RETURN NEW;
END
$$;
CREATE TRIGGER vat_filings_guard BEFORE INSERT OR UPDATE ON app.vat_filings
  FOR EACH ROW EXECUTE FUNCTION app.vat_filings_guard();

-- ---- Nothing in a filed period changes (VQ-3) --------------------------------------------------
-- For a table with company_id. The first argument names its day; the second the columns that are no
-- part of the record and may change: a generated column too, as it has no value yet in a BEFORE
-- trigger. What the 6-year purge deletes may go.
CREATE FUNCTION app.finance_period_guard() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  was jsonb;
  becomes jsonb;
  apart text[] := string_to_array(coalesce(TG_ARGV[1], ''), ',');
BEGIN
  IF TG_OP <> 'INSERT' THEN was := to_jsonb(OLD); END IF;
  IF TG_OP <> 'DELETE' THEN becomes := to_jsonb(NEW); END IF;
  IF TG_OP = 'UPDATE' AND (was - apart) = (becomes - apart) THEN RETURN NEW; END IF;
  IF TG_OP = 'DELETE'
     AND (was ->> 'delete_after')::date <= (now() AT TIME ZONE 'Europe/London')::date THEN
    RETURN OLD;
  END IF;
  PERFORM app.vat_require_open((was ->> 'company_id')::uuid, (was ->> TG_ARGV[0])::date);
  PERFORM app.vat_require_open((becomes ->> 'company_id')::uuid, (becomes ->> TG_ARGV[0])::date);
  RETURN CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
END
$$;
CREATE TRIGGER vat_ledger_period BEFORE INSERT OR UPDATE OR DELETE ON app.vat_ledger
  FOR EACH ROW EXECUTE FUNCTION app.finance_period_guard('period_date');
CREATE TRIGGER channel_entries_period BEFORE INSERT OR UPDATE OR DELETE ON app.channel_entries
  FOR EACH ROW EXECUTE FUNCTION app.finance_period_guard('period_date', 'payout_ref');
CREATE TRIGGER expenses_period BEFORE INSERT OR UPDATE OR DELETE ON app.expenses
  FOR EACH ROW EXECUTE FUNCTION app.finance_period_guard('invoice_date', 'last_reminder_on,delete_after');

-- An expense's files are part of it. One that goes with its expense, whose 6 years are over, or whose
-- file is gone already (an infected one is never kept, EXP-6), may.
CREATE FUNCTION app.expense_attachments_period() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  company uuid;
  day date;
BEGIN
  IF TG_OP = 'DELETE' AND NOT EXISTS (SELECT 1 FROM app.files f
       WHERE f.workspace_id = OLD.workspace_id AND f.id = OLD.file_id) THEN
    RETURN OLD;
  END IF;
  SELECT e.company_id, e.invoice_date INTO company, day FROM app.expenses e
   WHERE e.workspace_id = CASE WHEN TG_OP = 'DELETE' THEN OLD.workspace_id ELSE NEW.workspace_id END
     AND e.id = CASE WHEN TG_OP = 'DELETE' THEN OLD.expense_id ELSE NEW.expense_id END
     AND (TG_OP = 'INSERT' OR e.delete_after > (now() AT TIME ZONE 'Europe/London')::date);
  PERFORM app.vat_require_open(company, day);
  RETURN CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
END
$$;
CREATE TRIGGER expense_attachments_period BEFORE INSERT OR DELETE ON app.expense_attachments
  FOR EACH ROW EXECUTE FUNCTION app.expense_attachments_period();

-- A posted transfer counts for both companies. A draft counts nowhere, so it may have any date.
CREATE FUNCTION app.intercompany_transfers_period() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND OLD.state = 'posted' THEN
    PERFORM app.vat_require_open(OLD.from_company_id, OLD.transfer_date);
    PERFORM app.vat_require_open(OLD.to_company_id, OLD.transfer_date);
  END IF;
  IF NEW.state = 'posted' THEN
    PERFORM app.vat_require_open(NEW.from_company_id, NEW.transfer_date);
    PERFORM app.vat_require_open(NEW.to_company_id, NEW.transfer_date);
  END IF;
  RETURN NEW;
END
$$;
CREATE TRIGGER intercompany_transfers_period BEFORE INSERT OR UPDATE ON app.intercompany_transfers
  FOR EACH ROW EXECUTE FUNCTION app.intercompany_transfers_period();

-- An invoice total counts on the last day of its month. When one comes or goes, the fees of that
-- month that were late change what counts in their own, later periods: those must be open too.
CREATE FUNCTION app.channel_invoice_vat_period() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  r app.channel_invoice_vat;
  late date;
BEGIN
  r := CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
  PERFORM app.vat_require_open(r.company_id, (r.month + interval '1 month' - interval '1 day')::date);
  IF TG_OP <> 'UPDATE' THEN
    FOR late IN
      SELECT DISTINCT e.period_date FROM app.channel_entries e
       WHERE e.workspace_id = r.workspace_id AND e.channel_account_id = r.channel_account_id
         AND e.company_id = r.company_id AND e.kind = 'fee' AND e.period_date <> e.posted_on
         AND e.posted_on >= r.month AND e.posted_on < r.month + interval '1 month'
    LOOP
      PERFORM app.vat_require_open(r.company_id, late);
    END LOOP;
  END IF;
  RETURN CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
END
$$;
CREATE TRIGGER channel_invoice_vat_period BEFORE INSERT OR UPDATE OR DELETE ON app.channel_invoice_vat
  FOR EACH ROW EXECUTE FUNCTION app.channel_invoice_vat_period();

-- ---- Who accounts for the VAT on an account's sales (FIN-5) ------------------------------------
-- From `from_day` on, by the order's tax point. No row: the seller does.
CREATE TABLE app.channel_vat_settings (
  workspace_id uuid NOT NULL REFERENCES app.workspaces (id),
  channel_account_id uuid NOT NULL,
  from_day date NOT NULL,
  accounting text NOT NULL
    CHECK (accounting IN ('seller_accounts_for_vat', 'marketplace_accounts_for_vat')),
  created_at timestamptz NOT NULL,
  PRIMARY KEY (workspace_id, channel_account_id, from_day),
  CONSTRAINT channel_vat_settings_account_fk FOREIGN KEY (workspace_id, channel_account_id)
    REFERENCES app.channel_accounts (workspace_id, id)
);
ALTER TABLE app.channel_vat_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.channel_vat_settings FORCE ROW LEVEL SECURITY;
CREATE POLICY channel_vat_settings_tenant ON app.channel_vat_settings
  USING (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid)
  WITH CHECK (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid);

-- It says what every sale from that day on is, so no period from that day on may be filed.
CREATE FUNCTION app.channel_vat_settings_period() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  r app.channel_vat_settings;
  company uuid;
BEGIN
  IF TG_OP = 'UPDATE' THEN
    RAISE EXCEPTION 'a VAT setting of an account is replaced, never changed' USING ERRCODE = '23514';
  END IF;
  r := CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
  SELECT a.company_id INTO company FROM app.channel_accounts a
   WHERE a.workspace_id = r.workspace_id AND a.id = r.channel_account_id;
  PERFORM pg_advisory_xact_lock_shared(app.finance_lock_key(company));
  PERFORM 1 FROM app.vat_filings f
    WHERE f.workspace_id = r.workspace_id AND f.company_id = company
      AND f.unlocked_at IS NULL AND f.period_to >= r.from_day;
  IF FOUND THEN
    RAISE EXCEPTION 'a VAT period from % on is filed', r.from_day USING ERRCODE = 'OBF01';
  END IF;
  RETURN r;
END
$$;
CREATE TRIGGER channel_vat_settings_period BEFORE INSERT OR UPDATE OR DELETE
  ON app.channel_vat_settings
  FOR EACH ROW EXECUTE FUNCTION app.channel_vat_settings_period();

-- ---- Settings of the workspace (PL-2, ICT-5, XP-2) ---------------------------------------------
-- No row: the defaults below.
CREATE TABLE app.finance_settings (
  workspace_id uuid PRIMARY KEY REFERENCES app.workspaces (id),
  cost_basis text NOT NULL DEFAULT 'cogs' CHECK (cost_basis IN ('cogs', 'purchases')),
  stock_recharge_suggestions boolean NOT NULL DEFAULT true,
  xero_journals boolean NOT NULL DEFAULT false,
  updated_at timestamptz NOT NULL
);
ALTER TABLE app.finance_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.finance_settings FORCE ROW LEVEL SECURITY;
CREATE POLICY finance_settings_tenant ON app.finance_settings
  USING (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid)
  WITH CHECK (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid);
REVOKE DELETE ON app.finance_settings FROM ob_tenant_rw;

-- XP-2: a company's account code for a line of the journals, or for an expense category.
CREATE TABLE app.xero_accounts (
  workspace_id uuid NOT NULL REFERENCES app.workspaces (id),
  id uuid NOT NULL,
  company_id uuid NOT NULL,
  line text CHECK (line ~ '^[a-z_]{1,40}$'),
  category_id uuid,
  code text NOT NULL CHECK (code ~ '^[A-Za-z0-9.-]{1,10}$'),
  updated_at timestamptz NOT NULL,
  PRIMARY KEY (workspace_id, id),
  CONSTRAINT xero_accounts_one UNIQUE NULLS NOT DISTINCT
    (workspace_id, company_id, line, category_id),
  CONSTRAINT xero_accounts_for CHECK (num_nonnulls(line, category_id) = 1),
  CONSTRAINT xero_accounts_company_fk FOREIGN KEY (workspace_id, company_id)
    REFERENCES app.companies (workspace_id, id),
  CONSTRAINT xero_accounts_category_fk FOREIGN KEY (workspace_id, category_id)
    REFERENCES app.expense_categories (workspace_id, id)
);
ALTER TABLE app.xero_accounts ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.xero_accounts FORCE ROW LEVEL SECURITY;
CREATE POLICY xero_accounts_tenant ON app.xero_accounts
  USING (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid)
  WITH CHECK (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid);
CREATE POLICY xero_accounts_scope ON app.xero_accounts AS RESTRICTIVE TO ob_tenant_rw
  USING (company_id = ANY (coalesce(nullif(current_setting('app.company_ids', true), '')::uuid[],
                                    '{}'::uuid[])))
  WITH CHECK (company_id = ANY (coalesce(nullif(current_setting('app.company_ids', true), '')::uuid[],
                                    '{}'::uuid[])));

-- ---- A company's own side of the transfers -----------------------------------------------------
-- A user with one of the two companies does not see the transfer (ADR-112 6), but its amount is in
-- that company's P&L and VAT. This gives those figures only: no text, and not the other company.
CREATE FUNCTION app.transfer_figures(p_from date, p_to date)
  RETURNS TABLE (transfer_id uuid, company_id uuid, side text, type text, number bigint,
                 transfer_date date, net_pence bigint, vat_pence bigint)
  LANGUAGE sql STABLE SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $$
  SELECT t.id, c.company_id, c.side, t.type, t.number, t.transfer_date, t.net_pence, t.vat_pence
    FROM app.intercompany_transfers t
    CROSS JOIN LATERAL (VALUES (t.from_company_id, 'from'), (t.to_company_id, 'to'))
      AS c (company_id, side)
   WHERE t.workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid
     AND t.state = 'posted' AND t.transfer_date BETWEEN p_from AND p_to
     AND c.company_id = ANY (coalesce(nullif(current_setting('app.company_ids', true), '')::uuid[],
                                      '{}'::uuid[]))
$$;

REVOKE ALL ON FUNCTION
  app.finance_lock_key(uuid),
  app.finance_lock(uuid),
  app.vat_open_day(uuid, date),
  app.vat_require_open(uuid, date),
  app.vat_filings_guard(),
  app.finance_period_guard(),
  app.expense_attachments_period(),
  app.intercompany_transfers_period(),
  app.channel_invoice_vat_period(),
  app.channel_vat_settings_period(),
  app.transfer_figures(date, date)
  FROM PUBLIC;
GRANT EXECUTE ON FUNCTION
  app.finance_lock_key(uuid),
  app.finance_lock(uuid),
  app.vat_open_day(uuid, date),
  app.transfer_figures(date, date)
  TO ob_tenant_rw;
