-- 0106 What a filed bill still allows, and the carrier-invoice mark (T-1703: VQ-3, PL-2, ADR-115).
-- Runs as ob_owner. Expand only: two columns with a constant default, and guards that refuse less
-- than before, but for one: a file can no longer move from a filed bill to another one.

SET LOCAL lock_timeout = '1s';
SET LOCAL statement_timeout = '30s';

-- The carrier's own invoice for labels bought in OmniBridge: its VAT counts, its cost does not, as
-- the price of each label is in the P&L already.
ALTER TABLE app.expenses ADD COLUMN carrier_invoice boolean NOT NULL DEFAULT false;
ALTER TABLE app.recurring_expenses ADD COLUMN carrier_invoice boolean NOT NULL DEFAULT false;

-- VQ-3: being paid, and a note, change no VAT figure. Every other column of a filed bill stays.
CREATE OR REPLACE TRIGGER expenses_period BEFORE INSERT OR UPDATE OR DELETE ON app.expenses
  FOR EACH ROW EXECUTE FUNCTION app.finance_period_guard('invoice_date',
    'last_reminder_on,delete_after,status,paid_date,notes,updated_at');

-- A filed bill takes another file and gives none away: a file is the proof behind the return. One
-- that goes with its expense, whose 6 years are over, or whose file is gone already (an infected one
-- is never kept, EXP-6), may.
CREATE OR REPLACE FUNCTION app.expense_attachments_period() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  company uuid;
  day date;
BEGIN
  IF TG_OP = 'INSERT' THEN RETURN NEW; END IF;
  IF TG_OP = 'DELETE' AND NOT EXISTS (SELECT 1 FROM app.files f
       WHERE f.workspace_id = OLD.workspace_id AND f.id = OLD.file_id) THEN
    RETURN OLD;
  END IF;
  SELECT e.company_id, e.invoice_date INTO company, day FROM app.expenses e
   WHERE e.workspace_id = OLD.workspace_id AND e.id = OLD.expense_id
     AND e.delete_after > (now() AT TIME ZONE 'Europe/London')::date;
  PERFORM app.vat_require_open(company, day);
  RETURN CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
END
$$;
CREATE OR REPLACE TRIGGER expense_attachments_period BEFORE UPDATE OR DELETE ON app.expense_attachments
  FOR EACH ROW EXECUTE FUNCTION app.expense_attachments_period();
