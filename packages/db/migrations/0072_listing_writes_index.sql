-- migrate: no-transaction
-- 0072 (T-1503, INV-8; ADR-047): one write may carry several listings once batching joins them,
-- so listing_writes is keyed by write and listing. This builds the unique index 0073 makes the
-- primary key. Runs as ob_owner, outside a transaction; the statement is idempotent, and the
-- runner rebuilds an index a failed run left invalid, so a repeat is safe.

SET lock_timeout = '1s';
SET statement_timeout = '15min';

CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS listing_writes_write_listing
  ON app.listing_writes (workspace_id, outbound_write_id, listing_id);
