-- 0115 Advertising rules (T-1903: AD-3, ADR-116 15). Runs as ob_owner. Expand only: five new tables,
-- a few columns, and the deletion of a profile's data covers them (AD-5).
--
-- * app.ads_rules: a rule belongs to one profile and has a place in its list. An edit raises the
--   version and switches it off; only a version with a finished dry run can be switched on. A deleted
--   one stays, without a place, as its edits and its run log name it.
-- * app.ads_rule_runs and app.ads_rule_run_items: the run log. A run and its edits are one
--   transaction, so a worker that stops half way leaves nothing, and next_run_at moves with them.
-- * app.ads_rule_budgets: the campaigns whose daily budget a day-of-week rule holds, and the usual
--   budget to put back. now_pence is what our edits last made of it, set_pence what change_id makes
--   of it. The row goes when the usual budget is back, or somebody else changed it.
-- * app.ads_changes gets why a rule made an edit, and the version it was: `daily`, `budget_days`, or
--   `restore` (the usual budget comes back, also of a rule that is off).
-- * changed_outside_at: when a read found a state, bid or budget that OmniBridge did not set.

SET LOCAL lock_timeout = '1s';
SET LOCAL statement_timeout = '30s';

ALTER TABLE app.ads_campaigns ADD COLUMN changed_outside_at timestamptz;
ALTER TABLE app.ads_ad_groups ADD COLUMN changed_outside_at timestamptz;
ALTER TABLE app.ads_targets ADD COLUMN changed_outside_at timestamptz;

CREATE TABLE app.ads_rules (
  workspace_id uuid NOT NULL REFERENCES app.workspaces (id),
  id uuid NOT NULL,
  company_id uuid NOT NULL,
  profile_id uuid NOT NULL,
  name text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 80),
  applies_to text NOT NULL CHECK (applies_to IN ('campaigns', 'ad_groups', 'targets')),
  -- True: every campaign of the profile, new ones too. False: those in app.ads_rule_campaigns.
  all_campaigns boolean NOT NULL,
  conditions jsonb NOT NULL CHECK (jsonb_typeof(conditions) = 'array'),
  lookback_days bigint NOT NULL CHECK (lookback_days BETWEEN 1 AND 60),
  action jsonb NOT NULL CHECK (jsonb_typeof(action) = 'object'),
  schedule jsonb NOT NULL CHECK (jsonb_typeof(schedule) = 'object'),
  max_change_bp bigint NOT NULL CHECK (max_change_bp BETWEEN 100 AND 5000),
  min_bid_pence bigint NOT NULL CHECK (min_bid_pence > 0),
  max_bid_pence bigint NOT NULL,
  -- From 1. Null: deleted.
  position bigint CHECK (position >= 1),
  is_on boolean NOT NULL DEFAULT false,
  version bigint NOT NULL DEFAULT 1 CHECK (version >= 1),
  next_run_at timestamptz,
  created_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL,
  PRIMARY KEY (workspace_id, id),
  CONSTRAINT ads_rules_in_profile UNIQUE (workspace_id, profile_id, id),
  CONSTRAINT ads_rules_position UNIQUE (workspace_id, profile_id, position)
    DEFERRABLE INITIALLY DEFERRED,
  CONSTRAINT ads_rules_bids CHECK (min_bid_pence <= max_bid_pence),
  CONSTRAINT ads_rules_on CHECK (is_on = (next_run_at IS NOT NULL)),
  CONSTRAINT ads_rules_deleted CHECK (position IS NOT NULL OR NOT is_on),
  CONSTRAINT ads_rules_profile_fk FOREIGN KEY (workspace_id, profile_id, company_id)
    REFERENCES app.ads_profiles (workspace_id, id, company_id)
);
CREATE INDEX ads_rules_due ON app.ads_rules (workspace_id, next_run_at) WHERE is_on;
ALTER TABLE app.ads_rules ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.ads_rules FORCE ROW LEVEL SECURITY;
CREATE POLICY ads_rules_tenant ON app.ads_rules
  USING (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid)
  WITH CHECK (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid);
CREATE POLICY ads_rules_scope ON app.ads_rules AS RESTRICTIVE TO ob_tenant_rw
  USING (company_id = ANY (coalesce(nullif(current_setting('app.company_ids', true), '')::uuid[],
                                    '{}'::uuid[])))
  WITH CHECK (company_id = ANY (coalesce(nullif(current_setting('app.company_ids', true), '')::uuid[],
                                         '{}'::uuid[])));

CREATE TABLE app.ads_rule_campaigns (
  workspace_id uuid NOT NULL REFERENCES app.workspaces (id),
  rule_id uuid NOT NULL,
  campaign_id uuid NOT NULL,
  company_id uuid NOT NULL,
  profile_id uuid NOT NULL,
  PRIMARY KEY (workspace_id, rule_id, campaign_id),
  CONSTRAINT ads_rule_campaigns_rule_fk FOREIGN KEY (workspace_id, profile_id, rule_id)
    REFERENCES app.ads_rules (workspace_id, profile_id, id),
  CONSTRAINT ads_rule_campaigns_campaign_fk FOREIGN KEY (workspace_id, profile_id, campaign_id)
    REFERENCES app.ads_campaigns (workspace_id, profile_id, id)
);
ALTER TABLE app.ads_rule_campaigns ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.ads_rule_campaigns FORCE ROW LEVEL SECURITY;
CREATE POLICY ads_rule_campaigns_tenant ON app.ads_rule_campaigns
  USING (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid)
  WITH CHECK (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid);
CREATE POLICY ads_rule_campaigns_scope ON app.ads_rule_campaigns AS RESTRICTIVE TO ob_tenant_rw
  USING (company_id = ANY (coalesce(nullif(current_setting('app.company_ids', true), '')::uuid[],
                                    '{}'::uuid[])))
  WITH CHECK (company_id = ANY (coalesce(nullif(current_setting('app.company_ids', true), '')::uuid[],
                                         '{}'::uuid[])));

CREATE TABLE app.ads_rule_runs (
  workspace_id uuid NOT NULL REFERENCES app.workspaces (id),
  id uuid NOT NULL,
  company_id uuid NOT NULL,
  profile_id uuid NOT NULL,
  rule_id uuid NOT NULL,
  -- As they were then.
  rule_name text NOT NULL,
  rule_version bigint NOT NULL,
  dry boolean NOT NULL,
  -- The planned time; null for a dry run, and for budgets put back between runs.
  due_at timestamptz,
  state text NOT NULL CHECK (state IN ('running', 'done', 'stopped')),
  stopped text CHECK (stopped IN ('old_data', 'missing_data', 'too_many_changes', 'paused',
    'rule_changed', 'failed')),
  from_day date,
  to_day date,
  items_checked bigint NOT NULL DEFAULT 0,
  items_matched bigint NOT NULL DEFAULT 0,
  changes bigint NOT NULL DEFAULT 0,
  -- The admins were told that Amazon did not take one of its edits.
  refusal_told boolean NOT NULL DEFAULT false,
  started_at timestamptz NOT NULL,
  finished_at timestamptz,
  PRIMARY KEY (workspace_id, id),
  CONSTRAINT ads_rule_runs_in_profile UNIQUE (workspace_id, profile_id, id),
  -- One planned time is one run, however often its job starts.
  CONSTRAINT ads_rule_runs_once UNIQUE (workspace_id, rule_id, due_at),
  CONSTRAINT ads_rule_runs_stopped CHECK ((state = 'stopped') = (stopped IS NOT NULL)),
  CONSTRAINT ads_rule_runs_finished CHECK ((state = 'running') = (finished_at IS NULL)),
  CONSTRAINT ads_rule_runs_range CHECK ((from_day IS NULL) = (to_day IS NULL)),
  CONSTRAINT ads_rule_runs_profile_fk FOREIGN KEY (workspace_id, profile_id, company_id)
    REFERENCES app.ads_profiles (workspace_id, id, company_id),
  CONSTRAINT ads_rule_runs_rule_fk FOREIGN KEY (workspace_id, profile_id, rule_id)
    REFERENCES app.ads_rules (workspace_id, profile_id, id)
);
CREATE INDEX ads_rule_runs_newest ON app.ads_rule_runs (workspace_id, started_at DESC, id);
CREATE INDEX ads_rule_runs_by_rule ON app.ads_rule_runs (workspace_id, rule_id, started_at DESC);
ALTER TABLE app.ads_rule_runs ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.ads_rule_runs FORCE ROW LEVEL SECURITY;
CREATE POLICY ads_rule_runs_tenant ON app.ads_rule_runs
  USING (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid)
  WITH CHECK (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid);
CREATE POLICY ads_rule_runs_scope ON app.ads_rule_runs AS RESTRICTIVE TO ob_tenant_rw
  USING (company_id = ANY (coalesce(nullif(current_setting('app.company_ids', true), '')::uuid[],
                                    '{}'::uuid[])))
  WITH CHECK (company_id = ANY (coalesce(nullif(current_setting('app.company_ids', true), '')::uuid[],
                                         '{}'::uuid[])));

CREATE TABLE app.ads_rule_run_items (
  workspace_id uuid NOT NULL REFERENCES app.workspaces (id),
  run_id uuid NOT NULL,
  position bigint NOT NULL CHECK (position >= 0),
  company_id uuid NOT NULL,
  profile_id uuid NOT NULL,
  label text NOT NULL CHECK (char_length(label) BETWEEN 1 AND 500),
  campaign_id uuid NOT NULL,
  action text NOT NULL CHECK (action IN ('bid', 'pause', 'budget', 'negative')),
  old_pence bigint,
  new_pence bigint,
  old_word text,
  new_word text,
  -- The figures that led to it; all null for a budget by day of the week.
  impressions bigint,
  clicks bigint,
  spend_pence bigint,
  sales_pence bigint,
  orders bigint,
  units bigint,
  capped boolean NOT NULL,
  skipped text CHECK (skipped IN ('changed_recently', 'changed_by_somebody', 'other_rule',
    'no_change', 'at_limit')),
  change_id uuid,
  PRIMARY KEY (workspace_id, run_id, position),
  CONSTRAINT ads_rule_run_items_skipped CHECK (skipped IS NULL OR change_id IS NULL),
  CONSTRAINT ads_rule_run_items_run_fk FOREIGN KEY (workspace_id, profile_id, run_id)
    REFERENCES app.ads_rule_runs (workspace_id, profile_id, id),
  CONSTRAINT ads_rule_run_items_campaign_fk FOREIGN KEY (workspace_id, profile_id, campaign_id)
    REFERENCES app.ads_campaigns (workspace_id, profile_id, id),
  CONSTRAINT ads_rule_run_items_change_fk FOREIGN KEY (workspace_id, change_id)
    REFERENCES app.ads_changes (workspace_id, id)
);
ALTER TABLE app.ads_rule_run_items ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.ads_rule_run_items FORCE ROW LEVEL SECURITY;
CREATE POLICY ads_rule_run_items_tenant ON app.ads_rule_run_items
  USING (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid)
  WITH CHECK (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid);
CREATE POLICY ads_rule_run_items_scope ON app.ads_rule_run_items AS RESTRICTIVE TO ob_tenant_rw
  USING (company_id = ANY (coalesce(nullif(current_setting('app.company_ids', true), '')::uuid[],
                                    '{}'::uuid[])))
  WITH CHECK (company_id = ANY (coalesce(nullif(current_setting('app.company_ids', true), '')::uuid[],
                                         '{}'::uuid[])));

CREATE TABLE app.ads_rule_budgets (
  workspace_id uuid NOT NULL REFERENCES app.workspaces (id),
  campaign_id uuid NOT NULL,
  company_id uuid NOT NULL,
  profile_id uuid NOT NULL,
  rule_id uuid NOT NULL,
  usual_pence bigint NOT NULL CHECK (usual_pence > 0),
  now_pence bigint NOT NULL CHECK (now_pence > 0),
  set_pence bigint NOT NULL CHECK (set_pence > 0),
  -- The edit whose answer is waited for.
  change_id uuid,
  -- Somebody changed the budget while the rule held it: left alone until the rule's days are over.
  left_alone boolean NOT NULL DEFAULT false,
  -- The London day on which it was last put back.
  restored_on date,
  PRIMARY KEY (workspace_id, campaign_id),
  CONSTRAINT ads_rule_budgets_campaign_fk FOREIGN KEY (workspace_id, profile_id, campaign_id)
    REFERENCES app.ads_campaigns (workspace_id, profile_id, id),
  CONSTRAINT ads_rule_budgets_rule_fk FOREIGN KEY (workspace_id, profile_id, rule_id)
    REFERENCES app.ads_rules (workspace_id, profile_id, id),
  CONSTRAINT ads_rule_budgets_change_fk FOREIGN KEY (workspace_id, change_id)
    REFERENCES app.ads_changes (workspace_id, id)
);
ALTER TABLE app.ads_rule_budgets ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.ads_rule_budgets FORCE ROW LEVEL SECURITY;
CREATE POLICY ads_rule_budgets_tenant ON app.ads_rule_budgets
  USING (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid)
  WITH CHECK (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid);
CREATE POLICY ads_rule_budgets_scope ON app.ads_rule_budgets AS RESTRICTIVE TO ob_tenant_rw
  USING (company_id = ANY (coalesce(nullif(current_setting('app.company_ids', true), '')::uuid[],
                                    '{}'::uuid[])))
  WITH CHECK (company_id = ANY (coalesce(nullif(current_setting('app.company_ids', true), '')::uuid[],
                                         '{}'::uuid[])));

ALTER TABLE app.ads_changes ADD COLUMN rule_version bigint;
ALTER TABLE app.ads_changes ADD COLUMN rule_why text;
ALTER TABLE app.ads_changes ADD CONSTRAINT ads_changes_rule
  CHECK ((rule_id IS NULL) = (rule_why IS NULL) AND (rule_id IS NULL) = (rule_version IS NULL)
         AND rule_why IN ('daily', 'budget_days', 'restore')) NOT VALID;
ALTER TABLE app.ads_changes VALIDATE CONSTRAINT ads_changes_rule;
ALTER TABLE app.ads_changes ADD CONSTRAINT ads_changes_rule_fk
  FOREIGN KEY (workspace_id, profile_id, rule_id)
  REFERENCES app.ads_rules (workspace_id, profile_id, id) NOT VALID;
ALTER TABLE app.ads_changes VALIDATE CONSTRAINT ads_changes_rule_fk;
-- `rule_stopped`: the rule was switched off or changed, or its edit waited too long to be sent.
ALTER TABLE app.ads_changes DROP CONSTRAINT ads_changes_problem_check;
ALTER TABLE app.ads_changes ADD CONSTRAINT ads_changes_problem_check
  CHECK (problem IN ('not_found', 'out_of_range', 'not_supported', 'read_only', 'already_there',
    'no_change', 'changed_at_amazon', 'refused_by_amazon', 'not_confirmed', 'rule_stopped'))
  NOT VALID;
ALTER TABLE app.ads_changes VALIDATE CONSTRAINT ads_changes_problem_check;
CREATE INDEX ads_changes_by_rule ON app.ads_changes (workspace_id, rule_id, created_at DESC)
  WHERE rule_id IS NOT NULL;

-- AD-5: everything of a profile, now with its rules.
CREATE OR REPLACE FUNCTION app.ads_profile_data_purge(p_profile uuid) RETURNS jsonb
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  workspace uuid := nullif(current_setting('app.workspace_id', true), '')::uuid;
  store text;
  n bigint;
  gone jsonb := '{}'::jsonb;
BEGIN
  -- The rows that point to others go first.
  FOREACH store IN ARRAY ARRAY['ads_rule_budgets', 'ads_rule_run_items', 'ads_rule_runs',
                               'ads_rule_campaigns', 'ads_draft_parts', 'ads_campaign_drafts',
                               'ads_changes', 'ads_rules', 'ads_reports', 'ads_coverage',
                               'ads_term_days', 'ads_product_days', 'ads_target_days',
                               'ads_campaign_days', 'ads_targets', 'ads_ad_groups',
                               'ads_campaigns'] LOOP
    EXECUTE format('DELETE FROM app.%I t WHERE t.workspace_id = $1 AND t.profile_id = $2', store)
      USING workspace, p_profile;
    GET DIAGNOSTICS n = ROW_COUNT;
    gone := gone || jsonb_build_object(store, n);
  END LOOP;
  RETURN gone;
END
$$;
