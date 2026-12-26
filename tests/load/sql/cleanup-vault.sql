-- The same for db-pii: the made-up buyers of the run's own orders.
\set ON_ERROR_STOP on
SET client_min_messages = warning;
SET session_replication_role = replica;
DO $$
DECLARE
  t record;
BEGIN
  FOR t IN
    SELECT c.oid::regclass AS name
      FROM pg_class c
      JOIN pg_attribute a ON a.attrelid = c.oid AND a.attname = 'workspace_id'
                         AND a.atttypid = 'uuid'::regtype
     WHERE c.relnamespace = 'vault'::regnamespace AND c.relkind IN ('r', 'p')
       AND NOT c.relispartition
  LOOP
    EXECUTE format('DELETE FROM %s WHERE workspace_id BETWEEN %L AND %L', t.name,
                   '10ad7e57-0000-4000-8000-000000000000', '10ad7e57-0000-4000-8000-ffffffffffff');
  END LOOP;
END
$$;
RESET session_replication_role;
VACUUM;
