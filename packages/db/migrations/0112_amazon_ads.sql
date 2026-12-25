-- 0112 Amazon Ads: accounts, profiles, the report warehouse and its queue (T-1901: ADS-2 to ADS-4,
-- AD-1, AD-5, AD-6, DEL-1, ADR-116). Runs as ob_owner. Expand only: new tables and functions, three
-- columns with a default, and app.amazon_places_taken counts what it counted before.
--
-- * An Ads account is a channel account of provider `amazon_ads`: one consent of one company. Its
--   profiles are what Amazon listed; the admin picks those OmniBridge works with. A picked profile is
--   in the whole database once (AMZ-7's rule): the index answers "taken" and nothing about where.
-- * What a campaign is (structure) and what it did (figures) are apart (ADS-3). Every row names its
--   profile, and nothing can name a campaign of another one.
-- * app.ads_coverage: the days held per profile and report, always one unbroken range. The first day
--   of the `campaigns` report is the day from which advertising counts from these reports, not from
--   payouts or invoices (ADR-116 11). Without a row they count again, by themselves.
-- * app.ads_reports is the queue (ADS-4). Amazon allows one report at a time for the whole platform,
--   and so many a day: app.ads_report_slot is the one place, and only the functions here touch it.

SET LOCAL lock_timeout = '1s';
SET LOCAL statement_timeout = '30s';

CREATE TABLE app.ads_accounts (
  workspace_id uuid NOT NULL REFERENCES app.workspaces (id),
  channel_account_id uuid NOT NULL,
  company_id uuid NOT NULL,
  -- The last consent; Amazon ends it after 365 days.
  authorised_at timestamptz NOT NULL,
  profiles_state text NOT NULL DEFAULT 'reading'
    CHECK (profiles_state IN ('reading', 'ready', 'failed')),
  deletion_cause text CHECK (deletion_cause IN ('revoked', 'disconnected')),
  deletion_started_at timestamptz,
  deletion_warned bigint CHECK (deletion_warned IN (1, 5, 9)),
  deleted_at timestamptz,
  created_at timestamptz NOT NULL,
  PRIMARY KEY (workspace_id, channel_account_id),
  CONSTRAINT ads_accounts_clock CHECK ((deletion_cause IS NULL) = (deletion_started_at IS NULL)),
  CONSTRAINT ads_accounts_deleted CHECK (deleted_at IS NULL OR deletion_started_at IS NOT NULL),
  CONSTRAINT ads_accounts_account_fk FOREIGN KEY (workspace_id, channel_account_id)
    REFERENCES app.channel_accounts (workspace_id, id),
  CONSTRAINT ads_accounts_company_fk FOREIGN KEY (workspace_id, company_id)
    REFERENCES app.companies (workspace_id, id)
);
ALTER TABLE app.ads_accounts ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.ads_accounts FORCE ROW LEVEL SECURITY;
CREATE POLICY ads_accounts_tenant ON app.ads_accounts
  USING (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid)
  WITH CHECK (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid);
CREATE POLICY ads_accounts_scope ON app.ads_accounts AS RESTRICTIVE TO ob_tenant_rw
  USING (company_id = ANY (coalesce(nullif(current_setting('app.company_ids', true), '')::uuid[],
                                    '{}'::uuid[])))
  WITH CHECK (company_id = ANY (coalesce(nullif(current_setting('app.company_ids', true), '')::uuid[],
                                         '{}'::uuid[])));
-- The row goes with its account, never on its own.
REVOKE DELETE ON app.ads_accounts FROM ob_tenant_rw;

CREATE TABLE app.ads_profiles (
  workspace_id uuid NOT NULL REFERENCES app.workspaces (id),
  id uuid NOT NULL,
  company_id uuid NOT NULL,
  -- amazon: read with a consent. csv: filled by uploaded console reports, one per company (ADS-5).
  source text NOT NULL CHECK (source IN ('amazon', 'csv')),
  channel_account_id uuid,
  amazon_profile_id text CHECK (amazon_profile_id ~ '^[0-9]{1,30}$'),
  name text CHECK (char_length(name) <= 500),
  seller_id text CHECK (char_length(seller_id) <= 100),
  -- How reports name the account; null while Amazon ties none to the profile.
  advertiser_account_id text CHECK (char_length(advertiser_account_id) <= 200),
  can_edit boolean NOT NULL DEFAULT false,
  picked boolean NOT NULL DEFAULT false,
  -- The seller account whose payouts hold the charges for these adverts.
  amazon_account_id uuid,
  structure_read_at timestamptz,
  -- The London day whose daily reports were queued last.
  refresh_day date,
  created_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL,
  PRIMARY KEY (workspace_id, id),
  CONSTRAINT ads_profiles_company UNIQUE (workspace_id, id, company_id),
  CONSTRAINT ads_profiles_listed UNIQUE (workspace_id, channel_account_id, amazon_profile_id),
  CONSTRAINT ads_profiles_source CHECK (
    (source = 'amazon') = (channel_account_id IS NOT NULL)
    AND (source = 'amazon') = (amazon_profile_id IS NOT NULL)),
  CONSTRAINT ads_profiles_account_fk FOREIGN KEY (workspace_id, channel_account_id)
    REFERENCES app.ads_accounts (workspace_id, channel_account_id),
  CONSTRAINT ads_profiles_seller_fk FOREIGN KEY (workspace_id, amazon_account_id)
    REFERENCES app.channel_accounts (workspace_id, id),
  CONSTRAINT ads_profiles_company_fk FOREIGN KEY (workspace_id, company_id)
    REFERENCES app.companies (workspace_id, id)
);
CREATE UNIQUE INDEX ads_profiles_picked ON app.ads_profiles (amazon_profile_id) WHERE picked;
CREATE UNIQUE INDEX ads_profiles_csv ON app.ads_profiles (workspace_id, company_id)
  WHERE source = 'csv';
CREATE INDEX ads_profiles_seller ON app.ads_profiles (workspace_id, amazon_account_id)
  WHERE amazon_account_id IS NOT NULL;
ALTER TABLE app.ads_profiles ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.ads_profiles FORCE ROW LEVEL SECURITY;
CREATE POLICY ads_profiles_tenant ON app.ads_profiles
  USING (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid)
  WITH CHECK (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid);
CREATE POLICY ads_profiles_scope ON app.ads_profiles AS RESTRICTIVE TO ob_tenant_rw
  USING (company_id = ANY (coalesce(nullif(current_setting('app.company_ids', true), '')::uuid[],
                                    '{}'::uuid[])))
  WITH CHECK (company_id = ANY (coalesce(nullif(current_setting('app.company_ids', true), '')::uuid[],
                                         '{}'::uuid[])));

-- ---- What there is at Amazon -------------------------------------------------------------------

CREATE TABLE app.ads_campaigns (
  workspace_id uuid NOT NULL REFERENCES app.workspaces (id),
  id uuid NOT NULL,
  company_id uuid NOT NULL,
  profile_id uuid NOT NULL,
  amazon_campaign_id text NOT NULL CHECK (char_length(amazon_campaign_id) BETWEEN 1 AND 200),
  name text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 500),
  ad_product text NOT NULL
    CHECK (ad_product IN ('sponsored_products', 'sponsored_brands', 'sponsored_display')),
  targeting text CHECK (targeting IN ('auto', 'manual')),
  state text NOT NULL CHECK (state IN ('enabled', 'paused', 'archived')),
  budget_period text CHECK (budget_period IN ('daily', 'lifetime')),
  budget_pence bigint CHECK (budget_pence >= 0),
  start_date date,
  end_date date,
  bid_strategy text CHECK (bid_strategy IN ('down_only', 'up_and_down', 'fixed', 'rule_based')),
  read_at timestamptz NOT NULL,
  PRIMARY KEY (workspace_id, id),
  CONSTRAINT ads_campaigns_in_profile UNIQUE (workspace_id, profile_id, id),
  CONSTRAINT ads_campaigns_amazon UNIQUE (workspace_id, profile_id, amazon_campaign_id),
  CONSTRAINT ads_campaigns_budget CHECK ((budget_period IS NULL) = (budget_pence IS NULL)),
  CONSTRAINT ads_campaigns_profile_fk FOREIGN KEY (workspace_id, profile_id, company_id)
    REFERENCES app.ads_profiles (workspace_id, id, company_id)
);
ALTER TABLE app.ads_campaigns ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.ads_campaigns FORCE ROW LEVEL SECURITY;
CREATE POLICY ads_campaigns_tenant ON app.ads_campaigns
  USING (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid)
  WITH CHECK (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid);
CREATE POLICY ads_campaigns_scope ON app.ads_campaigns AS RESTRICTIVE TO ob_tenant_rw
  USING (company_id = ANY (coalesce(nullif(current_setting('app.company_ids', true), '')::uuid[],
                                    '{}'::uuid[])))
  WITH CHECK (company_id = ANY (coalesce(nullif(current_setting('app.company_ids', true), '')::uuid[],
                                         '{}'::uuid[])));

CREATE TABLE app.ads_ad_groups (
  workspace_id uuid NOT NULL REFERENCES app.workspaces (id),
  id uuid NOT NULL,
  company_id uuid NOT NULL,
  profile_id uuid NOT NULL,
  campaign_id uuid NOT NULL,
  amazon_ad_group_id text NOT NULL CHECK (char_length(amazon_ad_group_id) BETWEEN 1 AND 200),
  name text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 500),
  state text NOT NULL CHECK (state IN ('enabled', 'paused', 'archived')),
  default_bid_pence bigint CHECK (default_bid_pence >= 0),
  -- Null: known from a report only, as Amazon lists it no more.
  read_at timestamptz,
  PRIMARY KEY (workspace_id, id),
  CONSTRAINT ads_ad_groups_in_profile UNIQUE (workspace_id, profile_id, id),
  CONSTRAINT ads_ad_groups_amazon UNIQUE (workspace_id, profile_id, amazon_ad_group_id),
  CONSTRAINT ads_ad_groups_profile_fk FOREIGN KEY (workspace_id, profile_id, company_id)
    REFERENCES app.ads_profiles (workspace_id, id, company_id),
  CONSTRAINT ads_ad_groups_campaign_fk FOREIGN KEY (workspace_id, profile_id, campaign_id)
    REFERENCES app.ads_campaigns (workspace_id, profile_id, id)
);
CREATE INDEX ads_ad_groups_by_campaign ON app.ads_ad_groups (workspace_id, profile_id, campaign_id);
ALTER TABLE app.ads_ad_groups ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.ads_ad_groups FORCE ROW LEVEL SECURITY;
CREATE POLICY ads_ad_groups_tenant ON app.ads_ad_groups
  USING (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid)
  WITH CHECK (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid);
CREATE POLICY ads_ad_groups_scope ON app.ads_ad_groups AS RESTRICTIVE TO ob_tenant_rw
  USING (company_id = ANY (coalesce(nullif(current_setting('app.company_ids', true), '')::uuid[],
                                    '{}'::uuid[])))
  WITH CHECK (company_id = ANY (coalesce(nullif(current_setting('app.company_ids', true), '')::uuid[],
                                         '{}'::uuid[])));

-- Keywords, products, categories and Amazon's automatic groups, and what is excluded (negative).
CREATE TABLE app.ads_targets (
  workspace_id uuid NOT NULL REFERENCES app.workspaces (id),
  id uuid NOT NULL,
  company_id uuid NOT NULL,
  profile_id uuid NOT NULL,
  campaign_id uuid NOT NULL,
  -- Null: at campaign level.
  ad_group_id uuid,
  amazon_target_id text NOT NULL CHECK (char_length(amazon_target_id) BETWEEN 1 AND 200),
  negative boolean NOT NULL,
  kind text NOT NULL CHECK (kind IN ('keyword', 'product', 'category', 'auto', 'other')),
  text text NOT NULL CHECK (char_length(text) BETWEEN 1 AND 1000),
  match_type text CHECK (match_type IN ('exact', 'phrase', 'broad')),
  state text NOT NULL CHECK (state IN ('enabled', 'paused', 'archived')),
  bid_pence bigint CHECK (bid_pence >= 0),
  read_at timestamptz,
  PRIMARY KEY (workspace_id, id),
  CONSTRAINT ads_targets_in_profile UNIQUE (workspace_id, profile_id, id),
  CONSTRAINT ads_targets_amazon UNIQUE (workspace_id, profile_id, amazon_target_id),
  CONSTRAINT ads_targets_profile_fk FOREIGN KEY (workspace_id, profile_id, company_id)
    REFERENCES app.ads_profiles (workspace_id, id, company_id),
  CONSTRAINT ads_targets_campaign_fk FOREIGN KEY (workspace_id, profile_id, campaign_id)
    REFERENCES app.ads_campaigns (workspace_id, profile_id, id),
  CONSTRAINT ads_targets_ad_group_fk FOREIGN KEY (workspace_id, profile_id, ad_group_id)
    REFERENCES app.ads_ad_groups (workspace_id, profile_id, id)
);
CREATE INDEX ads_targets_by_campaign
  ON app.ads_targets (workspace_id, profile_id, campaign_id, ad_group_id);
ALTER TABLE app.ads_targets ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.ads_targets FORCE ROW LEVEL SECURITY;
CREATE POLICY ads_targets_tenant ON app.ads_targets
  USING (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid)
  WITH CHECK (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid);
CREATE POLICY ads_targets_scope ON app.ads_targets AS RESTRICTIVE TO ob_tenant_rw
  USING (company_id = ANY (coalesce(nullif(current_setting('app.company_ids', true), '')::uuid[],
                                    '{}'::uuid[])))
  WITH CHECK (company_id = ANY (coalesce(nullif(current_setting('app.company_ids', true), '')::uuid[],
                                         '{}'::uuid[])));

-- ---- What it did, by day -----------------------------------------------------------------------
-- Pence without VAT, days of the click. Reading a day again replaces the day.

CREATE TABLE app.ads_campaign_days (
  workspace_id uuid NOT NULL REFERENCES app.workspaces (id),
  profile_id uuid NOT NULL,
  day date NOT NULL,
  campaign_id uuid NOT NULL,
  company_id uuid NOT NULL,
  impressions bigint NOT NULL CHECK (impressions >= 0),
  clicks bigint NOT NULL CHECK (clicks >= 0),
  spend_pence bigint NOT NULL CHECK (spend_pence >= 0),
  orders bigint NOT NULL CHECK (orders >= 0),
  units bigint NOT NULL CHECK (units >= 0),
  sales_pence bigint NOT NULL CHECK (sales_pence >= 0),
  PRIMARY KEY (workspace_id, profile_id, day, campaign_id),
  CONSTRAINT ads_campaign_days_profile_fk FOREIGN KEY (workspace_id, profile_id, company_id)
    REFERENCES app.ads_profiles (workspace_id, id, company_id),
  CONSTRAINT ads_campaign_days_campaign_fk FOREIGN KEY (workspace_id, profile_id, campaign_id)
    REFERENCES app.ads_campaigns (workspace_id, profile_id, id)
);
ALTER TABLE app.ads_campaign_days ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.ads_campaign_days FORCE ROW LEVEL SECURITY;
CREATE POLICY ads_campaign_days_tenant ON app.ads_campaign_days
  USING (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid)
  WITH CHECK (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid);
CREATE POLICY ads_campaign_days_scope ON app.ads_campaign_days AS RESTRICTIVE TO ob_tenant_rw
  USING (company_id = ANY (coalesce(nullif(current_setting('app.company_ids', true), '')::uuid[],
                                    '{}'::uuid[])))
  WITH CHECK (company_id = ANY (coalesce(nullif(current_setting('app.company_ids', true), '')::uuid[],
                                         '{}'::uuid[])));

CREATE TABLE app.ads_target_days (
  workspace_id uuid NOT NULL REFERENCES app.workspaces (id),
  profile_id uuid NOT NULL,
  day date NOT NULL,
  target_id uuid NOT NULL,
  campaign_id uuid NOT NULL,
  ad_group_id uuid,
  company_id uuid NOT NULL,
  impressions bigint NOT NULL CHECK (impressions >= 0),
  clicks bigint NOT NULL CHECK (clicks >= 0),
  spend_pence bigint NOT NULL CHECK (spend_pence >= 0),
  orders bigint NOT NULL CHECK (orders >= 0),
  units bigint NOT NULL CHECK (units >= 0),
  sales_pence bigint NOT NULL CHECK (sales_pence >= 0),
  PRIMARY KEY (workspace_id, profile_id, day, target_id),
  CONSTRAINT ads_target_days_profile_fk FOREIGN KEY (workspace_id, profile_id, company_id)
    REFERENCES app.ads_profiles (workspace_id, id, company_id),
  CONSTRAINT ads_target_days_target_fk FOREIGN KEY (workspace_id, profile_id, target_id)
    REFERENCES app.ads_targets (workspace_id, profile_id, id)
);
ALTER TABLE app.ads_target_days ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.ads_target_days FORCE ROW LEVEL SECURITY;
CREATE POLICY ads_target_days_tenant ON app.ads_target_days
  USING (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid)
  WITH CHECK (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid);
CREATE POLICY ads_target_days_scope ON app.ads_target_days AS RESTRICTIVE TO ob_tenant_rw
  USING (company_id = ANY (coalesce(nullif(current_setting('app.company_ids', true), '')::uuid[],
                                    '{}'::uuid[])))
  WITH CHECK (company_id = ANY (coalesce(nullif(current_setting('app.company_ids', true), '')::uuid[],
                                         '{}'::uuid[])));

-- What buyers typed. It has no key of Amazon's: `n` numbers the lines of a day.
CREATE TABLE app.ads_term_days (
  workspace_id uuid NOT NULL REFERENCES app.workspaces (id),
  profile_id uuid NOT NULL,
  day date NOT NULL,
  n bigint NOT NULL,
  term text NOT NULL CHECK (char_length(term) BETWEEN 1 AND 1000),
  campaign_id uuid NOT NULL,
  ad_group_id uuid,
  target_id uuid,
  company_id uuid NOT NULL,
  impressions bigint NOT NULL CHECK (impressions >= 0),
  clicks bigint NOT NULL CHECK (clicks >= 0),
  spend_pence bigint NOT NULL CHECK (spend_pence >= 0),
  orders bigint NOT NULL CHECK (orders >= 0),
  units bigint NOT NULL CHECK (units >= 0),
  sales_pence bigint NOT NULL CHECK (sales_pence >= 0),
  PRIMARY KEY (workspace_id, profile_id, day, n),
  CONSTRAINT ads_term_days_profile_fk FOREIGN KEY (workspace_id, profile_id, company_id)
    REFERENCES app.ads_profiles (workspace_id, id, company_id),
  CONSTRAINT ads_term_days_campaign_fk FOREIGN KEY (workspace_id, profile_id, campaign_id)
    REFERENCES app.ads_campaigns (workspace_id, profile_id, id),
  CONSTRAINT ads_term_days_target_fk FOREIGN KEY (workspace_id, profile_id, target_id)
    REFERENCES app.ads_targets (workspace_id, profile_id, id)
);
ALTER TABLE app.ads_term_days ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.ads_term_days FORCE ROW LEVEL SECURITY;
CREATE POLICY ads_term_days_tenant ON app.ads_term_days
  USING (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid)
  WITH CHECK (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid);
CREATE POLICY ads_term_days_scope ON app.ads_term_days AS RESTRICTIVE TO ob_tenant_rw
  USING (company_id = ANY (coalesce(nullif(current_setting('app.company_ids', true), '')::uuid[],
                                    '{}'::uuid[])))
  WITH CHECK (company_id = ANY (coalesce(nullif(current_setting('app.company_ids', true), '')::uuid[],
                                         '{}'::uuid[])));

-- AD-6: per advertised product. The Master SKU is found through the listing when it is read, so a
-- listing that is mapped later counts at once.
CREATE TABLE app.ads_product_days (
  workspace_id uuid NOT NULL REFERENCES app.workspaces (id),
  profile_id uuid NOT NULL,
  day date NOT NULL,
  n bigint NOT NULL,
  campaign_id uuid NOT NULL,
  ad_group_id uuid,
  asin text CHECK (char_length(asin) BETWEEN 1 AND 200),
  seller_sku text CHECK (char_length(seller_sku) BETWEEN 1 AND 200),
  company_id uuid NOT NULL,
  impressions bigint NOT NULL CHECK (impressions >= 0),
  clicks bigint NOT NULL CHECK (clicks >= 0),
  spend_pence bigint NOT NULL CHECK (spend_pence >= 0),
  orders bigint NOT NULL CHECK (orders >= 0),
  units bigint NOT NULL CHECK (units >= 0),
  sales_pence bigint NOT NULL CHECK (sales_pence >= 0),
  PRIMARY KEY (workspace_id, profile_id, day, n),
  CONSTRAINT ads_product_days_profile_fk FOREIGN KEY (workspace_id, profile_id, company_id)
    REFERENCES app.ads_profiles (workspace_id, id, company_id),
  CONSTRAINT ads_product_days_campaign_fk FOREIGN KEY (workspace_id, profile_id, campaign_id)
    REFERENCES app.ads_campaigns (workspace_id, profile_id, id)
);
ALTER TABLE app.ads_product_days ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.ads_product_days FORCE ROW LEVEL SECURITY;
CREATE POLICY ads_product_days_tenant ON app.ads_product_days
  USING (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid)
  WITH CHECK (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid);
CREATE POLICY ads_product_days_scope ON app.ads_product_days AS RESTRICTIVE TO ob_tenant_rw
  USING (company_id = ANY (coalesce(nullif(current_setting('app.company_ids', true), '')::uuid[],
                                    '{}'::uuid[])))
  WITH CHECK (company_id = ANY (coalesce(nullif(current_setting('app.company_ids', true), '')::uuid[],
                                         '{}'::uuid[])));

CREATE TABLE app.ads_coverage (
  workspace_id uuid NOT NULL REFERENCES app.workspaces (id),
  profile_id uuid NOT NULL,
  dataset text NOT NULL CHECK (dataset IN ('campaigns', 'targets', 'search_terms', 'products')),
  company_id uuid NOT NULL,
  from_day date NOT NULL,
  to_day date NOT NULL,
  -- As far back as Amazon keeps it.
  history_done boolean NOT NULL DEFAULT false,
  read_at timestamptz NOT NULL,
  PRIMARY KEY (workspace_id, profile_id, dataset),
  CONSTRAINT ads_coverage_days CHECK (from_day <= to_day),
  CONSTRAINT ads_coverage_profile_fk FOREIGN KEY (workspace_id, profile_id, company_id)
    REFERENCES app.ads_profiles (workspace_id, id, company_id)
);
ALTER TABLE app.ads_coverage ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.ads_coverage FORCE ROW LEVEL SECURITY;
CREATE POLICY ads_coverage_tenant ON app.ads_coverage
  USING (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid)
  WITH CHECK (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid);
CREATE POLICY ads_coverage_scope ON app.ads_coverage AS RESTRICTIVE TO ob_tenant_rw
  USING (company_id = ANY (coalesce(nullif(current_setting('app.company_ids', true), '')::uuid[],
                                    '{}'::uuid[])))
  WITH CHECK (company_id = ANY (coalesce(nullif(current_setting('app.company_ids', true), '')::uuid[],
                                         '{}'::uuid[])));

CREATE TABLE app.ads_settings (
  workspace_id uuid NOT NULL PRIMARY KEY REFERENCES app.workspaces (id),
  negative_min_spend_pence bigint NOT NULL,
  negative_days bigint NOT NULL,
  provisional_days bigint NOT NULL CHECK (provisional_days BETWEEN 3 AND 30),
  rule_wait_days bigint NOT NULL,
  rule_max_changes bigint NOT NULL,
  version bigint NOT NULL DEFAULT 1 CHECK (version >= 1),
  updated_at timestamptz NOT NULL
);
ALTER TABLE app.ads_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.ads_settings FORCE ROW LEVEL SECURITY;
CREATE POLICY ads_settings_tenant ON app.ads_settings
  USING (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid)
  WITH CHECK (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid);

-- ---- The report queue (ADS-4) ------------------------------------------------------------------

CREATE TABLE app.ads_reports (
  workspace_id uuid NOT NULL REFERENCES app.workspaces (id),
  id uuid NOT NULL,
  company_id uuid NOT NULL,
  profile_id uuid NOT NULL,
  channel_account_id uuid NOT NULL,
  -- refresh: the last days, daily. history: older days, with what is left of the day's reports.
  kind text NOT NULL CHECK (kind IN ('refresh', 'history')),
  dataset text NOT NULL CHECK (dataset IN ('campaigns', 'targets', 'search_terms', 'products')),
  from_day date NOT NULL,
  to_day date NOT NULL,
  -- A report that is stored has no row any more: app.ads_coverage says what is held.
  state text NOT NULL DEFAULT 'waiting' CHECK (state IN ('waiting', 'running', 'failed')),
  amazon_report_id text CHECK (char_length(amazon_report_id) <= 200),
  asked_at timestamptz,
  tries bigint NOT NULL DEFAULT 0 CHECK (tries >= 0),
  not_before timestamptz NOT NULL,
  -- A code of ours, never Amazon's words.
  error text CHECK (error ~ '^[a-z_0-9]{1,60}$'),
  created_at timestamptz NOT NULL,
  PRIMARY KEY (workspace_id, id),
  CONSTRAINT ads_reports_once UNIQUE (workspace_id, profile_id, dataset, kind, from_day, to_day),
  CONSTRAINT ads_reports_days CHECK (to_day BETWEEN from_day AND from_day + 119),
  CONSTRAINT ads_reports_profile_fk FOREIGN KEY (workspace_id, profile_id, company_id)
    REFERENCES app.ads_profiles (workspace_id, id, company_id)
);
CREATE INDEX ads_reports_waiting ON app.ads_reports (kind, not_before) WHERE state = 'waiting';
ALTER TABLE app.ads_reports ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.ads_reports FORCE ROW LEVEL SECURITY;
CREATE POLICY ads_reports_tenant ON app.ads_reports
  USING (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid)
  WITH CHECK (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid);
CREATE POLICY ads_reports_scope ON app.ads_reports AS RESTRICTIVE TO ob_tenant_rw
  USING (company_id = ANY (coalesce(nullif(current_setting('app.company_ids', true), '')::uuid[],
                                    '{}'::uuid[])))
  WITH CHECK (company_id = ANY (coalesce(nullif(current_setting('app.company_ids', true), '')::uuid[],
                                         '{}'::uuid[])));

-- Only the functions below read across workspaces, as ob_owner and with their own setting.
CREATE POLICY ads_reports_queue ON app.ads_reports FOR SELECT TO ob_owner
  USING (current_setting('app.ads_queue', true) = 'on');
CREATE POLICY ads_reports_queue_free ON app.ads_reports FOR UPDATE TO ob_owner
  USING (current_setting('app.ads_queue', true) = 'on')
  WITH CHECK (current_setting('app.ads_queue', true) = 'on');
CREATE POLICY ads_accounts_queue ON app.ads_accounts FOR SELECT TO ob_owner
  USING (current_setting('app.ads_queue', true) = 'on');
CREATE POLICY ads_profiles_queue ON app.ads_profiles FOR SELECT TO ob_owner
  USING (current_setting('app.ads_queue', true) = 'on');
CREATE POLICY ads_coverage_queue ON app.ads_coverage FOR SELECT TO ob_owner
  USING (current_setting('app.ads_queue', true) = 'on');

-- The one place for a report, and the day's count (a UTC day). No workspace: it is the platform's.
CREATE TABLE app.ads_report_slot (
  only_one boolean PRIMARY KEY DEFAULT true CHECK (only_one),
  day date NOT NULL,
  sent bigint NOT NULL DEFAULT 0 CHECK (sent >= 0),
  refreshes bigint NOT NULL DEFAULT 0 CHECK (refreshes >= 0),
  holder uuid,
  held_until timestamptz,
  paused_until timestamptz,
  CONSTRAINT ads_report_slot_held CHECK ((holder IS NULL) = (held_until IS NULL))
);
ALTER TABLE app.ads_report_slot ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.ads_report_slot FORCE ROW LEVEL SECURITY;
CREATE POLICY ads_report_slot_definer_only ON app.ads_report_slot TO ob_owner
  USING (true) WITH CHECK (true);
REVOKE ALL ON app.ads_report_slot FROM PUBLIC, ob_tenant_rw;
INSERT INTO app.ads_report_slot (day) VALUES (DATE '2000-01-01');

-- The next report to ask for, and the place with it until p_until; nothing while the place is taken,
-- Amazon asked us to wait, or the day's reports are used up. Daily reports go first, the one whose
-- days are oldest first; history only with what the day's daily reports leave. A range is read from
-- its open end: the queue never leaves a gap between the days held. IDs only.
CREATE FUNCTION app.ads_report_claim(p_now timestamptz, p_until timestamptz, p_cap integer)
  RETURNS TABLE (workspace_id uuid, company_id uuid, channel_account_id uuid, report_id uuid)
  LANGUAGE plpgsql SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $$
#variable_conflict use_column
DECLARE
  slot app.ads_report_slot;
  today date := (p_now AT TIME ZONE 'UTC')::date;
  due bigint;
  next record;
BEGIN
  SELECT * INTO STRICT slot FROM app.ads_report_slot s FOR UPDATE;
  IF slot.day <> today THEN
    UPDATE app.ads_report_slot s SET day = today, sent = 0, refreshes = 0;
    slot.sent := 0;
    slot.refreshes := 0;
  END IF;
  IF slot.held_until > p_now OR slot.paused_until > p_now THEN
    RETURN;
  END IF;
  PERFORM set_config('app.ads_queue', 'on', true);
  IF slot.holder IS NOT NULL THEN
    -- Its job is gone: the report is asked for again, after a wait that doubles with each try. One
    -- that ends its job every time never keeps the others from their turn.
    UPDATE app.ads_reports r
       SET state = 'waiting', amazon_report_id = NULL, asked_at = NULL, error = 'ads_job_lost',
           tries = r.tries + 1,
           not_before = p_now + least(interval '10 minutes' * power(2, least(r.tries, 8)),
                                      interval '12 hours')
     WHERE r.id = slot.holder AND r.state = 'running';
    UPDATE app.ads_report_slot s SET holder = NULL, held_until = NULL;
  END IF;
  -- What today's daily reports still need.
  SELECT greatest(4 * count(*) - slot.refreshes,
                  (SELECT count(*) FROM app.ads_reports r
                    WHERE r.kind = 'refresh' AND r.state = 'waiting'), 0) INTO due
    FROM app.ads_profiles p
    JOIN app.ads_accounts a ON a.workspace_id = p.workspace_id
      AND a.channel_account_id = p.channel_account_id
   WHERE p.picked AND a.deletion_started_at IS NULL;
  SELECT r.workspace_id AS ws, r.company_id AS company, r.channel_account_id AS account, r.id
    INTO next
    FROM app.ads_reports r
    JOIN app.ads_accounts a ON a.workspace_id = r.workspace_id
      AND a.channel_account_id = r.channel_account_id
    LEFT JOIN app.ads_coverage c ON c.workspace_id = r.workspace_id
      AND c.profile_id = r.profile_id AND c.dataset = r.dataset
   WHERE r.state = 'waiting' AND r.not_before <= p_now AND a.deletion_started_at IS NULL
     AND slot.sent < p_cap
     AND (r.kind = 'refresh' OR (c.from_day IS NOT NULL AND slot.sent + due < p_cap))
     AND NOT EXISTS (
       SELECT 1 FROM app.ads_reports o
        WHERE o.workspace_id = r.workspace_id AND o.profile_id = r.profile_id
          AND o.dataset = r.dataset AND o.kind = r.kind AND o.id <> r.id
          AND CASE r.kind WHEN 'refresh' THEN o.from_day < r.from_day ELSE o.to_day > r.to_day END)
   ORDER BY r.kind = 'refresh' DESC,
            CASE WHEN r.kind = 'refresh' THEN c.read_at END NULLS FIRST,
            r.to_day DESC, r.created_at, r.id
   LIMIT 1;
  IF next.id IS NOT NULL THEN
    UPDATE app.ads_reports r SET state = 'running' WHERE r.workspace_id = next.ws AND r.id = next.id;
    UPDATE app.ads_report_slot s SET holder = next.id, held_until = p_until;
    RETURN QUERY SELECT next.ws, next.company, next.account, next.id;
  END IF;
  PERFORM set_config('app.ads_queue', '', true);
END
$$;
REVOKE ALL ON FUNCTION app.ads_report_claim(timestamptz, timestamptz, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.ads_report_claim(timestamptz, timestamptz, integer) TO ob_tenant_rw;

-- Counts one report just before it is sent; false, and it must not be sent, when the place is not
-- this report's any more or the day's reports are used up. A count is never given back.
CREATE FUNCTION app.ads_report_count(p_report uuid, p_refresh boolean, p_now timestamptz,
                                     p_until timestamptz, p_cap integer) RETURNS boolean
  LANGUAGE plpgsql SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  today date := (p_now AT TIME ZONE 'UTC')::date;
BEGIN
  UPDATE app.ads_report_slot s
     SET sent = CASE WHEN s.day = today THEN s.sent ELSE 0 END + 1,
         refreshes = CASE WHEN s.day = today THEN s.refreshes ELSE 0 END + p_refresh::int,
         day = today, held_until = p_until
   WHERE s.holder = p_report AND (CASE WHEN s.day = today THEN s.sent ELSE 0 END) < p_cap;
  RETURN FOUND;
END
$$;
REVOKE ALL ON FUNCTION app.ads_report_count(uuid, boolean, timestamptz, timestamptz, integer)
  FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.ads_report_count(uuid, boolean, timestamptz, timestamptz, integer)
  TO ob_tenant_rw;

-- Keeps the place while Amazon builds the report; false when it went to another one meanwhile.
CREATE FUNCTION app.ads_report_hold(p_report uuid, p_until timestamptz) RETURNS boolean
  LANGUAGE plpgsql SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  UPDATE app.ads_report_slot s SET held_until = p_until WHERE s.holder = p_report;
  RETURN FOUND;
END
$$;
REVOKE ALL ON FUNCTION app.ads_report_hold(uuid, timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.ads_report_hold(uuid, timestamptz) TO ob_tenant_rw;

-- Gives the place back. p_pause: Amazon asked to wait until then, whoever comes next.
CREATE FUNCTION app.ads_report_release(p_report uuid, p_pause timestamptz) RETURNS boolean
  LANGUAGE plpgsql SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  UPDATE app.ads_report_slot s
     SET holder = NULL, held_until = NULL, paused_until = coalesce(p_pause, s.paused_until)
   WHERE s.holder = p_report;
  RETURN FOUND;
END
$$;
REVOKE ALL ON FUNCTION app.ads_report_release(uuid, timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.ads_report_release(uuid, timestamptz) TO ob_tenant_rw;

-- ---- Deletion (AD-5, AMZ-13's rule, DEL-3) -----------------------------------------------------

-- Everything read or uploaded for one profile, in the current workspace. The caller sees only its
-- own companies, as it runs with the caller's rights. Answers the rows per store.
CREATE FUNCTION app.ads_profile_data_purge(p_profile uuid) RETURNS jsonb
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
  FOREACH store IN ARRAY ARRAY['ads_reports', 'ads_coverage', 'ads_term_days', 'ads_product_days',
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
REVOKE ALL ON FUNCTION app.ads_profile_data_purge(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.ads_profile_data_purge(uuid) TO ob_tenant_rw;

-- An Ads account's data in the current workspace, with its profiles and its consent. Nothing of it is
-- a record that must be kept. Safe to run again: the first record of the deletion stands. No app role
-- may call it: ads_account_purge checks first, and a restore calls it for what its journal names.
CREATE FUNCTION app.ads_account_data_purge(p_account uuid, p_at timestamptz) RETURNS jsonb
  LANGUAGE plpgsql SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  workspace uuid := nullif(current_setting('app.workspace_id', true), '')::uuid;
  company uuid;
  profile uuid;
  n bigint;
  gone jsonb := '{}'::jsonb;
BEGIN
  SELECT c.company_id INTO company FROM app.channel_accounts c
   WHERE c.workspace_id = workspace AND c.id = p_account AND c.provider = 'amazon_ads' FOR UPDATE;
  IF company IS NULL THEN
    RAISE EXCEPTION 'ads_account_data_purge needs an Amazon Ads account of this workspace'
      USING ERRCODE = 'OBS01';
  END IF;
  FOR profile IN SELECT p.id FROM app.ads_profiles p
                  WHERE p.workspace_id = workspace AND p.channel_account_id = p_account LOOP
    SELECT coalesce(jsonb_object_agg(k.key, coalesce((gone->>k.key)::bigint, 0) + k.value::bigint),
                    '{}') INTO gone
      FROM jsonb_each_text(app.ads_profile_data_purge(profile)) k;
  END LOOP;
  DELETE FROM app.ads_profiles p WHERE p.workspace_id = workspace AND p.channel_account_id = p_account;
  GET DIAGNOSTICS n = ROW_COUNT;
  gone := gone || jsonb_build_object('ads_profiles', n);
  DELETE FROM app.notifications t
   WHERE t.workspace_id = workspace
     AND (t.channel_account_id = p_account OR t.record_id = p_account::text);
  GET DIAGNOSTICS n = ROW_COUNT;
  gone := gone || jsonb_build_object('notifications', n);
  DELETE FROM app.outbound_writes w
   WHERE w.workspace_id = workspace AND w.channel_account_id = p_account;
  GET DIAGNOSTICS n = ROW_COUNT;
  gone := gone || jsonb_build_object('outbound_writes', n);
  DELETE FROM app.api_usage_daily u
   WHERE u.workspace_id = workspace AND u.channel_account_id = p_account;
  GET DIAGNOSTICS n = ROW_COUNT;
  gone := gone || jsonb_build_object('api_usage_daily', n);
  DELETE FROM app.oauth_states o WHERE o.workspace_id = workspace AND o.channel_account_id = p_account;
  GET DIAGNOSTICS n = ROW_COUNT;
  gone := gone || jsonb_build_object('oauth_states', n);
  DELETE FROM app.credentials c WHERE c.workspace_id = workspace AND c.channel_account_id = p_account;
  GET DIAGNOSTICS n = ROW_COUNT;
  gone := gone || jsonb_build_object('credentials', n);
  INSERT INTO app.account_deletions
    (workspace_id, channel_account_id, company_id, deleted_at, deleted, kept)
  VALUES (workspace, p_account, company, p_at, gone, '{}'::jsonb)
  ON CONFLICT (workspace_id, channel_account_id) DO NOTHING;
  RETURN gone;
END
$$;
REVOKE ALL ON FUNCTION app.ads_account_data_purge(uuid, timestamptz) FROM PUBLIC;

CREATE FUNCTION app.ads_account_purge(p_account uuid, p_at timestamptz) RETURNS jsonb
  LANGUAGE plpgsql SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  PERFORM 1 FROM app.ads_accounts a
    WHERE a.workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid
      AND a.channel_account_id = p_account AND a.deleted_at IS NOT NULL
      FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'ads_account_purge needs an account marked deleted in this workspace'
      USING ERRCODE = 'OBS01';
  END IF;
  RETURN app.ads_account_data_purge(p_account, p_at);
END
$$;
REVOKE ALL ON FUNCTION app.ads_account_purge(uuid, timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.ads_account_purge(uuid, timestamptz) TO ob_worker;

-- ---- Amazon's invoice for the adverts (ADR-116 11) ---------------------------------------------

ALTER TABLE app.expenses ADD COLUMN ad_invoice boolean NOT NULL DEFAULT false;
ALTER TABLE app.recurring_expenses ADD COLUMN ad_invoice boolean NOT NULL DEFAULT false;
-- One mark at most. 0113 validates both.
ALTER TABLE app.expenses ADD CONSTRAINT expenses_one_mark
  CHECK (NOT (carrier_invoice AND ad_invoice)) NOT VALID;
ALTER TABLE app.recurring_expenses ADD CONSTRAINT recurring_expenses_one_mark
  CHECK (NOT (carrier_invoice AND ad_invoice)) NOT VALID;

-- ---- A connect that has started (ADS-2) --------------------------------------------------------

-- The states that start a new account now serve Amazon Ads too. A state works at its own provider's
-- return address only, and an Ads one takes no place among Amazon's 25 sellers (AMZ-2).
ALTER TABLE app.amazon_connect_states ADD COLUMN provider text NOT NULL DEFAULT 'amazon'
  CONSTRAINT amazon_connect_states_provider CHECK (provider IN ('amazon', 'amazon_ads'));

CREATE OR REPLACE FUNCTION app.amazon_places_taken(p_now timestamptz) RETURNS bigint
  LANGUAGE plpgsql SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  taken bigint;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended('app.amazon_places', 0));
  PERFORM set_config('app.amazon_count', 'on', true);
  SELECT (SELECT count(*) FROM app.amazon_accounts a WHERE a.selling_partner_id IS NOT NULL)
       + (SELECT count(*) FROM app.amazon_connect_states s
           WHERE s.used_at IS NULL AND s.expires_at > p_now AND s.provider = 'amazon')
    INTO taken;
  PERFORM set_config('app.amazon_count', '', true);
  RETURN taken;
END
$$;
