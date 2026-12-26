-- migrate: no-transaction
-- 0119 indexes for the keys between Amazon Ads tables (AD-5, DEL-3; F-M19-T1903-02 and
-- F-M19-milestone-02; ADR-047). For each row the purge of an Ads account deletes, PostgreSQL looks
-- for rows that point to it; without these it read the whole table each time, and day 10 of a big
-- account did not end. schema-rules.int.test.ts lists any key that has none. Runs as ob_owner,
-- outside a transaction, one statement at a time. Each statement is idempotent, and the runner
-- rebuilds an index a failed run left invalid, so a repeat is safe.

SET lock_timeout = '1s';
-- A CONCURRENTLY build waits for running transactions and scans the table twice: a wide limit.
SET statement_timeout = '15min';

CREATE INDEX CONCURRENTLY IF NOT EXISTS ads_targets_by_ad_group
  ON app.ads_targets (workspace_id, profile_id, ad_group_id) WHERE ad_group_id IS NOT NULL;
CREATE INDEX CONCURRENTLY IF NOT EXISTS ads_term_days_by_target
  ON app.ads_term_days (workspace_id, profile_id, target_id) WHERE target_id IS NOT NULL;
CREATE INDEX CONCURRENTLY IF NOT EXISTS ads_term_days_by_campaign
  ON app.ads_term_days (workspace_id, profile_id, campaign_id);
CREATE INDEX CONCURRENTLY IF NOT EXISTS ads_product_days_by_campaign
  ON app.ads_product_days (workspace_id, profile_id, campaign_id);
CREATE INDEX CONCURRENTLY IF NOT EXISTS ads_changes_by_target
  ON app.ads_changes (workspace_id, profile_id, target_id) WHERE target_id IS NOT NULL;
CREATE INDEX CONCURRENTLY IF NOT EXISTS ads_changes_by_ad_group
  ON app.ads_changes (workspace_id, profile_id, ad_group_id) WHERE ad_group_id IS NOT NULL;
CREATE INDEX CONCURRENTLY IF NOT EXISTS ads_rule_run_items_by_change
  ON app.ads_rule_run_items (workspace_id, change_id) WHERE change_id IS NOT NULL;
CREATE INDEX CONCURRENTLY IF NOT EXISTS ads_rule_run_items_by_campaign
  ON app.ads_rule_run_items (workspace_id, profile_id, campaign_id);
CREATE INDEX CONCURRENTLY IF NOT EXISTS ads_rule_campaigns_by_campaign
  ON app.ads_rule_campaigns (workspace_id, profile_id, campaign_id);
CREATE INDEX CONCURRENTLY IF NOT EXISTS ads_rule_budgets_by_rule
  ON app.ads_rule_budgets (workspace_id, profile_id, rule_id);
CREATE INDEX CONCURRENTLY IF NOT EXISTS ads_rule_budgets_by_change
  ON app.ads_rule_budgets (workspace_id, change_id) WHERE change_id IS NOT NULL;
