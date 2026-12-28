-- Applies again to a restored db-main what was deleted from it after its backup (T-1804, T-1805;
-- AMZ-13, EBAY-11, AD-5, CS-3, DEL-2, invariant 10): every account deleted on Amazon's day 10 (an
-- Amazon Ads account too), by an eBay termination or in a closed workspace, and the feedback words of
-- every buyer an eBay deletion notice or an erasure request named (on Amazon an erasure request only,
-- HLT-6) or that an admin deleted by hand (DEL-4), and "Same buyer as" (SHP-9) with every buyer
-- record that is gone. Runs as the cluster superuser (restore tooling only; it reads every workspace)
-- BEFORE any app starts on the restored data. The caller fills one temporary table first:
--   replay_journal (line text)    every line of the off-site journal (tombstones-*.jsonl)
-- Safe to run more than once: a second run finds nothing to delete.

BEGIN;

-- The record of each erasure request goes back first (DEL-4): feedback that comes only after the
-- restore finds there that its words were erased.
CREATE TEMP TABLE replay_erasures ON COMMIT DROP AS
  SELECT DISTINCT ON (j.workspace_id, j.pii_ref) j.*
    FROM (SELECT (line::jsonb->>'workspace_id')::uuid AS workspace_id,
                 (line::jsonb->>'pii_ref')::uuid AS pii_ref,
                 (line::jsonb->>'run_id')::uuid AS run_id,
                 (line::jsonb->>'channel_account_id')::uuid AS channel_account_id,
                 (line::jsonb->>'at')::timestamptz AS at
            FROM replay_journal
           WHERE btrim(line) <> '' AND line::jsonb->>'pii_ref' IS NOT NULL
             AND line::jsonb->>'trigger' = 'erasure') AS j
    -- A workspace opened after the backup was taken is not in this copy.
    JOIN app.workspaces w ON w.id = j.workspace_id
   ORDER BY j.workspace_id, j.pii_ref, j.at, j.run_id;
INSERT INTO app.deletion_runs
       (workspace_id, id, trigger, scope_type, scope, records_deleted, result, started_at, finished_at)
  SELECT e.workspace_id, e.run_id, 'erasure', 'refs', '{"type": "refs"}', count(*), 'done',
         min(e.at), max(e.at)
    FROM replay_erasures e GROUP BY e.workspace_id, e.run_id
  ON CONFLICT (id) DO NOTHING;
INSERT INTO app.pii_tombstones (workspace_id, pii_ref, run_id, channel_account_id, deleted_at)
  SELECT e.workspace_id, e.pii_ref, e.run_id, e.channel_account_id, e.at FROM replay_erasures e
  ON CONFLICT (workspace_id, pii_ref) DO NOTHING;

-- SHP-9: "Same buyer as" goes again with either buyer record, whatever deleted it: an expiry too.
WITH gone AS (
  SELECT o.workspace_id, o.id
    FROM (SELECT DISTINCT (line::jsonb->>'workspace_id')::uuid AS workspace_id,
                 (line::jsonb->>'pii_ref')::uuid AS pii_ref
            FROM replay_journal
           WHERE btrim(line) <> '' AND line::jsonb->>'pii_ref' IS NOT NULL) AS j
    JOIN app.orders o ON o.workspace_id = j.workspace_id AND o.pii_ref = j.pii_ref)
UPDATE app.orders o SET same_buyer_order_id = NULL
 WHERE o.same_buyer_order_id IS NOT NULL
   AND (EXISTS (SELECT 1 FROM gone g WHERE g.workspace_id = o.workspace_id AND g.id = o.id)
        OR EXISTS (SELECT 1 FROM gone g
                    WHERE g.workspace_id = o.workspace_id AND g.id = o.same_buyer_order_id));

DO $$
DECLARE
  d record;
  applied bigint := 0;
  cleared bigint := 0;
  absent bigint := 0;
  done boolean;
BEGIN
  FOR d IN
    SELECT c.workspace_id, c.id AS channel_account_id, c.provider, j.at
      FROM (SELECT (line::jsonb->>'workspace_id')::uuid AS workspace_id,
                   (line::jsonb->>'channel_account_id')::uuid AS channel_account_id,
                   min((line::jsonb->>'at')::timestamptz) AS at
              FROM replay_journal
             WHERE btrim(line) <> '' AND line::jsonb->>'type' = 'account_deleted'
             GROUP BY 1, 2) AS j
      -- An account connected after the backup was taken is not in this copy.
      JOIN app.channel_accounts c
        ON c.workspace_id = j.workspace_id AND c.id = j.channel_account_id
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
    IF d.provider = 'amazon_ads' THEN
      UPDATE app.ads_accounts a
         SET deletion_cause = coalesce(a.deletion_cause, 'disconnected'),
             deletion_started_at = coalesce(a.deletion_started_at, d.at - interval '10 days'),
             deleted_at = coalesce(a.deleted_at, d.at)
       WHERE a.workspace_id = d.workspace_id AND a.channel_account_id = d.channel_account_id;
      PERFORM app.ads_account_data_purge(d.channel_account_id, d.at);
      applied := applied + 1;
      CONTINUE;
    END IF;
    -- The rule itself, not a channel's own function: a copy from before an eBay termination does not
    -- know that one was started.
    PERFORM app.account_data_purge(d.channel_account_id, d.at);
    UPDATE app.orders o SET same_buyer_order_id = NULL
     WHERE o.workspace_id = d.workspace_id AND o.channel_account_id = d.channel_account_id
       AND o.same_buyer_order_id IS NOT NULL;
    applied := applied + 1;
  END LOOP;

  FOR d IN
    SELECT j.workspace_id, j.at, array_agg(DISTINCT j.pii_ref) AS refs,
           coalesce(array_agg(DISTINCT j.pii_ref) FILTER (WHERE j.erasure), '{}') AS erased
      FROM (SELECT (line::jsonb->>'workspace_id')::uuid AS workspace_id,
                   (line::jsonb->>'pii_ref')::uuid AS pii_ref,
                   bool_or(line::jsonb->>'trigger' = 'erasure') AS erasure,
                   min((line::jsonb->>'at')::timestamptz) AS at
              FROM replay_journal
             WHERE btrim(line) <> '' AND line::jsonb->>'pii_ref' IS NOT NULL
               AND line::jsonb->>'trigger' IN ('ebay_account_deletion', 'erasure')
             GROUP BY 1, 2) AS j
     GROUP BY 1, 2 ORDER BY 1, 2
  LOOP
    PERFORM set_config('app.workspace_id', d.workspace_id::text, true);
    cleared := cleared + app.ebay_feedback_remove_text(d.refs, d.at)
                       + app.amazon_feedback_remove_text(d.erased, d.at);
  END LOOP;

  -- DEL-4: the words of one feedback that an admin deleted by hand. The next read of the channel
  -- leaves them out, as it did before.
  FOR d IN
    SELECT j.workspace_id, j.provider, j.feedback_id, min(j.at) AS at
      FROM (SELECT (line::jsonb->>'workspace_id')::uuid AS workspace_id,
                   line::jsonb->>'provider' AS provider,
                   (line::jsonb->>'feedback_id')::uuid AS feedback_id,
                   (line::jsonb->>'at')::timestamptz AS at
              FROM replay_journal
             WHERE btrim(line) <> '' AND line::jsonb->>'type' = 'feedback_text_cleared') AS j
      -- A workspace opened after the backup was taken is not in this copy.
      JOIN app.workspaces w ON w.id = j.workspace_id
     GROUP BY 1, 2, 3 ORDER BY 1, 2, 3
  LOOP
    PERFORM set_config('app.workspace_id', d.workspace_id::text, true);
    IF d.provider = 'ebay' THEN
      done := app.ebay_feedback_clear_text(d.feedback_id, d.at);
      cleared := cleared + done::int;
      PERFORM 1 FROM app.ebay_feedback f
        WHERE f.workspace_id = d.workspace_id AND f.id = d.feedback_id;
    ELSE
      UPDATE app.amazon_feedback f SET comment = NULL, text_removed_at = d.at
       WHERE f.workspace_id = d.workspace_id AND f.id = d.feedback_id AND f.comment IS NOT NULL;
      cleared := cleared + FOUND::int;
      PERFORM 1 FROM app.amazon_feedback f
        WHERE f.workspace_id = d.workspace_id AND f.id = d.feedback_id;
    END IF;
    absent := absent + (NOT FOUND)::int;
  END LOOP;
  PERFORM set_config('restore.absent', absent::text, false);
  PERFORM set_config('restore.accounts', applied::text, false);
  PERFORM set_config('restore.feedback', cleared::text, false);
END
$$;

SELECT current_setting('restore.absent') AS cleared_feedback_not_in_this_copy;
SELECT current_setting('restore.feedback') AS feedback_cleared_again;
SELECT current_setting('restore.accounts') AS accounts_deleted_again;

COMMIT;
