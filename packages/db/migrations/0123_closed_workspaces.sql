-- 0123 what a closed workspace leaves (PLAT-2, DEL-1, AD-5, invariant 2).
-- * app.open_workspace_ids: the workspaces that are not archived, IDs only, for the sweeps that read
--   or write at a provider. Deletion and retention go on reading every ID from app.workspaces.
-- * app.ebay_account_purge: also for an archived eBay account of an archived workspace. Until now
--   only an eBay termination could delete an eBay account's data.
-- Runs as ob_owner. Nothing existing changes for the app version before it.

SET LOCAL lock_timeout = '1s';
SET LOCAL statement_timeout = '30s';

CREATE FUNCTION app.open_workspace_ids() RETURNS SETOF uuid
  LANGUAGE plpgsql SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  previous text := current_setting('app.platform_console', true);
BEGIN
  PERFORM set_config('app.platform_console', 'on', true);
  RETURN QUERY SELECT w.id FROM app.workspaces w WHERE w.status <> 'archived' ORDER BY w.id;
  PERFORM set_config('app.platform_console', coalesce(previous, ''), true);
END
$$;
REVOKE ALL ON FUNCTION app.open_workspace_ids() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.open_workspace_ids() TO ob_platform;

CREATE OR REPLACE FUNCTION app.ebay_account_purge(p_account uuid, p_at timestamptz) RETURNS jsonb
  LANGUAGE plpgsql SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  PERFORM 1 FROM app.channel_accounts c
    WHERE c.workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid
      AND c.id = p_account AND c.provider = 'ebay' AND c.archived_at IS NOT NULL
      AND (EXISTS (SELECT 1 FROM app.ebay_terminations t WHERE c.created_at <= t.started_at)
           OR EXISTS (SELECT 1 FROM app.workspaces w
                       WHERE w.id = c.workspace_id AND w.status = 'archived'));
  IF NOT FOUND THEN
    RAISE EXCEPTION 'ebay_account_purge needs an archived eBay account that was there when the termination started, or one of an archived workspace'
      USING ERRCODE = 'OBS01';
  END IF;
  RETURN app.account_data_purge(p_account, p_at);
END
$$;
