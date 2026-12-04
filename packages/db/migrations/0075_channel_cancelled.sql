-- 0075: T-1503, ADR-097 4 (SHP-5, DEL-1). Expand only: one nullable column, so the previous app
-- version keeps running. When the channel cancelled an order OmniBridge had already dispatched on
-- its own label (ADR-090 6): the order stays Dispatched until its label is voided, and the void
-- then moves it on to Cancelled. Kept from the first time the channel said so.

SET LOCAL lock_timeout = '1s';
SET LOCAL statement_timeout = '5s';

ALTER TABLE app.orders ADD COLUMN channel_cancelled_at timestamptz;
