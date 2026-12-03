-- 0066 the M11 + M12 milestone fixes (T-1203, ADR-091). Runs as ob_owner. Expand only: three
-- nullable columns, each set once and never cleared.
--
-- * F-M12-end-01: when the channel itself first reported the order shipped. A label void never
--   undoes a dispatch the channel reported (SHP-5, INV-3).
-- * F-M12-end-02: when a write was first tried. An admin's re-send restarts the attempts but never
--   clears this, so a void stays refused once a push may have reached the channel (ADR-089 3).
-- * F-M12-end-04: a parcel's post in flight. A second delivery of the label job leaves the parcel
--   alone until this lapses; a failed attempt clears it, so a real retry still runs (EVRI-3).

SET LOCAL lock_timeout = '1s';
SET LOCAL statement_timeout = '30s';

ALTER TABLE app.orders ADD COLUMN channel_shipped_at timestamptz;
ALTER TABLE app.outbound_writes ADD COLUMN first_attempted_at timestamptz;
ALTER TABLE app.parcels ADD COLUMN in_flight_until timestamptz;
