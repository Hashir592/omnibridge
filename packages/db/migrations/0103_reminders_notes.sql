-- 0103 Reminders and Notes (T-1401: TOOL-1, TOOL-2, ADR-114 7). Runs as ob_owner. Expand only.
--
-- * A reminder is seen by the user who made it and the user it is for; a private note by its author.
--   Row-level security says so for every request, so an admin's request cannot read them either.
-- * A repeating reminder is one row per time: completing it adds the row of the next time.
-- * `notified_at` is set in the transaction that raises the notice and queues its email, so each due
--   time has one of each, also after a crash.
-- * A notice can now be for one user (`notifications.user_id`). It holds the reminder's id only.

SET LOCAL lock_timeout = '1s';
SET LOCAL statement_timeout = '30s';

CREATE TABLE app.reminders (
  workspace_id uuid NOT NULL REFERENCES app.workspaces (id),
  id uuid NOT NULL,
  title text NOT NULL CHECK (char_length(title) BETWEEN 1 AND 200),
  details text NOT NULL CHECK (char_length(details) <= 2000),
  recurrence text NOT NULL CHECK (recurrence IN ('none', 'daily', 'weekly', 'monthly', 'yearly')),
  -- The day the series began on: the 31st stays the 31st after a short month.
  start_day date NOT NULL,
  -- This time's own day and time, on the London clock.
  due_day date NOT NULL CHECK (due_day >= start_day),
  due_time text NOT NULL CHECK (due_time ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$'),
  -- When it is due now: later than its own day and time while it is snoozed.
  due_at timestamptz NOT NULL,
  snoozed boolean NOT NULL DEFAULT false,
  assignee_id uuid NOT NULL REFERENCES app.users (id),
  created_by uuid NOT NULL REFERENCES app.users (id),
  created_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL,
  notified_at timestamptz,
  completed_at timestamptz,
  version integer NOT NULL DEFAULT 1 CHECK (version >= 1),
  PRIMARY KEY (workspace_id, id)
);
CREATE INDEX reminders_open ON app.reminders (workspace_id, due_at, id) WHERE completed_at IS NULL;
CREATE INDEX reminders_done ON app.reminders (workspace_id, completed_at DESC, id)
  WHERE completed_at IS NOT NULL;

CREATE TABLE app.notes (
  workspace_id uuid NOT NULL REFERENCES app.workspaces (id),
  id uuid NOT NULL,
  title text NOT NULL CHECK (char_length(title) BETWEEN 1 AND 200),
  body text NOT NULL CHECK (char_length(body) <= 20000),
  shared boolean NOT NULL DEFAULT false,
  author_id uuid NOT NULL REFERENCES app.users (id),
  created_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL,
  version integer NOT NULL DEFAULT 1 CHECK (version >= 1),
  PRIMARY KEY (workspace_id, id)
);
CREATE INDEX notes_recent ON app.notes (workspace_id, updated_at DESC, id);

DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['reminders', 'notes']
  LOOP
    EXECUTE format('ALTER TABLE app.%I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE app.%I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format(
      'CREATE POLICY %I ON app.%I USING (workspace_id = nullif(current_setting(''app.workspace_id'', true), '''')::uuid) '
      'WITH CHECK (workspace_id = nullif(current_setting(''app.workspace_id'', true), '''')::uuid)',
      t || '_tenant', t);
  END LOOP;
END
$$;
CREATE POLICY reminders_own ON app.reminders AS RESTRICTIVE TO ob_app
  USING (nullif(current_setting('app.user_id', true), '')::uuid IN (assignee_id, created_by))
  WITH CHECK (nullif(current_setting('app.user_id', true), '')::uuid IN (assignee_id, created_by));
CREATE POLICY notes_readable ON app.notes AS RESTRICTIVE TO ob_app
  USING (shared OR author_id = nullif(current_setting('app.user_id', true), '')::uuid)
  WITH CHECK (author_id = nullif(current_setting('app.user_id', true), '')::uuid);
-- No job needs a note.
CREATE POLICY notes_no_worker ON app.notes AS RESTRICTIVE TO ob_worker
  USING (false) WITH CHECK (false);

-- ---- A notice for one user ---------------------------------------------------------------------
-- Null: for everybody who has its tab and company, as before.
ALTER TABLE app.notifications ADD COLUMN user_id uuid;
ALTER TABLE app.notifications ADD CONSTRAINT notifications_user_fk
  FOREIGN KEY (user_id) REFERENCES app.users (id) NOT VALID;
GRANT UPDATE (user_id) ON app.notifications TO ob_tenant_rw;
CREATE POLICY notifications_for_one ON app.notifications AS RESTRICTIVE TO ob_app
  USING (user_id IS NULL OR user_id = nullif(current_setting('app.user_id', true), '')::uuid)
  WITH CHECK (user_id IS NULL OR user_id = nullif(current_setting('app.user_id', true), '')::uuid);

-- As in 0031, plus: a notice for one user goes to nobody else, an admin included.
CREATE OR REPLACE FUNCTION app.notification_email_recipients(p_notification uuid, p_default_on text[])
  RETURNS TABLE (user_id uuid)
  LANGUAGE sql STABLE SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $$
  SELECT m.user_id
    FROM app.notifications n
    JOIN app.memberships m ON m.workspace_id = n.workspace_id
    LEFT JOIN app.notification_email_prefs p
      ON p.workspace_id = m.workspace_id AND p.user_id = m.user_id AND p.type = n.type
   WHERE n.workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid
     AND n.id = p_notification
     AND n.resolved_at IS NULL
     AND (n.user_id IS NULL OR n.user_id = m.user_id)
     AND (m.role = 'admin'
          OR (EXISTS (SELECT 1 FROM app.membership_tabs t
                       WHERE t.workspace_id = m.workspace_id AND t.user_id = m.user_id
                         AND t.tab = n.tab)
              AND (n.company_id IS NULL
                   OR EXISTS (SELECT 1 FROM app.membership_companies c
                               WHERE c.workspace_id = m.workspace_id AND c.user_id = m.user_id
                                 AND c.company_id = n.company_id))))
     AND ((m.role = 'admin' AND n.severity = 'critical') OR coalesce(p.email, n.type = ANY (p_default_on)))
   ORDER BY m.user_id
$$;

-- Resolves a reminder's notice. A definer: the user who made the reminder may complete it, and the
-- notice of the user it is for is not theirs to see. The caller must see the reminder.
CREATE FUNCTION app.reminder_notice_resolve(p_reminder uuid, p_now timestamptz)
  RETURNS void
  LANGUAGE sql SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $$
  UPDATE app.notifications n SET resolved_at = p_now
   WHERE n.workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid
     AND n.type = 'reminders.due' AND n.record_kind = 'reminder' AND n.record_id = p_reminder::text
     AND n.resolved_at IS NULL
     AND EXISTS (SELECT 1 FROM app.reminders r
                  WHERE r.workspace_id = n.workspace_id AND r.id = p_reminder
                    AND nullif(current_setting('app.user_id', true), '')::uuid
                        IN (r.assignee_id, r.created_by))
$$;
REVOKE ALL ON FUNCTION app.reminder_notice_resolve(uuid, timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.reminder_notice_resolve(uuid, timestamptz) TO ob_app;
