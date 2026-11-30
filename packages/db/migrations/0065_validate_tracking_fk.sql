-- 0065 validates the tracking key 0063 added NOT VALID (T-1202, TRK-1). Runs as ob_owner, in its
-- own transaction: VALIDATE takes no write lock, and every row was written by this release.

SET LOCAL lock_timeout = '1s';
SET LOCAL statement_timeout = '5min';

ALTER TABLE app.shipment_orders VALIDATE CONSTRAINT shipment_orders_tracking_fk;
