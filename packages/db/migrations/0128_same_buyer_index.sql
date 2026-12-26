-- migrate: no-transaction
-- 0128 the same-buyer link's index (T-2104: SHP-9, DEL-1; ADR-047). Runs as ob_owner, outside a
-- transaction, one statement at a time. Idempotent; the runner rebuilds an index a failed run left
-- invalid, so a repeat is safe.

SET lock_timeout = '1s';
-- A CONCURRENTLY build waits for running transactions and scans the table twice: a wide limit.
SET statement_timeout = '15min';

-- Few orders carry the link: the deletion of a buyer record looks for those that name its order.
CREATE INDEX CONCURRENTLY IF NOT EXISTS orders_by_same_buyer
  ON app.orders (workspace_id, same_buyer_order_id) WHERE same_buyer_order_id IS NOT NULL;
