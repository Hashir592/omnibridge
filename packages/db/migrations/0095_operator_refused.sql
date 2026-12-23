-- 0095 a refused operator command leaves an audit row (T-1505, ADR-110; PLAT-1, TEN-7). Expand only.
--
-- The row says which command was refused and why. It names nobody: the email may belong to no user, and
-- when it does, that person did nothing. Every other row still names a user. The check stays NOT
-- VALID: every row written before it has a user, as the column was NOT NULL.

SET LOCAL lock_timeout = '1s';
SET LOCAL statement_timeout = '30s';

-- The rule guards readers that expect a value. The only readers are the sign-in alert (0035) and the
-- operator command, and both look for one given user, so a row without one is never read by either.
-- squawk-ignore ban-drop-not-null
ALTER TABLE app.platform_audit_events ALTER COLUMN user_id DROP NOT NULL;
ALTER TABLE app.platform_audit_events ADD CONSTRAINT platform_audit_events_user
  CHECK (user_id IS NOT NULL OR action = 'operator.refused') NOT VALID;
