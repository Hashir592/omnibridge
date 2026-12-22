-- T-2203 (PLAT-1, PLAT-3, TEN-7): the operator command, and two more counts in the console.
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

-- The operator command (`dist/operator.js`) logs in as ob_owner itself, the one role that may set
-- users.platform_admin. The policy asks for that login (session_user), not for a setting: inside a
-- definer function session_user is still the caller's, so nothing web, the worker or the ops jobs
-- can call or set opens it.
CREATE POLICY users_operator_command ON app.users FOR UPDATE TO ob_owner
  USING (session_user = 'ob_owner'
         AND id = nullif(current_setting('app.auth_user_id', true), '')::uuid)
  WITH CHECK (session_user = 'ob_owner'
              AND id = nullif(current_setting('app.auth_user_id', true), '')::uuid);

-- The console counts a workspace's companies; no other company data leaves the function (PLAT-3).
CREATE POLICY companies_platform_console ON app.companies FOR SELECT TO ob_owner
  USING (current_setting('app.platform_console', true) = 'on');

-- app.console_workspaces with the companies and the open invites beside it. A new name, because
-- the app version before this one still reads the old shape; the old function goes later
-- (invariant 23).
CREATE FUNCTION app.console_workspace_list(p_user uuid, p_now timestamptz)
  RETURNS TABLE (id uuid, name text, status text, status_changed_at timestamptz,
                 created_at timestamptz, modules jsonb, users bigint, channel_accounts bigint,
                 companies bigint, open_invites bigint)
  LANGUAGE plpgsql SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  PERFORM app.console_require(p_user);
  PERFORM set_config('app.platform_console', 'on', true);
  RETURN QUERY
    SELECT w.id, w.name, w.status, w.status_changed_at, w.created_at, w.modules,
           (SELECT count(*) FROM app.memberships m WHERE m.workspace_id = w.id),
           (SELECT count(*) FROM app.channel_accounts c
             WHERE c.workspace_id = w.id AND c.archived_at IS NULL),
           (SELECT count(*) FROM app.companies o WHERE o.workspace_id = w.id),
           (SELECT count(*) FROM app.invites i
             WHERE i.workspace_id = w.id AND i.accepted_at IS NULL AND i.revoked_at IS NULL
               AND i.expires_at > p_now)
      FROM app.workspaces w
     ORDER BY w.created_at, w.id;
  PERFORM set_config('app.platform_console', '', true);
END
$$;
REVOKE ALL ON FUNCTION app.console_workspace_list(uuid, timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.console_workspace_list(uuid, timestamptz) TO ob_auth;
