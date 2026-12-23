-- 0097 a closed workspace's address for Amazon messages is nobody's (T-1807; CS-6, TEN-1, PLAT-2).
--
-- 0096's function, with the workspace's own status added; nothing else of it changes. Its answers
-- become fewer, so the previous app version runs on with it. A suspended workspace keeps its
-- addresses: its messages come in as its orders do.

SET LOCAL lock_timeout = '1s';
SET LOCAL statement_timeout = '30s';

CREATE OR REPLACE FUNCTION app.amazon_message_address(p_token text)
  RETURNS TABLE (workspace_id uuid, company_id uuid, channel_account_id uuid)
  LANGUAGE plpgsql SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  outer_workspace text := current_setting('app.workspace_id', true);
  a record;
BEGIN
  PERFORM set_config('app.workspace_id', '', true);
  PERFORM set_config('app.amazon_message_token', p_token, true);
  SELECT m.workspace_id, m.company_id, m.channel_account_id INTO a
    FROM app.amazon_message_accounts m WHERE m.token = p_token;
  PERFORM set_config('app.amazon_message_token', '', true);
  IF a.workspace_id IS NOT NULL THEN
    -- The workspace policy applies to ob_owner too: look at that workspace only.
    PERFORM set_config('app.workspace_id', a.workspace_id::text, true);
    RETURN QUERY
      SELECT a.workspace_id, a.company_id, a.channel_account_id
        FROM app.channel_accounts c
        JOIN app.workspaces w ON w.id = c.workspace_id
       WHERE c.workspace_id = a.workspace_id AND c.id = a.channel_account_id
         AND c.provider = 'amazon' AND c.archived_at IS NULL
         AND w.status <> 'archived';
  END IF;
  PERFORM set_config('app.workspace_id', coalesce(outer_workspace, ''), true);
END
$$;
