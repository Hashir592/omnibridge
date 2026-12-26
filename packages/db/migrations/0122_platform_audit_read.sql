-- 0122 the console reads the platform audit, and an admin clears one feedback's text by hand (T-2101:
-- PLAT-1, PLAT-2, PLAT-3, DEL-4, HLT-6; ADR-110, ADR-111, ADR-120). Runs as ob_owner. Expand only.

SET LOCAL lock_timeout = '1s';
SET LOCAL statement_timeout = '30s';

-- 0095 let the operator command only add. The definer below now reads too; still no app role may.
CREATE POLICY platform_operator_refusals_definer_reads ON app.platform_operator_refusals
  FOR SELECT TO ob_owner USING (true);

-- Newest first: what platform admins and the operator command did, and which operator commands were
-- refused (those name nobody). IDs and workspace names only: of the parameters only the named ones,
-- which hold our own codes, numbers and IDs, never a word that somebody typed (PLAT-3).
CREATE FUNCTION app.console_audit_events(p_user uuid, p_from timestamptz, p_to timestamptz,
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
                                      'request_id', 'invite_id', 'role', 'by', 'two_step_cleared',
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
REVOKE ALL ON FUNCTION app.console_audit_events(uuid, timestamptz, timestamptz, uuid, uuid, text,
                                                text, bigint, bigint) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.console_audit_events(uuid, timestamptz, timestamptz, uuid, uuid, text,
                                                   text, bigint, bigint) TO ob_auth;

-- Clears the words of one eBay feedback in the current workspace: the buyer's comment and our reply,
-- which can name them. The rating and the date stay, and no later read brings the words back. A reply
-- that is not sent yet is dropped. Runs as the caller. False: there were no words, or it is not there.
CREATE FUNCTION app.ebay_feedback_clear_text(p_id uuid, p_at timestamptz) RETURNS boolean
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  workspace uuid := nullif(current_setting('app.workspace_id', true), '')::uuid;
BEGIN
  UPDATE app.outbound_writes w SET state = 'cancelled', updated_at = p_at
    FROM app.ebay_feedback f
   WHERE f.workspace_id = workspace AND f.id = p_id
     AND w.workspace_id = workspace AND w.id = f.reply_write_id AND w.state = 'pending';
  UPDATE app.ebay_feedback f
     SET comment = NULL, reply_text = NULL, reply_by = NULL, reply_at = NULL, reply_state = NULL,
         reply_write_id = NULL, text_removed_at = p_at
   WHERE f.workspace_id = workspace AND f.id = p_id
     AND (f.comment IS NOT NULL OR f.reply_text IS NOT NULL);
  RETURN FOUND;
END
$$;
REVOKE ALL ON FUNCTION app.ebay_feedback_clear_text(uuid, timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.ebay_feedback_clear_text(uuid, timestamptz) TO ob_tenant_rw;
