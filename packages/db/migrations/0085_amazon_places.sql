-- 0085 the places taken of Amazon's 25 (T-1804: AMZ-2, PS-044 7, ADR-105 2). Runs as ob_owner.
-- Expand only: one policy and one function.
--
-- Amazon lets an unlisted app have 25 seller authorisations. A Connect Amazon that has started and
-- not come back yet may still end in one, so it takes a place until its state is used or expires:
-- two sellers can no longer both start on the last place.

SET LOCAL lock_timeout = '1s';
SET LOCAL statement_timeout = '30s';

-- The count below reads every row, as ob_owner, and nothing else does.
CREATE POLICY amazon_connect_states_count ON app.amazon_connect_states FOR SELECT TO ob_owner
  USING (current_setting('app.amazon_count', true) = 'on');

-- Sellers authorised plus Connects under way, across all workspaces. A number only: no ID, no
-- workspace. It takes a lock to the end of the caller's transaction, so that whoever counts and
-- then starts a Connect does both alone.
CREATE FUNCTION app.amazon_places_taken(p_now timestamptz) RETURNS bigint
  LANGUAGE plpgsql SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  taken bigint;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended('app.amazon_places', 0));
  PERFORM set_config('app.amazon_count', 'on', true);
  SELECT (SELECT count(*) FROM app.amazon_accounts a WHERE a.selling_partner_id IS NOT NULL)
       + (SELECT count(*) FROM app.amazon_connect_states s
           WHERE s.used_at IS NULL AND s.expires_at > p_now)
    INTO taken;
  PERFORM set_config('app.amazon_count', '', true);
  RETURN taken;
END
$$;
REVOKE ALL ON FUNCTION app.amazon_places_taken(timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.amazon_places_taken(timestamptz) TO ob_tenant_rw;
