-- migrate: no-transaction
-- 0125 an index for each of the three counts of app.signup_verdict, on allowed rows only (TEN-8,
-- CAP-3; S5-20261226-03). Runs as ob_owner, outside a transaction, one statement at a time. Each
-- statement is idempotent, and the runner rebuilds an index a failed run left invalid.

SET lock_timeout = '1s';
-- A CONCURRENTLY build waits for running transactions and scans the table twice: a wide limit.
SET statement_timeout = '15min';

CREATE INDEX CONCURRENTLY IF NOT EXISTS signup_attempts_by_key
  ON app.signup_attempts (kind, key, attempted_at) WHERE allowed AND key IS NOT NULL;
CREATE INDEX CONCURRENTLY IF NOT EXISTS signup_attempts_by_ip
  ON app.signup_attempts (kind, ip, attempted_at) WHERE allowed;
CREATE INDEX CONCURRENTLY IF NOT EXISTS signup_attempts_requests
  ON app.signup_attempts (attempted_at) WHERE allowed AND kind = 'request';
