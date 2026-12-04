-- 0074: the eBay termination (T-1503, ADR-097 2; EBAY-11, DEL-1 6, DEL-3). Expand only: a new
-- platform table and functions. eBay terminated the operator's keyset: every eBay account of every
-- workspace has its eBay buyer data destroyed within eBay's 10 days. The console starts it once;
-- web queues one ebay.terminate job per workspace, which queues each account's ebay_termination
-- deletion; progress is read from the deletion runs, so it is complete exactly when every eBay
-- account has a finished ebay_termination run. IDs, dates and counts only (PLAT-3).

SET LOCAL lock_timeout = '1s';
SET LOCAL statement_timeout = '5s';

CREATE TABLE app.ebay_terminations (
  id uuid PRIMARY KEY,
  -- At most one, ever: a termination is final.
  once boolean NOT NULL DEFAULT true UNIQUE CHECK (once),
  started_at timestamptz NOT NULL,
  started_by uuid NOT NULL,
  deadline_at timestamptz NOT NULL,
  -- When the critical notice was raised for a day left with accounts not done.
  overdue_at timestamptz,
  CONSTRAINT ebay_terminations_deadline CHECK (deadline_at = started_at + interval '10 days')
);
ALTER TABLE app.ebay_terminations ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.ebay_terminations FORCE ROW LEVEL SECURITY;
CREATE POLICY ebay_terminations_definer_only ON app.ebay_terminations TO ob_owner
  USING (true) WITH CHECK (true);
REVOKE ALL ON app.ebay_terminations FROM PUBLIC, ob_tenant_rw;

-- Every eBay account of every workspace, with its first ebay_termination run finished since
-- p_started (none yet: NULLs). Called by the definers below only.
CREATE FUNCTION app.ebay_termination_lines(p_started timestamptz)
  RETURNS TABLE (workspace_id uuid, channel_account_id uuid, run_id uuid,
                 finished_at timestamptz, records_deleted bigint)
  LANGUAGE plpgsql SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  PERFORM set_config('app.platform_console', 'on', true);
  RETURN QUERY
    SELECT c.workspace_id, c.id, r.id, r.finished_at, r.records_deleted
      FROM app.channel_accounts c
      LEFT JOIN LATERAL (
        SELECT d.id, d.finished_at, d.records_deleted FROM app.deletion_runs d
         WHERE d.workspace_id = c.workspace_id AND d.channel_account_id = c.id
           AND d.trigger = 'ebay_termination' AND d.finished_at >= p_started
         ORDER BY d.finished_at, d.id
         LIMIT 1) r ON true
     WHERE c.provider = 'ebay'
     ORDER BY c.workspace_id, c.id;
  PERFORM set_config('app.platform_console', '', true);
END
$$;

-- The termination with its progress; completed_at is the last run's finish once every account
-- has one.
CREATE FUNCTION app.ebay_termination_progress()
  RETURNS TABLE (id uuid, started_at timestamptz, deadline_at timestamptz,
                 completed_at timestamptz, overdue_at timestamptz, accounts_total bigint,
                 accounts_done bigint, records_deleted bigint)
  LANGUAGE sql SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $$
  SELECT t.id, t.started_at, t.deadline_at,
         CASE WHEN count(l.channel_account_id) = count(l.run_id) THEN max(l.finished_at) END,
         t.overdue_at, count(l.channel_account_id), count(l.run_id),
         coalesce(sum(l.records_deleted), 0)::bigint
    FROM app.ebay_terminations t
    LEFT JOIN LATERAL app.ebay_termination_lines(t.started_at) l ON true
   GROUP BY t.id, t.started_at, t.deadline_at, t.overdue_at
$$;

-- Console (PLAT-1): the termination and its progress.
CREATE FUNCTION app.console_ebay_termination(p_user uuid)
  RETURNS TABLE (id uuid, started_at timestamptz, deadline_at timestamptz,
                 completed_at timestamptz, overdue_at timestamptz, accounts_total bigint,
                 accounts_done bigint, records_deleted bigint)
  LANGUAGE plpgsql SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  PERFORM app.console_require(p_user);
  RETURN QUERY SELECT * FROM app.ebay_termination_progress();
END
$$;

-- Console: starts it, once. False when one was started before.
CREATE FUNCTION app.console_ebay_termination_start(p_user uuid, p_id uuid, p_now timestamptz)
  RETURNS boolean
  LANGUAGE plpgsql SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  PERFORM app.console_require(p_user);
  INSERT INTO app.ebay_terminations (id, started_at, started_by, deadline_at)
    VALUES (p_id, p_now, p_user, p_now + interval '10 days')
  ON CONFLICT (once) DO NOTHING;
  RETURN FOUND;
END
$$;

-- Console: the certificate's lines (DEL-3), IDs and counts only.
CREATE FUNCTION app.console_ebay_termination_lines(p_user uuid)
  RETURNS TABLE (workspace_id uuid, channel_account_id uuid, run_id uuid,
                 finished_at timestamptz, records_deleted bigint)
  LANGUAGE plpgsql SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  PERFORM app.console_require(p_user);
  RETURN QUERY SELECT l.* FROM app.ebay_terminations t,
                      LATERAL app.ebay_termination_lines(t.started_at) l;
END
$$;

-- Worker (the hourly watch): marks the critical notice raised, once. False if already marked.
CREATE FUNCTION app.ebay_termination_mark_overdue(p_id uuid, p_now timestamptz)
  RETURNS boolean
  LANGUAGE plpgsql SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  UPDATE app.ebay_terminations SET overdue_at = p_now WHERE id = p_id AND overdue_at IS NULL;
  RETURN FOUND;
END
$$;

REVOKE ALL ON FUNCTION app.ebay_termination_lines(timestamptz),
  app.ebay_termination_progress(),
  app.console_ebay_termination(uuid),
  app.console_ebay_termination_start(uuid, uuid, timestamptz),
  app.console_ebay_termination_lines(uuid),
  app.ebay_termination_mark_overdue(uuid, timestamptz)
  FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.console_ebay_termination(uuid),
  app.console_ebay_termination_start(uuid, uuid, timestamptz),
  app.console_ebay_termination_lines(uuid)
  TO ob_auth;
GRANT EXECUTE ON FUNCTION app.ebay_termination_progress(),
  app.ebay_termination_mark_overdue(uuid, timestamptz)
  TO ob_worker;
