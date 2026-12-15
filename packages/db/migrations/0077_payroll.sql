-- 0077 Finance I: employees and payroll records (T-1601: PAY-1 to PAY-6, USR-10, ADR-102). Runs as
-- ob_owner. New tables only.
--
-- PAY-3: there is no column for a National Insurance number, bank details, home address, date of
-- birth or phone, and none may be added. USR-10: an employee has no link to app.users. Both tables
-- are company-scoped (PAY-5), for the web app and the worker alike (ob_tenant_rw, ADR-051).

SET LOCAL lock_timeout = '1s';
SET LOCAL statement_timeout = '30s';

-- ---- Employees (PAY-1) -------------------------------------------------------------------------
CREATE TABLE app.employees (
  workspace_id uuid NOT NULL REFERENCES app.workspaces (id),
  id uuid NOT NULL,
  company_id uuid NOT NULL,
  name text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 200),
  reference text NOT NULL CHECK (char_length(reference) BETWEEN 1 AND 50),
  role text NOT NULL CHECK (char_length(role) BETWEEN 1 AND 100),
  work_mode text NOT NULL CHECK (work_mode IN ('remote', 'onsite')),
  start_date date NOT NULL,
  end_date date,
  active boolean NOT NULL,
  created_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL,
  PRIMARY KEY (workspace_id, id),
  CONSTRAINT employees_company UNIQUE (workspace_id, company_id, id),
  CONSTRAINT employees_dates CHECK (end_date IS NULL OR end_date >= start_date),
  CONSTRAINT employees_company_fk FOREIGN KEY (workspace_id, company_id)
    REFERENCES app.companies (workspace_id, id)
);
-- A reference is unique in its company only: across companies it would tell a user of one that the
-- other has it (PERM-3).
CREATE UNIQUE INDEX employees_reference
  ON app.employees (workspace_id, company_id, lower(reference));
ALTER TABLE app.employees ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.employees FORCE ROW LEVEL SECURITY;
CREATE POLICY employees_tenant ON app.employees
  USING (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid)
  WITH CHECK (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid);
CREATE POLICY employees_scope ON app.employees AS RESTRICTIVE TO ob_tenant_rw
  USING (company_id = ANY (coalesce(nullif(current_setting('app.company_ids', true), '')::uuid[],
                                    '{}'::uuid[])))
  WITH CHECK (company_id = ANY (coalesce(nullif(current_setting('app.company_ids', true), '')::uuid[],
                                         '{}'::uuid[])));

-- ---- Payroll records (PAY-2, PAY-4, PAY-6) -----------------------------------------------------
CREATE TABLE app.payroll_records (
  workspace_id uuid NOT NULL REFERENCES app.workspaces (id),
  id uuid NOT NULL,
  company_id uuid NOT NULL,
  employee_id uuid NOT NULL,
  -- The first day of the month.
  month date NOT NULL CHECK (extract(day FROM month) = 1),
  payment_date date NOT NULL,
  total_cost_pence bigint NOT NULL CHECK (total_cost_pence >= 0),
  net_paid_pence bigint NOT NULL CHECK (net_paid_pence >= 0),
  provider_reference text CHECK (char_length(provider_reference) BETWEEN 1 AND 100),
  -- PRD 7.3: kept 6 years from the end of the month, then deleted by the daily purge.
  delete_after date NOT NULL
    GENERATED ALWAYS AS ((month + interval '6 years 1 month')::date) STORED,
  created_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL,
  PRIMARY KEY (workspace_id, id),
  CONSTRAINT payroll_records_month UNIQUE (workspace_id, employee_id, month),
  CONSTRAINT payroll_records_net CHECK (net_paid_pence <= total_cost_pence),
  CONSTRAINT payroll_records_company_fk FOREIGN KEY (workspace_id, company_id)
    REFERENCES app.companies (workspace_id, id),
  -- The company is the employee's own (PAY-4). Nothing cascades: an employee with payroll cannot
  -- change company, so past costs stay with the company that paid them.
  CONSTRAINT payroll_records_employee_fk FOREIGN KEY (workspace_id, company_id, employee_id)
    REFERENCES app.employees (workspace_id, company_id, id)
);
CREATE INDEX payroll_records_list ON app.payroll_records (workspace_id, month DESC, id);
CREATE INDEX payroll_records_employee
  ON app.payroll_records (workspace_id, company_id, employee_id);
CREATE INDEX payroll_records_purge ON app.payroll_records (workspace_id, delete_after);
ALTER TABLE app.payroll_records ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.payroll_records FORCE ROW LEVEL SECURITY;
CREATE POLICY payroll_records_tenant ON app.payroll_records
  USING (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid)
  WITH CHECK (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid);
CREATE POLICY payroll_records_scope ON app.payroll_records AS RESTRICTIVE TO ob_tenant_rw
  USING (company_id = ANY (coalesce(nullif(current_setting('app.company_ids', true), '')::uuid[],
                                    '{}'::uuid[])))
  WITH CHECK (company_id = ANY (coalesce(nullif(current_setting('app.company_ids', true), '')::uuid[],
                                         '{}'::uuid[])));
