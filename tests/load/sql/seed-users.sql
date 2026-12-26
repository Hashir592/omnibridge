-- The load test's users, all admins: an admin's pages read the most. They have no password, so
-- nobody can sign in as one; cli.ts makes their sessions. The same shares as workspaceOfUser in
-- profile.ts. Variables: workspaces, spread_users, big_users.
\set ON_ERROR_STOP on
BEGIN;
SET LOCAL session_replication_role = replica;

INSERT INTO app.users (id, email, name)
  SELECT ('10ad7e57-0000-4000-9000-' || lpad(to_hex(n), 12, '0'))::uuid,
         'load-user-' || n || '@load-test.example', 'Load Test User ' || n
    FROM generate_series(1, :spread_users + :big_users) n;

INSERT INTO app.memberships (workspace_id, user_id, role)
  SELECT ('10ad7e57-0000-4000-8000-'
            || lpad(to_hex(CASE WHEN n <= :spread_users THEN (n - 1) % :workspaces + 1 ELSE 1 END),
                    12, '0'))::uuid,
         ('10ad7e57-0000-4000-9000-' || lpad(to_hex(n), 12, '0'))::uuid, 'admin'
    FROM generate_series(1, :spread_users + :big_users) n;
COMMIT;
