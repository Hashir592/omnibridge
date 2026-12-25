-- 0110 the `advertising` module switch (T-1901: ADS-1, PLAT-2, ADR-059, ADR-116). Runs as ob_owner.
-- Expand only: the body of 0019 with one name more, so the previous app version works as before.
-- Off for every workspace until the platform turns it on.

SET LOCAL lock_timeout = '1s';
SET LOCAL statement_timeout = '30s';

CREATE OR REPLACE FUNCTION app.workspace_set_module(p_workspace uuid, p_module text, p_on boolean)
  RETURNS boolean
  LANGUAGE plpgsql SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  outer_workspace text := current_setting('app.workspace_id', true);
  found_one boolean;
BEGIN
  IF p_module IS NULL OR p_module NOT IN ('website_connector', 'advertising') THEN
    RAISE EXCEPTION 'unknown module %', p_module USING ERRCODE = '22023';
  END IF;
  PERFORM set_config('app.workspace_id', p_workspace::text, true);
  UPDATE app.workspaces w SET modules = w.modules || jsonb_build_object(p_module, p_on)
   WHERE w.id = p_workspace;
  found_one := FOUND;
  PERFORM set_config('app.workspace_id', coalesce(outer_workspace, ''), true);
  RETURN found_one;
END
$$;
