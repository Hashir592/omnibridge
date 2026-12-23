-- 0095 a refused operator command leaves an audit row (T-1505, ADR-110; PLAT-1, TEN-7). Expand only.
--
-- The row says which command was refused, why and when. It names nobody: the email may belong to no
-- user, and when it does, that person did nothing. A table of its own, because every row of
-- platform_audit_events names a user. Written by the operator command alone (ob_owner); no app role
-- may read or write it, and nothing changes a row.

SET LOCAL lock_timeout = '1s';
SET LOCAL statement_timeout = '30s';

CREATE TABLE app.platform_operator_refusals (
  id uuid NOT NULL DEFAULT gen_random_uuid() PRIMARY KEY,
  occurred_at timestamptz NOT NULL,
  command text NOT NULL CHECK (command IN ('add', 'new-link', 'remove')),
  reason text NOT NULL CHECK (reason IN ('normal_user', 'already_operator', 'not_operator'))
);
ALTER TABLE app.platform_operator_refusals ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.platform_operator_refusals FORCE ROW LEVEL SECURITY;
CREATE POLICY platform_operator_refusals_owner_adds ON app.platform_operator_refusals
  FOR INSERT TO ob_owner WITH CHECK (true);
REVOKE ALL ON app.platform_operator_refusals FROM PUBLIC, ob_tenant_rw;
