-- 0130 validates 0129's NOT VALID rules (T-2105). Runs as ob_owner.
SET LOCAL lock_timeout = '1s';
SET LOCAL statement_timeout = '60s';

ALTER TABLE app.orders VALIDATE CONSTRAINT orders_delivery_service_check;
ALTER TABLE app.orders VALIDATE CONSTRAINT orders_delivery_level_check;
