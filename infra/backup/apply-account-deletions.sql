-- Applies again every Amazon account deletion of day 10 to a restored db-main (T-1804; AMZ-13,
-- DEL-2, invariant 10). Runs as the cluster superuser (restore tooling only; it reads every
-- workspace) BEFORE any app starts on the restored data. The caller fills one temporary table
-- first:
--   replay_journal (line text)    every line of the off-site journal (tombstones-*.jsonl)
-- Safe to run more than once: a second run finds nothing to delete.

BEGIN;

DO $$
DECLARE
  d record;
  applied bigint := 0;
BEGIN
  FOR d IN
    SELECT a.workspace_id, a.channel_account_id, j.at
      FROM (SELECT (line::jsonb->>'workspace_id')::uuid AS workspace_id,
                   (line::jsonb->>'channel_account_id')::uuid AS channel_account_id,
                   min((line::jsonb->>'at')::timestamptz) AS at
              FROM replay_journal
             WHERE btrim(line) <> '' AND line::jsonb->>'type' = 'account_deleted'
             GROUP BY 1, 2) AS j
      -- An account connected after the backup was taken is not in this copy.
      JOIN app.amazon_accounts a
        ON a.workspace_id = j.workspace_id AND a.channel_account_id = j.channel_account_id
     ORDER BY 1, 2
  LOOP
    PERFORM set_config('app.workspace_id', d.workspace_id::text, true);
    -- A copy from before the revocation has no clock: it is put back 10 days before the deletion.
    UPDATE app.amazon_accounts a
       SET deletion_cause = coalesce(a.deletion_cause, 'disconnected'),
           deletion_started_at = coalesce(a.deletion_started_at, d.at - interval '10 days'),
           deleted_at = coalesce(a.deleted_at, d.at), selling_partner_id = NULL, checked_at = NULL
     WHERE a.workspace_id = d.workspace_id AND a.channel_account_id = d.channel_account_id;
    UPDATE app.channel_accounts c SET archived_at = d.at
     WHERE c.workspace_id = d.workspace_id AND c.id = d.channel_account_id
       AND c.archived_at IS NULL;
    PERFORM app.amazon_account_purge(d.channel_account_id, d.at);
    applied := applied + 1;
  END LOOP;
  PERFORM set_config('restore.accounts', applied::text, false);
END
$$;

SELECT current_setting('restore.accounts') AS accounts_deleted_again;

COMMIT;
