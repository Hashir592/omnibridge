-- 0063 shipping desk and tracking loop (T-1202: SHP-1, SHP-3, SHP-4, SHP-5, SHP-8, TRK-1 to TRK-3,
-- AT-13; ADR-089 3). Runs as ob_owner. Expand only: one new table, new nullable columns, and one
-- partial unique index narrowed (T-1201's code still holds: it never writes `line_ids`).
--
-- * SHP-8: a shipment may carry some of an order's lines (`shipment_orders.line_ids`, from 0062).
--   An order holds at most one live whole-order shipment; partial ones are checked line by line
--   under the order's row lock, as every label path takes it.
-- * TRK-1: each member's tracking push is an outbound write; the row names it. The push is held
--   for the workspace's window (ADR-089 3) and, until it is sent, a void undoes the dispatch.
-- * TRK-2 and PRD 7.3: the 4-hour alert and the 30-day warning are each raised once; the marker
--   columns say so. No buyer data anywhere (invariant 7).

SET LOCAL lock_timeout = '1s';
SET LOCAL statement_timeout = '30s';

-- ---- SHP-8: partial shipments ----------------------------------------------------------------
DROP INDEX app.shipment_orders_one_live;
CREATE UNIQUE INDEX shipment_orders_one_live ON app.shipment_orders (workspace_id, order_id)
  WHERE live AND line_ids IS NULL;

-- ---- ADR-089 3: a void before tracking is sent reverses a dispatch, once per line and label ----
-- The wider rule goes on first, so the table is never without one.
ALTER TABLE app.stock_movements ADD CONSTRAINT stock_movements_kind
  CHECK (kind IN ('reserve', 'release', 'dispatch', 'dispatch_reversal', 'return', 'stock_in',
                  'adjust', 'stock_take', 'allocation')) NOT VALID;
-- Contract: the 0043 rule is the new one minus dispatch_reversal, so dropping it removes no
-- guarantee.
-- waiver: replaced by stock_movements_kind; ADR-089
-- squawk-ignore ban-drop-constraint
ALTER TABLE app.stock_movements DROP CONSTRAINT IF EXISTS stock_movements_kind_check;

-- ---- SHP-4, TRK-1: dispatch and the tracking push of each member ----------------------------
ALTER TABLE app.shipments ADD COLUMN labelled_at timestamptz;
ALTER TABLE app.shipment_orders
  ADD COLUMN tracking_write_id uuid,
  -- Set when this shipment's label dispatched the order's lines; a void before tracking is sent
  -- reverses exactly these (ADR-089 3).
  ADD COLUMN dispatched_at timestamptz,
  -- TRK-2: the 4-hour alert was raised for this member.
  ADD COLUMN alerted_at timestamptz,
  ADD CONSTRAINT shipment_orders_tracking_fk FOREIGN KEY (workspace_id, tracking_write_id)
    REFERENCES app.outbound_writes (workspace_id, id);
CREATE UNIQUE INDEX shipment_orders_tracking ON app.shipment_orders (workspace_id, tracking_write_id)
  WHERE tracking_write_id IS NOT NULL;
-- The watch's work: live members whose push may still be unconfirmed.
CREATE INDEX shipment_orders_watch ON app.shipment_orders (workspace_id, shipment_id)
  WHERE live AND alerted_at IS NULL AND tracking_write_id IS NOT NULL;

-- ---- PRD 7.3 (ADR-081 9): the 30-day warning, once per order ---------------------------------
ALTER TABLE app.orders ADD COLUMN overdue_noticed_at timestamptz;
CREATE INDEX orders_not_dispatched ON app.orders (workspace_id, placed_at)
  WHERE status IN ('pending_payment', 'awaiting_dispatch', 'label_created')
    AND overdue_noticed_at IS NULL;
CREATE INDEX orders_overdue_noticed ON app.orders (workspace_id)
  WHERE overdue_noticed_at IS NOT NULL;

-- ---- SHP-3: shipping rules, an ordered list per workspace ------------------------------------
CREATE TABLE app.shipping_rules (
  workspace_id uuid NOT NULL REFERENCES app.workspaces (id),
  id uuid NOT NULL,
  position bigint NOT NULL CHECK (position BETWEEN 1 AND 100),
  name text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 100),
  enabled boolean NOT NULL,
  -- The conditions as the contract states them (channel, account, company, weight range, item
  -- count, postcode prefixes); never a buyer value.
  conditions jsonb NOT NULL CHECK (jsonb_typeof(conditions) = 'object'),
  carrier_account_id uuid NOT NULL,
  service_code text NOT NULL CHECK (char_length(service_code) BETWEEN 1 AND 50),
  updated_at timestamptz NOT NULL,
  PRIMARY KEY (workspace_id, id),
  CONSTRAINT shipping_rules_position UNIQUE (workspace_id, position) DEFERRABLE INITIALLY DEFERRED,
  CONSTRAINT shipping_rules_carrier_fk FOREIGN KEY (workspace_id, carrier_account_id)
    REFERENCES app.channel_accounts (workspace_id, id)
);
ALTER TABLE app.shipping_rules ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.shipping_rules FORCE ROW LEVEL SECURITY;
CREATE POLICY shipping_rules_tenant ON app.shipping_rules
  USING (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid)
  WITH CHECK (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid);
