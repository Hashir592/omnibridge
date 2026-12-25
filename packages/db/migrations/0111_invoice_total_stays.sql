-- 0111 an invoice total stays where it was entered (F-M17-T1702-01: VQ-3, AT-17). Runs as ob_owner.
-- Expand only. The app adds a total, changes its amount or deletes it, and
-- app.channel_invoice_vat_period() (0102) refuses each of these in a filed period. That trigger
-- checks the new row of an UPDATE, so a plain statement could still move a total out of a filed
-- month or company. A total has no reason to move, so every move is refused.

SET LOCAL lock_timeout = '1s';
SET LOCAL statement_timeout = '30s';

CREATE FUNCTION app.channel_invoice_vat_stays() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  RAISE EXCEPTION 'an invoice total never moves; delete it and enter it again'
    USING ERRCODE = 'check_violation';
END
$$;
REVOKE ALL ON FUNCTION app.channel_invoice_vat_stays() FROM PUBLIC;

-- Named to run before channel_invoice_vat_period. An upsert that writes the same key is no move.
CREATE TRIGGER channel_invoice_vat_a_stays BEFORE UPDATE ON app.channel_invoice_vat
  FOR EACH ROW
  WHEN ((OLD.workspace_id, OLD.channel_account_id, OLD.month, OLD.company_id)
        IS DISTINCT FROM (NEW.workspace_id, NEW.channel_account_id, NEW.month, NEW.company_id))
  EXECUTE FUNCTION app.channel_invoice_vat_stays();
