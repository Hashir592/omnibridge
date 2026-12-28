-- 0131 the console's audit page also shows which company an operator made (T-2105: AUD-1, PLAT-2). The
-- function of 0122 with one more named parameter, an ID. Runs as ob_owner. Its grants stay.

SET LOCAL lock_timeout = '1s';
SET LOCAL statement_timeout = '30s';

CREATE OR REPLACE FUNCTION app.console_audit_events(p_user uuid, p_from timestamptz, p_to timestamptz,
                                         p_workspace uuid, p_by uuid, p_action text, p_result text,
                                         p_limit bigint, p_offset bigint)
  RETURNS TABLE (id uuid, occurred_at timestamptz, result text, action text, user_id uuid,
                 workspace_id uuid, workspace_name text, details jsonb)
  LANGUAGE plpgsql SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  PERFORM app.console_require(p_user);
  PERFORM set_config('app.platform_console', 'on', true);
  RETURN QUERY
    SELECT x.id, x.occurred_at, x.result, x.action, x.user_id, x.workspace_id, w.name,
           coalesce((SELECT jsonb_object_agg(d.key, d.value) FROM jsonb_each(x.params) d
                      WHERE d.key IN ('status', 'module', 'enabled', 'flag', 'type', 'job_id',
                                      'severity', 'length', 'name', 'slot', 'termination_id', 'from', 'ended',
                                      'request_id', 'invite_id', 'company_id', 'role', 'by', 'two_step_cleared',
                                      'sessions_ended', 'command', 'reason')
                        AND jsonb_typeof(d.value) IN ('string', 'number', 'boolean')), '{}')
      FROM (SELECT e.id, e.occurred_at, 'done' AS result, e.action, e.user_id,
                   e.target_workspace_id AS workspace_id, e.params
              FROM app.platform_audit_events e
             WHERE coalesce(p_result, 'done') = 'done'
               AND (p_workspace IS NULL OR e.target_workspace_id = p_workspace)
               AND (p_by IS NULL OR e.user_id = p_by)
            UNION ALL
            SELECT r.id, r.occurred_at, 'refused', 'operator.refused', NULL, NULL,
                   jsonb_build_object('command', r.command, 'reason', r.reason)
              FROM app.platform_operator_refusals r
             WHERE coalesce(p_result, 'refused') = 'refused'
               AND p_workspace IS NULL AND p_by IS NULL) x
      LEFT JOIN app.workspaces w ON w.id = x.workspace_id
     WHERE (p_from IS NULL OR x.occurred_at >= p_from) AND (p_to IS NULL OR x.occurred_at < p_to)
       AND (p_action IS NULL OR x.action = p_action)
     ORDER BY x.occurred_at DESC, x.id DESC
     LIMIT p_limit OFFSET p_offset;
  PERFORM set_config('app.platform_console', '', true);
END
$$;
