-- 0106 What a filed bill still allows, and the carrier-invoice mark (T-1703: VQ-3, PL-2, ADR-115).
-- Runs as ob_owner. Expand only: three columns, and guards that refuse less than before, but for
-- one: a file can no longer move from a filed bill to another one.

SET LOCAL lock_timeout = '1s';
SET LOCAL statement_timeout = '30s';

-- The carrier's own invoice for labels bought in OmniBridge: its VAT counts, its cost does not, as
-- the price of each label is in the P&L already.
ALTER TABLE app.expenses ADD COLUMN carrier_invoice boolean NOT NULL DEFAULT false;
ALTER TABLE app.recurring_expenses ADD COLUMN carrier_invoice boolean NOT NULL DEFAULT false;

-- INV-3, PL-2: the London day a refund's goods were put back in stock, when their cost leaves COGS.
-- Kept here because the stock movements go after 3 years and the P&L stays for 6. The database sets
-- it, so the app version before this one does too.
ALTER TABLE app.refunds ADD COLUMN returned_to_stock_on date;
-- Row-level security is forced, also for ob_owner: one workspace at a time.
DO $$
DECLARE
  w uuid;
BEGIN
  PERFORM set_config('app.platform_console', 'on', true);
  FOR w IN SELECT id FROM app.workspaces LOOP
    PERFORM set_config('app.workspace_id', w::text, true);
    UPDATE app.refunds f
       SET returned_to_stock_on = (
         SELECT (min(m.created_at) AT TIME ZONE 'Europe/London')::date
           FROM app.refund_lines rl
           JOIN app.stock_movements m
             ON m.workspace_id = rl.workspace_id AND m.source_kind = 'refund_line'
            AND m.source_id = rl.id::text AND m.kind = 'return'
          WHERE rl.workspace_id = f.workspace_id AND rl.refund_id = f.id)
     WHERE f.return_to_stock;
  END LOOP;
  PERFORM set_config('app.workspace_id', '', true);
  PERFORM set_config('app.platform_console', '', true);
END
$$;
CREATE FUNCTION app.refund_returned_on() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  NEW.returned_to_stock_on := coalesce(NEW.returned_to_stock_on,
                                       (now() AT TIME ZONE 'Europe/London')::date);
  RETURN NEW;
END
$$;
REVOKE ALL ON FUNCTION app.refund_returned_on() FROM PUBLIC;
CREATE TRIGGER refunds_returned_on BEFORE UPDATE OF return_to_stock ON app.refunds
  FOR EACH ROW WHEN (NEW.return_to_stock AND NOT OLD.return_to_stock)
  EXECUTE FUNCTION app.refund_returned_on();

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
