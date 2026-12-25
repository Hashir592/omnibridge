-- 0114 Amazon Ads edits (T-1902: AD-2, AD-4, ADR-116 14). Runs as ob_owner. Expand only: three new
-- tables, and the deletion of a profile's data covers them (AD-5).
--
-- app.ads_changes is every edit made in OmniBridge, by a person or a rule, with its own result: part
-- of a batch may fail at Amazon. The outbound write (write_id) sends up to 100 of them at once. What
-- one is worth follows from its columns and that write:
--   done_at set       done
--   problem set       failed, and nothing is sent again by itself
--   neither           waiting, or being sent
-- sent_at is set just before a send. An edit that has it and no result may be at Amazon: a new
-- keyword or campaign is then looked for there, and never sent a second time.

SET LOCAL lock_timeout = '1s';
SET LOCAL statement_timeout = '30s';

CREATE TABLE app.ads_changes (
  workspace_id uuid NOT NULL REFERENCES app.workspaces (id),
  id uuid NOT NULL,
  company_id uuid NOT NULL,
  profile_id uuid NOT NULL,
  batch_id uuid NOT NULL,
  position bigint NOT NULL CHECK (position >= 0),
  kind text NOT NULL CHECK (kind IN ('campaign_state', 'campaign_budget', 'ad_group_bid',
    'target_state', 'target_bid', 'keyword_add', 'negative_add', 'campaign_create')),
  -- Null only for a new campaign that is not at Amazon yet.
  campaign_id uuid,
  ad_group_id uuid,
  target_id uuid,
  label text NOT NULL CHECK (char_length(label) BETWEEN 1 AND 500),
  -- Money in pence; else the state or the match type. Null: there was none.
  old_pence bigint CHECK (old_pence >= 0),
  new_pence bigint CHECK (new_pence >= 0),
  old_word text CHECK (char_length(old_word) <= 20),
  new_word text CHECK (char_length(new_word) <= 20),
  -- A new keyword's text.
  text text CHECK (char_length(text) BETWEEN 1 AND 80),
  -- The person, or the rule (T-1903).
  user_id uuid REFERENCES app.users (id),
  rule_id uuid,
  write_id uuid NOT NULL,
  sent_at timestamptz,
  done_at timestamptz,
  problem text CHECK (problem IN ('not_found', 'out_of_range', 'not_supported', 'read_only',
    'already_there', 'no_change', 'changed_at_amazon', 'refused_by_amazon', 'not_confirmed')),
  created_at timestamptz NOT NULL,
  PRIMARY KEY (workspace_id, id),
  CONSTRAINT ads_changes_by CHECK ((user_id IS NULL) <> (rule_id IS NULL)),
  CONSTRAINT ads_changes_result CHECK (done_at IS NULL OR problem IS NULL),
  CONSTRAINT ads_changes_about CHECK (campaign_id IS NOT NULL OR kind = 'campaign_create'),
  CONSTRAINT ads_changes_profile_fk FOREIGN KEY (workspace_id, profile_id, company_id)
    REFERENCES app.ads_profiles (workspace_id, id, company_id),
  CONSTRAINT ads_changes_campaign_fk FOREIGN KEY (workspace_id, profile_id, campaign_id)
    REFERENCES app.ads_campaigns (workspace_id, profile_id, id),
  CONSTRAINT ads_changes_ad_group_fk FOREIGN KEY (workspace_id, profile_id, ad_group_id)
    REFERENCES app.ads_ad_groups (workspace_id, profile_id, id),
  CONSTRAINT ads_changes_target_fk FOREIGN KEY (workspace_id, profile_id, target_id)
    REFERENCES app.ads_targets (workspace_id, profile_id, id),
  -- Its account's deletion removes the write; the profile's data goes before it.
  CONSTRAINT ads_changes_write_fk FOREIGN KEY (workspace_id, write_id)
    REFERENCES app.outbound_writes (workspace_id, id)
);
CREATE INDEX ads_changes_newest ON app.ads_changes (workspace_id, created_at DESC, position, id);
CREATE INDEX ads_changes_by_write ON app.ads_changes (workspace_id, write_id);
CREATE INDEX ads_changes_by_item
  ON app.ads_changes (workspace_id, (coalesce(target_id, ad_group_id, campaign_id)));
CREATE INDEX ads_changes_by_campaign
  ON app.ads_changes (workspace_id, profile_id, campaign_id, created_at DESC);
ALTER TABLE app.ads_changes ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.ads_changes FORCE ROW LEVEL SECURITY;
CREATE POLICY ads_changes_tenant ON app.ads_changes
  USING (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid)
  WITH CHECK (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid);
CREATE POLICY ads_changes_scope ON app.ads_changes AS RESTRICTIVE TO ob_tenant_rw
  USING (company_id = ANY (coalesce(nullif(current_setting('app.company_ids', true), '')::uuid[],
                                    '{}'::uuid[])))
  WITH CHECK (company_id = ANY (coalesce(nullif(current_setting('app.company_ids', true), '')::uuid[],
                                         '{}'::uuid[])));

-- A new Sponsored Products campaign on its way (AD-2): made paused, part by part, and switched on when
-- all its parts are at Amazon. Its result is its row in app.ads_changes, with the same ID.
CREATE TABLE app.ads_campaign_drafts (
  workspace_id uuid NOT NULL REFERENCES app.workspaces (id),
  id uuid NOT NULL,
  company_id uuid NOT NULL,
  profile_id uuid NOT NULL,
  -- With OmniBridge's own reference at the end, by which it is found again at Amazon.
  name text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 128),
  targeting text NOT NULL CHECK (targeting IN ('auto', 'manual')),
  daily_budget_pence bigint NOT NULL CHECK (daily_budget_pence > 0),
  start_date date NOT NULL,
  bid_strategy text NOT NULL CHECK (bid_strategy IN ('down_only', 'up_and_down', 'fixed')),
  default_bid_pence bigint NOT NULL CHECK (default_bid_pence > 0),
  -- Asked for, and done.
  switch_on boolean NOT NULL,
  switched_on boolean NOT NULL DEFAULT false,
  PRIMARY KEY (workspace_id, id),
  CONSTRAINT ads_campaign_drafts_in_profile UNIQUE (workspace_id, profile_id, id),
  CONSTRAINT ads_campaign_drafts_change_fk FOREIGN KEY (workspace_id, id)
    REFERENCES app.ads_changes (workspace_id, id),
  CONSTRAINT ads_campaign_drafts_profile_fk FOREIGN KEY (workspace_id, profile_id, company_id)
    REFERENCES app.ads_profiles (workspace_id, id, company_id)
);
ALTER TABLE app.ads_campaign_drafts ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.ads_campaign_drafts FORCE ROW LEVEL SECURITY;
CREATE POLICY ads_campaign_drafts_tenant ON app.ads_campaign_drafts
  USING (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid)
  WITH CHECK (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid);
CREATE POLICY ads_campaign_drafts_scope ON app.ads_campaign_drafts AS RESTRICTIVE TO ob_tenant_rw
  USING (company_id = ANY (coalesce(nullif(current_setting('app.company_ids', true), '')::uuid[],
                                    '{}'::uuid[])))
  WITH CHECK (company_id = ANY (coalesce(nullif(current_setting('app.company_ids', true), '')::uuid[],
                                         '{}'::uuid[])));

-- The parts of a new campaign, made in the order of their kinds: the campaign itself, its ad group (by
-- name), its SKUs, keywords and negatives. amazon_id is Amazon's own once it has the part. sent_at with
-- no amazon_id: it was sent and may be there, so it is looked for before anything is sent again.
CREATE TABLE app.ads_draft_parts (
  workspace_id uuid NOT NULL REFERENCES app.workspaces (id),
  profile_id uuid NOT NULL,
  draft_id uuid NOT NULL,
  company_id uuid NOT NULL,
  kind text NOT NULL CHECK (kind IN ('campaign', 'ad_group', 'product', 'keyword',
    'negative')),
  position bigint NOT NULL CHECK (position >= 0),
  text text NOT NULL CHECK (char_length(text) BETWEEN 1 AND 200),
  match_type text CHECK (match_type IN ('exact', 'phrase', 'broad')),
  bid_pence bigint CHECK (bid_pence > 0),
  sent_at timestamptz,
  amazon_id text CHECK (char_length(amazon_id) BETWEEN 1 AND 200),
  PRIMARY KEY (workspace_id, draft_id, kind, position),
  CONSTRAINT ads_draft_parts_match
    CHECK ((kind IN ('keyword', 'negative')) = (match_type IS NOT NULL)),
  CONSTRAINT ads_draft_parts_draft_fk FOREIGN KEY (workspace_id, profile_id, draft_id)
    REFERENCES app.ads_campaign_drafts (workspace_id, profile_id, id),
  CONSTRAINT ads_draft_parts_profile_fk FOREIGN KEY (workspace_id, profile_id, company_id)
    REFERENCES app.ads_profiles (workspace_id, id, company_id)
);
ALTER TABLE app.ads_draft_parts ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.ads_draft_parts FORCE ROW LEVEL SECURITY;
CREATE POLICY ads_draft_parts_tenant ON app.ads_draft_parts
  USING (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid)
  WITH CHECK (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid);
CREATE POLICY ads_draft_parts_scope ON app.ads_draft_parts AS RESTRICTIVE TO ob_tenant_rw
  USING (company_id = ANY (coalesce(nullif(current_setting('app.company_ids', true), '')::uuid[],
                                    '{}'::uuid[])))
  WITH CHECK (company_id = ANY (coalesce(nullif(current_setting('app.company_ids', true), '')::uuid[],
                                         '{}'::uuid[])));

-- As in 0112, with the edits: they go first, as they point to the rest.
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
  FOREACH store IN ARRAY ARRAY['ads_draft_parts', 'ads_campaign_drafts', 'ads_changes',
                               'ads_reports', 'ads_coverage', 'ads_term_days', 'ads_product_days',
                               'ads_target_days', 'ads_campaign_days', 'ads_targets',
                               'ads_ad_groups', 'ads_campaigns'] LOOP
    EXECUTE format('DELETE FROM app.%I t WHERE t.workspace_id = $1 AND t.profile_id = $2', store)
      USING workspace, p_profile;
    GET DIAGNOSTICS n = ROW_COUNT;
    gone := gone || jsonb_build_object(store, n);
  END LOOP;
  RETURN gone;
END
$$;
