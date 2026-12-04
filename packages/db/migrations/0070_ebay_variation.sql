-- 0070: F-M15-end-04 (T-1503, EBAY-7). Expand only: one nullable column, so the previous app
-- version keeps running. Whether eBay's Trading API listed the item with <Variations>, kept from
-- discovery: ReviseInventoryStatus needs the SKU for a variation even when its listing has no
-- other SKU'd or live variation. NULL until a Trading page has listed the row.

SET LOCAL lock_timeout = '1s';
SET LOCAL statement_timeout = '5s';

ALTER TABLE app.listings ADD COLUMN ebay_variation boolean;
