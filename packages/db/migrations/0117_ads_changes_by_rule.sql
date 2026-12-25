-- migrate: no-transaction
-- 0117 (T-1903, AD-3; ADR-047): the edits of one rule, for its list and to take back what is not sent.
-- Runs as ob_owner, outside a transaction; the statement is idempotent, and the runner rebuilds an
-- index a failed run left invalid, so a repeat is safe.

SET lock_timeout = '1s';
SET statement_timeout = '15min';

CREATE INDEX CONCURRENTLY IF NOT EXISTS ads_changes_by_rule
  ON app.ads_changes (workspace_id, rule_id, created_at DESC)
  WHERE rule_id IS NOT NULL;
