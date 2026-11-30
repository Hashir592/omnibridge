-- migrate: no-transaction
-- 0064 the shipping desk's indexes (T-1202; ADR-047). Runs as
-- ob_owner, outside a transaction, one statement at a time. Each statement is idempotent, and the
-- runner rebuilds an index a failed run left invalid, so a repeat is safe.

SET lock_timeout = '1s';
-- A CONCURRENTLY build waits for running transactions and scans the table twice: a wide limit.
SET statement_timeout = '15min';

-- SHP-8: at most one live whole-order shipment per order; partial ones are checked line by line
-- under the order's row lock. The narrower rule goes on first, so the table is never without one.
CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS shipment_orders_one_live_whole
  ON app.shipment_orders (workspace_id, order_id) WHERE live AND line_ids IS NULL;
DROP INDEX CONCURRENTLY IF EXISTS app.shipment_orders_one_live;

-- TRK-1: one member per tracking push.
CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS shipment_orders_tracking
  ON app.shipment_orders (workspace_id, tracking_write_id) WHERE tracking_write_id IS NOT NULL;
-- The watch's work (TRK-2): live members whose push may still be unconfirmed.
CREATE INDEX CONCURRENTLY IF NOT EXISTS shipment_orders_watch
  ON app.shipment_orders (workspace_id, shipment_id)
  WHERE live AND alerted_at IS NULL AND tracking_write_id IS NOT NULL;

-- PRD 7.3: open orders not yet warned of, and the warned ones to resolve.
CREATE INDEX CONCURRENTLY IF NOT EXISTS orders_not_dispatched
  ON app.orders (workspace_id, placed_at)
  WHERE status IN ('pending_payment', 'awaiting_dispatch', 'label_created')
    AND overdue_noticed_at IS NULL;
CREATE INDEX CONCURRENTLY IF NOT EXISTS orders_overdue_noticed
  ON app.orders (workspace_id) WHERE overdue_noticed_at IS NOT NULL;
