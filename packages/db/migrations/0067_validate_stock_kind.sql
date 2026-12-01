-- 0067 validates the movement kind rule 0063 added NOT VALID (T-1203, F-M12-end-07; INV-3). Runs as
-- ob_owner, in its own transaction: VALIDATE scans the change log under SHARE UPDATE EXCLUSIVE,
-- which blocks neither reads nor writes.

SET LOCAL lock_timeout = '1s';
SET LOCAL statement_timeout = '5min';

ALTER TABLE app.stock_movements VALIDATE CONSTRAINT stock_movements_kind;
