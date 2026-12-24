-- migrate: no-transaction
-- 0108 the indexes of Sales & Profit (T-2001: CAP-7; ADR-047). Runs as ob_owner, outside a
-- transaction, one statement at a time. Each statement is idempotent, and the runner rebuilds an
-- index a failed run left invalid, so a repeat is safe.

SET lock_timeout = '1s';
-- A CONCURRENTLY build waits for running transactions and scans the table twice: a wide limit.
SET statement_timeout = '15min';

-- The rows of a period, by the day they count on.
CREATE INDEX CONCURRENTLY IF NOT EXISTS vat_ledger_tax_point
  ON app.vat_ledger (workspace_id, tax_point_date);
CREATE INDEX CONCURRENTLY IF NOT EXISTS orders_tax_point
  ON app.orders (workspace_id, tax_point_date);
