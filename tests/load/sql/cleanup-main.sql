-- Takes away everything the load test made in db-main, and nothing else: rows of its workspaces
-- and users, which have ids only it gives out. The worker is stopped while this runs.
-- Without triggers: the stock and audit logs refuse a delete, rightly, but these rows are made up.
\set ON_ERROR_STOP on
SET client_min_messages = warning;
SET session_replication_role = replica;
DO $$
DECLARE
  t record;
  ws CONSTANT text := '''10ad7e57-0000-4000-8000-000000000000'' AND '
                      '''10ad7e57-0000-4000-8000-ffffffffffff''';
  who CONSTANT text := '''10ad7e57-0000-4000-9000-000000000000'' AND '
                       '''10ad7e57-0000-4000-9000-ffffffffffff''';
BEGIN
  FOR t IN
    SELECT c.oid::regclass AS name, a.attname AS col
      FROM pg_class c
      JOIN pg_attribute a ON a.attrelid = c.oid AND a.atttypid = 'uuid'::regtype
     WHERE c.relnamespace = 'app'::regnamespace AND c.relkind IN ('r', 'p') AND NOT c.relispartition
       AND a.attname IN ('workspace_id', 'active_workspace', 'user_id')
  LOOP
    EXECUTE format('DELETE FROM %s WHERE %I BETWEEN %s', t.name, t.col,
                   CASE t.col WHEN 'user_id' THEN who ELSE ws END);
  END LOOP;
  EXECUTE format('DELETE FROM app.app_secrets WHERE set_by BETWEEN %s', who);
  EXECUTE format('DELETE FROM app.workspaces WHERE id BETWEEN %s', ws);
  EXECUTE format('DELETE FROM app.users WHERE id BETWEEN %s', who);
  DELETE FROM pgboss.job WHERE data ->> 'workspace_id' LIKE '10ad7e57-0000-4000-8000-%';
END
$$;
RESET session_replication_role;
VACUUM ANALYZE;
