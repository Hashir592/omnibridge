-- 0079 who ships an order, as its channel says it (T-1801: INV-9, ADR-082 3, ADR-104 3). Runs as
-- ob_owner. Expand only: a nullable column with no default.
--
-- True: Fulfilled by Amazon. False: the merchant ships it. Null: the channel gives none (eBay, the
-- website), and the listing decides. `fba` stays the answer used everywhere; this is the channel's
-- own word, so mapping a line later never turns a merchant order into an FBA one.

SET LOCAL lock_timeout = '1s';
SET LOCAL statement_timeout = '30s';

ALTER TABLE app.orders ADD COLUMN channel_fba boolean;
