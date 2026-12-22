-- migrate: no-transaction
-- 0086 the indexes a listing or an outbound write needs to be deleted (T-1804, AMZ-13; ADR-047):
-- each foreign key that points at one is checked by them. Runs as ob_owner, outside a transaction,
-- one statement at a time. The statements are idempotent, and the runner rebuilds an index a
-- failed run left invalid, so a repeat is safe.

SET lock_timeout = '1s';
-- A CONCURRENTLY build waits for running transactions and scans the table twice: a wide limit.
SET statement_timeout = '15min';

CREATE INDEX CONCURRENTLY IF NOT EXISTS order_lines_listing
  ON app.order_lines (workspace_id, listing_id) WHERE listing_id IS NOT NULL;
CREATE INDEX CONCURRENTLY IF NOT EXISTS stock_movements_listing
  ON app.stock_movements (workspace_id, listing_id) WHERE listing_id IS NOT NULL;
CREATE INDEX CONCURRENTLY IF NOT EXISTS stock_reconciliations_listing
  ON app.stock_reconciliations (workspace_id, listing_id);
CREATE INDEX CONCURRENTLY IF NOT EXISTS movement_pushes_write
  ON app.movement_pushes (workspace_id, outbound_write_id);
