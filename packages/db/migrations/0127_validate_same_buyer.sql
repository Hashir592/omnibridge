-- 0127 validates 0126's NOT VALID rule (T-2104). Runs as ob_owner.
SET LOCAL lock_timeout = '1s';
SET LOCAL statement_timeout = '60s';

ALTER TABLE app.orders VALIDATE CONSTRAINT orders_same_buyer_fk;
