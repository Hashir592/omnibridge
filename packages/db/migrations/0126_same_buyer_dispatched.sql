-- 0126 "Same buyer as <order> (already dispatched)" (T-2104: SHP-9; client-changes C3.4). Runs as
-- ob_owner. Expand only; 0127 validates the NOT VALID rule and 0128 adds the index.
--
-- Set by the same recompute as the groups, from the vault's match: the first order of the same buyer
-- that had its label when this one came. An ID of the same account, never a buyer detail. It goes
-- when either buyer record goes, and once this order is no longer waiting to be dispatched.

SET LOCAL lock_timeout = '1s';
SET LOCAL statement_timeout = '30s';

ALTER TABLE app.orders ADD COLUMN same_buyer_order_id uuid;
ALTER TABLE app.orders ADD CONSTRAINT orders_same_buyer_fk
  FOREIGN KEY (workspace_id, same_buyer_order_id) REFERENCES app.orders (workspace_id, id) NOT VALID;
