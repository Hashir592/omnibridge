-- 0078 the company policies bind ob_worker too (ADR-051, ADR-103 5). Runs as ob_owner.
--
-- 0013 moved every policy from ob_app to the role group ob_tenant_rw, so a job given a narrower
-- company list is held to it. Company policies written since then named ob_app again. Workspace
-- isolation never depended on them, and every job runs with its workspace's full list
-- (Tenancy.runWorkspace), so no job sees fewer rows after this than it does today.
--
-- Left alone on purpose:
--   job_records_company_scope: the queue updates a job's record before it knows the job's
--     companies, and shows it to nobody (0021);
--   notification_reads_own, notification_email_prefs_own: they follow the user, not the company,
--     and the email job reads every member's preference.

SET LOCAL lock_timeout = '1s';
SET LOCAL statement_timeout = '30s';

DO $$
DECLARE
  r record;
BEGIN
  FOR r IN
    SELECT pol.polname, format('%I.%I', n.nspname, c.relname) AS tbl
      FROM pg_policy pol
      JOIN pg_class c ON c.oid = pol.polrelid
      JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname = 'app'
       AND NOT pol.polpermissive
       AND pol.polroles = ARRAY['ob_app'::regrole::oid]
       AND concat(pg_get_expr(pol.polqual, pol.polrelid),
                  pg_get_expr(pol.polwithcheck, pol.polrelid)) LIKE '%app.company_ids%'
       AND pol.polname <> 'job_records_company_scope'
     ORDER BY c.relname, pol.polname
  LOOP
    EXECUTE format('ALTER POLICY %I ON %s TO ob_tenant_rw', r.polname, r.tbl);
  END LOOP;
END
$$;
