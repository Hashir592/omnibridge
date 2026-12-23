-- 0101 An eBay account connected after a termination started is no part of it (T-1808, EBAY-11,
-- F-M18-T1805-01). Runs as ob_owner. Safe with the previous version running: it only refuses more.

SET LOCAL lock_timeout = '1s';
SET LOCAL statement_timeout = '30s';

-- When eBay's termination started, for the worker; null while none did.
CREATE FUNCTION app.ebay_termination_started() RETURNS timestamptz
  LANGUAGE sql STABLE SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $$
  SELECT max(t.started_at) FROM app.ebay_terminations t
$$;
REVOKE ALL ON FUNCTION app.ebay_termination_started() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.ebay_termination_started() TO ob_worker;

-- 0093's gate, and the account must have been there when the termination started.
CREATE OR REPLACE FUNCTION app.ebay_account_purge(p_account uuid, p_at timestamptz) RETURNS jsonb
  LANGUAGE plpgsql SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  PERFORM 1 FROM app.channel_accounts c
    WHERE c.workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid
      AND c.id = p_account AND c.provider = 'ebay' AND c.archived_at IS NOT NULL
      AND EXISTS (SELECT 1 FROM app.ebay_terminations t WHERE c.created_at <= t.started_at);
  IF NOT FOUND THEN
    RAISE EXCEPTION 'ebay_account_purge needs an archived eBay account that was there when the termination started'
      USING ERRCODE = 'OBS01';
  END IF;
  RETURN app.account_data_purge(p_account, p_at);
END
$$;
