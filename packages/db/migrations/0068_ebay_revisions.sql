-- 0068: EBAY-9's revision counter per listing (T-1501, AT-7). Expand only: three nullable or
-- defaulted columns, so the previous app version keeps running. A stock write to an eBay listing
-- is counted here before it is sent; at 240 in one eBay day (US Pacific) the next waits for the
-- reset, and `revision_hold_until` says until when (the "stock may be stale" badge).

SET LOCAL lock_timeout = '1s';
SET LOCAL statement_timeout = '5s';

ALTER TABLE app.listings
  ADD COLUMN revision_day date,
  ADD COLUMN revisions_today bigint NOT NULL DEFAULT 0
    CONSTRAINT listings_revisions_today CHECK (revisions_today BETWEEN 0 AND 250),
  ADD COLUMN revision_hold_until timestamptz;
