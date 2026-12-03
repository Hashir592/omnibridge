-- 0073 (T-1503, INV-8): listing_writes' primary key becomes (workspace_id, outbound_write_id,
-- listing_id), on the index 0072 built, so a batched write records each listing it carries.
-- The previous app version inserts with a bare ON CONFLICT DO NOTHING and one listing per write,
-- so it keeps working. The new key is wider than the old one: no row breaks it.

SET LOCAL lock_timeout = '1s';
SET LOCAL statement_timeout = '5s';

-- waiver: replaced at once by the wider key on listing_writes_write_listing; T-1503
-- squawk-ignore ban-drop-constraint
ALTER TABLE app.listing_writes DROP CONSTRAINT listing_writes_pkey;
ALTER TABLE app.listing_writes
  ADD CONSTRAINT listing_writes_pkey PRIMARY KEY USING INDEX listing_writes_write_listing;
