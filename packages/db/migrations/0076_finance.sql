-- 0076 Finance I: expenses, suppliers, categories, attachments and recurring templates (T-1601:
-- EXP-1 to EXP-6, REC-1 to REC-3, ADR-102). Runs as ob_owner. New tables only.
--
-- Expenses, attachments and templates are company-scoped (ARCHITECTURE 6.1); suppliers and
-- categories are shared by the workspace. Money is bigint pence and gross = net + VAT exactly
-- (FIN-1, invariant 12). No column is meant for buyer details (FIN-4). A supplier's bank details
-- are ciphertext under the workspace's data key (EXP-3). The company policies name ob_tenant_rw, so
-- they bind the web app and the worker alike (ADR-051).

SET LOCAL lock_timeout = '1s';
SET LOCAL statement_timeout = '30s';

-- ---- Categories (EXP-2) ------------------------------------------------------------------------
CREATE TABLE app.expense_categories (
  workspace_id uuid NOT NULL REFERENCES app.workspaces (id),
  id uuid NOT NULL,
  name text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 200),
  -- The name in lower case with single spaces, so a name is stored once however it is typed.
  name_key text NOT NULL CHECK (char_length(name_key) BETWEEN 1 AND 400),
  -- Payroll and Intercompany: never chosen for an expense.
  system_kind text CHECK (system_kind IN ('payroll', 'intercompany')),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, id),
  CONSTRAINT expense_categories_name UNIQUE (workspace_id, name_key),
  CONSTRAINT expense_categories_system UNIQUE (workspace_id, system_kind)
);
ALTER TABLE app.expense_categories ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.expense_categories FORCE ROW LEVEL SECURITY;
CREATE POLICY expense_categories_tenant ON app.expense_categories
  USING (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid)
  WITH CHECK (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid);
REVOKE DELETE ON app.expense_categories FROM ob_tenant_rw;

-- ---- Suppliers (EXP-2, EXP-3) ------------------------------------------------------------------
CREATE TABLE app.suppliers (
  workspace_id uuid NOT NULL REFERENCES app.workspaces (id),
  id uuid NOT NULL,
  name text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 200),
  name_key text NOT NULL CHECK (char_length(name_key) BETWEEN 1 AND 400),
  vat_number text CHECK (char_length(vat_number) BETWEEN 2 AND 20),
  -- AES-256-GCM under the workspace data key `bank_key_version`, bound to this row.
  bank_details bytea,
  bank_key_version bigint,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, id),
  CONSTRAINT suppliers_name UNIQUE (workspace_id, name_key),
  CONSTRAINT suppliers_bank CHECK ((bank_details IS NULL) = (bank_key_version IS NULL)),
  CONSTRAINT suppliers_data_key_fk FOREIGN KEY (workspace_id, bank_key_version)
    REFERENCES app.data_keys (workspace_id, version)
);
ALTER TABLE app.suppliers ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.suppliers FORCE ROW LEVEL SECURITY;
CREATE POLICY suppliers_tenant ON app.suppliers
  USING (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid)
  WITH CHECK (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid);
REVOKE DELETE ON app.suppliers FROM ob_tenant_rw;

-- ---- Recurring templates (REC-1 to REC-3) ------------------------------------------------------
CREATE TABLE app.recurring_expenses (
  workspace_id uuid NOT NULL REFERENCES app.workspaces (id),
  id uuid NOT NULL,
  company_id uuid NOT NULL,
  supplier_id uuid NOT NULL,
  category_id uuid NOT NULL,
  basis text NOT NULL CHECK (basis IN ('inclusive', 'exclusive')),
  net_pence bigint NOT NULL CHECK (net_pence >= 0),
  vat_pence bigint NOT NULL CHECK (vat_pence >= 0),
  gross_pence bigint NOT NULL,
  vat_rate_bp integer NOT NULL CHECK (vat_rate_bp BETWEEN 0 AND 10000),
  vat_edited boolean NOT NULL,
  invoice_number text CHECK (char_length(invoice_number) BETWEEN 1 AND 100),
  supplier_vat_number text CHECK (char_length(supplier_vat_number) BETWEEN 2 AND 20),
  notes text CHECK (char_length(notes) BETWEEN 1 AND 2000),
  frequency text NOT NULL
    CHECK (frequency IN ('daily', 'weekly', 'monthly', 'quarterly', 'yearly')),
  start_date date NOT NULL,
  end_date date,
  due_after_days integer CHECK (due_after_days BETWEEN 0 AND 365),
  auto_paid boolean NOT NULL,
  -- The next day an entry is due; null once the template has ended.
  next_date date,
  paused_at timestamptz,
  ended_at timestamptz,
  created_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL,
  PRIMARY KEY (workspace_id, id),
  CONSTRAINT recurring_expenses_adds_up CHECK (gross_pence = net_pence + vat_pence),
  CONSTRAINT recurring_expenses_dates CHECK (end_date IS NULL OR end_date >= start_date),
  CONSTRAINT recurring_expenses_ended CHECK ((ended_at IS NULL) = (next_date IS NOT NULL)),
  CONSTRAINT recurring_expenses_company_fk FOREIGN KEY (workspace_id, company_id)
    REFERENCES app.companies (workspace_id, id),
  CONSTRAINT recurring_expenses_supplier_fk FOREIGN KEY (workspace_id, supplier_id)
    REFERENCES app.suppliers (workspace_id, id),
  CONSTRAINT recurring_expenses_category_fk FOREIGN KEY (workspace_id, category_id)
    REFERENCES app.expense_categories (workspace_id, id)
);
CREATE INDEX recurring_expenses_due ON app.recurring_expenses (workspace_id, next_date)
  WHERE next_date IS NOT NULL AND paused_at IS NULL;
ALTER TABLE app.recurring_expenses ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.recurring_expenses FORCE ROW LEVEL SECURITY;
CREATE POLICY recurring_expenses_tenant ON app.recurring_expenses
  USING (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid)
  WITH CHECK (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid);
CREATE POLICY recurring_expenses_scope ON app.recurring_expenses AS RESTRICTIVE TO ob_tenant_rw
  USING (company_id = ANY (coalesce(nullif(current_setting('app.company_ids', true), '')::uuid[],
                                    '{}'::uuid[])))
  WITH CHECK (company_id = ANY (coalesce(nullif(current_setting('app.company_ids', true), '')::uuid[],
                                         '{}'::uuid[])));
REVOKE DELETE ON app.recurring_expenses FROM ob_tenant_rw;

-- ---- Expenses (EXP-1, EXP-4, EXP-5) ------------------------------------------------------------
CREATE TABLE app.expenses (
  workspace_id uuid NOT NULL REFERENCES app.workspaces (id),
  id uuid NOT NULL,
  company_id uuid NOT NULL,
  supplier_id uuid NOT NULL,
  category_id uuid NOT NULL,
  invoice_date date NOT NULL,
  due_date date,
  -- How the amount was typed: with VAT (the gross stays as typed) or without it (the net does).
  basis text NOT NULL CHECK (basis IN ('inclusive', 'exclusive')),
  net_pence bigint NOT NULL CHECK (net_pence >= 0),
  vat_pence bigint NOT NULL CHECK (vat_pence >= 0),
  gross_pence bigint NOT NULL,
  vat_rate_bp integer NOT NULL CHECK (vat_rate_bp BETWEEN 0 AND 10000),
  vat_edited boolean NOT NULL,
  invoice_number text CHECK (char_length(invoice_number) BETWEEN 1 AND 100),
  supplier_vat_number text CHECK (char_length(supplier_vat_number) BETWEEN 2 AND 20),
  status text NOT NULL CHECK (status IN ('unpaid', 'paid')),
  paid_date date,
  notes text CHECK (char_length(notes) BETWEEN 1 AND 2000),
  -- REC-2: the template and the due day that made this entry. One entry per template and day.
  recurring_id uuid,
  occurrence_date date,
  -- EXP-5: the London day the last unpaid-bill reminder went out.
  last_reminder_on date,
  -- PRD 7.3: kept 6 years from the invoice date, then deleted by the daily purge.
  delete_after date NOT NULL GENERATED ALWAYS AS ((invoice_date + interval '6 years')::date) STORED,
  created_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL,
  PRIMARY KEY (workspace_id, id),
  CONSTRAINT expenses_company UNIQUE (workspace_id, company_id, id),
  CONSTRAINT expenses_occurrence UNIQUE (workspace_id, recurring_id, occurrence_date),
  CONSTRAINT expenses_adds_up CHECK (gross_pence = net_pence + vat_pence),
  CONSTRAINT expenses_paid CHECK ((status = 'paid') = (paid_date IS NOT NULL)),
  CONSTRAINT expenses_recurring CHECK ((recurring_id IS NULL) = (occurrence_date IS NULL)),
  CONSTRAINT expenses_company_fk FOREIGN KEY (workspace_id, company_id)
    REFERENCES app.companies (workspace_id, id),
  CONSTRAINT expenses_supplier_fk FOREIGN KEY (workspace_id, supplier_id)
    REFERENCES app.suppliers (workspace_id, id),
  CONSTRAINT expenses_category_fk FOREIGN KEY (workspace_id, category_id)
    REFERENCES app.expense_categories (workspace_id, id),
  CONSTRAINT expenses_recurring_fk FOREIGN KEY (workspace_id, recurring_id)
    REFERENCES app.recurring_expenses (workspace_id, id)
);
CREATE INDEX expenses_list ON app.expenses (workspace_id, invoice_date DESC, id);
CREATE INDEX expenses_supplier ON app.expenses (workspace_id, supplier_id);
CREATE INDEX expenses_category ON app.expenses (workspace_id, category_id);
CREATE INDEX expenses_unpaid ON app.expenses (workspace_id, due_date)
  WHERE status = 'unpaid' AND due_date IS NOT NULL;
CREATE INDEX expenses_purge ON app.expenses (workspace_id, delete_after);
ALTER TABLE app.expenses ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.expenses FORCE ROW LEVEL SECURITY;
CREATE POLICY expenses_tenant ON app.expenses
  USING (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid)
  WITH CHECK (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid);
-- EXP-4, PERM-3: a move needs the old company (USING) and the new one (WITH CHECK).
CREATE POLICY expenses_scope ON app.expenses AS RESTRICTIVE TO ob_tenant_rw
  USING (company_id = ANY (coalesce(nullif(current_setting('app.company_ids', true), '')::uuid[],
                                    '{}'::uuid[])))
  WITH CHECK (company_id = ANY (coalesce(nullif(current_setting('app.company_ids', true), '')::uuid[],
                                         '{}'::uuid[])));

-- ---- Attachments (EXP-6) -----------------------------------------------------------------------
-- The bytes are an app.files row: encrypted, scanned and purged there. The company always follows
-- the expense: the key to it carries the company and cascades a move.
CREATE TABLE app.expense_attachments (
  workspace_id uuid NOT NULL REFERENCES app.workspaces (id),
  id uuid NOT NULL,
  company_id uuid NOT NULL,
  expense_id uuid NOT NULL,
  file_id uuid NOT NULL,
  filename text NOT NULL CHECK (char_length(filename) BETWEEN 1 AND 200),
  uploaded_at timestamptz NOT NULL,
  PRIMARY KEY (workspace_id, id),
  CONSTRAINT expense_attachments_file UNIQUE (workspace_id, file_id),
  CONSTRAINT expense_attachments_expense_fk FOREIGN KEY (workspace_id, company_id, expense_id)
    REFERENCES app.expenses (workspace_id, company_id, id) ON UPDATE CASCADE ON DELETE CASCADE,
  CONSTRAINT expense_attachments_file_fk FOREIGN KEY (workspace_id, file_id)
    REFERENCES app.files (workspace_id, id) ON DELETE CASCADE
);
CREATE INDEX expense_attachments_expense ON app.expense_attachments (workspace_id, expense_id);
ALTER TABLE app.expense_attachments ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.expense_attachments FORCE ROW LEVEL SECURITY;
CREATE POLICY expense_attachments_tenant ON app.expense_attachments
  USING (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid)
  WITH CHECK (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid);
CREATE POLICY expense_attachments_scope ON app.expense_attachments AS RESTRICTIVE TO ob_tenant_rw
  USING (company_id = ANY (coalesce(nullif(current_setting('app.company_ids', true), '')::uuid[],
                                    '{}'::uuid[])))
  WITH CHECK (company_id = ANY (coalesce(nullif(current_setting('app.company_ids', true), '')::uuid[],
                                         '{}'::uuid[])));
