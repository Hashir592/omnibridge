-- 0129 the delivery service of an order (T-2105: ORD-9, SHP-9; ADR-122 4). Runs as ob_owner. Expand
-- only; 0130 validates the NOT VALID rules.
--
-- `delivery_service` is the channel's own code for what the buyer paid for, `delivery_level` our word
-- for how fast that is. A code we do not know has no level: it is never guessed. Neither says anything
-- about the buyer.

SET LOCAL lock_timeout = '1s';
SET LOCAL statement_timeout = '30s';

ALTER TABLE app.orders ADD COLUMN delivery_service text, ADD COLUMN delivery_level text;
ALTER TABLE app.orders ADD CONSTRAINT orders_delivery_service_check
  CHECK (length(delivery_service) BETWEEN 1 AND 100) NOT VALID;
ALTER TABLE app.orders ADD CONSTRAINT orders_delivery_level_check
  CHECK (delivery_level IS NULL
         OR (delivery_service IS NOT NULL
             AND delivery_level IN ('economy', 'standard', 'expedited', 'next_day', 'same_day',
                                    'scheduled'))) NOT VALID;
