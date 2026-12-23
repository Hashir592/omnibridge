-- migrate: no-transaction
-- Indexes for what 0093 deletes of an account (T-1805, ADR-108): the shipments and label requests of
-- its orders and the pairs kept apart, and the eBay conversations that name one of its writes. Each is
-- built without blocking writes. The statements are idempotent, and the runner rebuilds an index a
-- failed run left invalid, so a repeat is safe.

SET lock_timeout = '1s';
-- A CONCURRENTLY build waits for running transactions and scans the table twice: a wide limit.
SET statement_timeout = '15min';

CREATE INDEX CONCURRENTLY IF NOT EXISTS shipments_group
  ON app.shipments (workspace_id, group_id) WHERE group_id IS NOT NULL;

CREATE INDEX CONCURRENTLY IF NOT EXISTS label_batch_items_order
  ON app.label_batch_items (workspace_id, order_id);

CREATE INDEX CONCURRENTLY IF NOT EXISTS order_group_exclusions_b
  ON app.order_group_exclusions (workspace_id, order_b);

CREATE INDEX CONCURRENTLY IF NOT EXISTS ebay_conversations_read_write
  ON app.ebay_conversations (workspace_id, read_write_id) WHERE read_write_id IS NOT NULL;

CREATE INDEX CONCURRENTLY IF NOT EXISTS ebay_conversations_archive_write
  ON app.ebay_conversations (workspace_id, archive_write_id) WHERE archive_write_id IS NOT NULL;
