-- 0083 a write the provider is still working on (T-1801: INV-8, ADR-104 4). Runs as ob_owner.
-- Expand only: one nullable column.
--
-- More than 20 Amazon stock levels at once go as one JSON_LISTINGS_FEED, which Amazon processes
-- over some minutes. The write stays pending and keeps here what the attempt that sent the feed
-- learned (its feed ID; IDs only, invariant 7a); a later attempt reads the outcome with it, and the
-- write settles with a result per SKU. A write with progress is never changed or cancelled by the
-- stock engine: Amazon has it already.

SET LOCAL lock_timeout = '1s';
SET LOCAL statement_timeout = '30s';

ALTER TABLE app.outbound_writes ADD COLUMN progress jsonb
  CHECK (progress IS NULL OR jsonb_typeof(progress) = 'object');
