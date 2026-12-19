-- 0084 the warnings of an Amazon account's deletion (T-1801: AMZ-13, AT-11, ADR-104 6). Runs as
-- ob_owner. Expand only: one nullable column.
--
-- A revoked or disconnected Amazon account's data goes on day 10, with warnings to its admins on
-- days 1, 5 and 9 (P-013). The hourly watch keeps here the last warning day it sent, so each goes
-- once; re-authorising clears it with the clock.

SET LOCAL lock_timeout = '1s';
SET LOCAL statement_timeout = '30s';

-- Only while a clock runs: set with it, and cleared with it.
ALTER TABLE app.amazon_accounts ADD COLUMN deletion_warned bigint
  CHECK (deletion_warned IS NULL OR (deletion_warned IN (1, 5, 9)
                                     AND deletion_started_at IS NOT NULL));
