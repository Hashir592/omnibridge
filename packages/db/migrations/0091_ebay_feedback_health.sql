-- 0091 eBay seller feedback and seller standards (T-1502; CS-3, HLT-2, HLT-4, HLT-5). Runs as
-- ob_owner. Expand only: new tables, and nullable columns on ebay_accounts.
--
-- * ebay_feedback: what buyers left in the last 12 months, and the seller's one public reply. The
--   buyer's username is in db-pii behind pii_ref only (DP-5), for 30 days after it was left; an email
--   address or phone number in a comment is taken out before it is stored. seen_at is the last read
--   that had it: one that two full reads no longer have was removed by eBay.
-- * ebay_standards_snapshots: per account and cycle, one reading a London day; the newest is the card.
--   No level: eBay had no profile for this seller that day.
-- * ebay_accounts: eBay's own feedback counts, and when each was read or could not be.

SET LOCAL lock_timeout = '1s';
SET LOCAL statement_timeout = '30s';

ALTER TABLE app.ebay_accounts ADD COLUMN feedback_read_at timestamptz;
ALTER TABLE app.ebay_accounts ADD COLUMN feedback_full_at timestamptz;
ALTER TABLE app.ebay_accounts ADD COLUMN feedback_counts jsonb;
ALTER TABLE app.ebay_accounts ADD COLUMN standards_read_at timestamptz;
ALTER TABLE app.ebay_accounts ADD COLUMN standards_failed_at timestamptz;

CREATE TABLE app.ebay_feedback (
  workspace_id uuid NOT NULL REFERENCES app.workspaces (id),
  id uuid NOT NULL,
  channel_account_id uuid NOT NULL,
  company_id uuid NOT NULL,
  external_id text NOT NULL CHECK (char_length(external_id) BETWEEN 1 AND 40),
  rating text NOT NULL CHECK (rating IN ('positive', 'neutral', 'negative', 'withdrawn')),
  comment text CHECK (char_length(comment) BETWEEN 1 AND 2000),
  left_at timestamptz NOT NULL,
  item_id text CHECK (char_length(item_id) BETWEEN 1 AND 40),
  item_title text CHECK (char_length(item_title) BETWEEN 1 AND 500),
  pii_ref uuid,
  order_id uuid,
  -- When its order was last looked for: only a newer order is asked about again.
  order_checked_at timestamptz,
  reply_text text CHECK (char_length(reply_text) BETWEEN 1 AND 2000),
  -- Null for a reply written on eBay.
  reply_by uuid REFERENCES app.users (id),
  reply_at timestamptz,
  reply_state text CHECK (reply_state IN ('sending', 'sent', 'failed')),
  reply_write_id uuid,
  first_seen_at timestamptz NOT NULL,
  seen_at timestamptz NOT NULL,
  PRIMARY KEY (workspace_id, id),
  CONSTRAINT ebay_feedback_external UNIQUE (workspace_id, channel_account_id, external_id),
  CONSTRAINT ebay_feedback_reply CHECK ((reply_text IS NULL) = (reply_state IS NULL)),
  CONSTRAINT ebay_feedback_order_fk FOREIGN KEY (workspace_id, order_id)
    REFERENCES app.orders (workspace_id, id),
  CONSTRAINT ebay_feedback_reply_write_fk FOREIGN KEY (workspace_id, reply_write_id)
    REFERENCES app.outbound_writes (workspace_id, id),
  CONSTRAINT ebay_feedback_account_fk FOREIGN KEY (workspace_id, channel_account_id)
    REFERENCES app.channel_accounts (workspace_id, id),
  CONSTRAINT ebay_feedback_company_fk FOREIGN KEY (workspace_id, company_id)
    REFERENCES app.companies (workspace_id, id)
);
ALTER TABLE app.ebay_feedback ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.ebay_feedback FORCE ROW LEVEL SECURITY;
CREATE POLICY ebay_feedback_tenant ON app.ebay_feedback
  USING (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid)
  WITH CHECK (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid);
CREATE POLICY ebay_feedback_scope ON app.ebay_feedback AS RESTRICTIVE TO ob_tenant_rw
  USING (company_id = ANY (coalesce(nullif(current_setting('app.company_ids', true), '')::uuid[],
                                    '{}'::uuid[])))
  WITH CHECK (company_id = ANY (coalesce(nullif(current_setting('app.company_ids', true), '')::uuid[],
                                         '{}'::uuid[])));

CREATE INDEX ebay_feedback_newest ON app.ebay_feedback (workspace_id, left_at DESC, id);
-- A deletion run names its records by reference (DEL-1).
CREATE UNIQUE INDEX ebay_feedback_pii_ref ON app.ebay_feedback (workspace_id, pii_ref)
  WHERE pii_ref IS NOT NULL;
CREATE INDEX ebay_feedback_reply_write ON app.ebay_feedback (workspace_id, reply_write_id)
  WHERE reply_write_id IS NOT NULL;

CREATE TABLE app.ebay_standards_snapshots (
  workspace_id uuid NOT NULL REFERENCES app.workspaces (id),
  channel_account_id uuid NOT NULL,
  company_id uuid NOT NULL,
  cycle text NOT NULL CHECK (cycle IN ('current', 'projected')),
  day date NOT NULL,
  level text CHECK (level IN ('top_rated', 'above_standard', 'below_standard')),
  evaluated_at timestamptz,
  -- The month this evaluation is for, YYYY-MM.
  month text CHECK (month ~ '^[0-9]{4}-[0-9]{2}$'),
  -- Per rate: percent, count, of, level, and the first and last day eBay counted.
  metrics jsonb CHECK (jsonb_typeof(metrics) = 'object'),
  parser_version bigint NOT NULL,
  captured_at timestamptz NOT NULL,
  PRIMARY KEY (workspace_id, channel_account_id, cycle, day),
  CONSTRAINT ebay_standards_snapshots_figures CHECK ((level IS NULL) = (metrics IS NULL)),
  CONSTRAINT ebay_standards_snapshots_account_fk FOREIGN KEY (workspace_id, channel_account_id)
    REFERENCES app.channel_accounts (workspace_id, id),
  CONSTRAINT ebay_standards_snapshots_company_fk FOREIGN KEY (workspace_id, company_id)
    REFERENCES app.companies (workspace_id, id)
);
ALTER TABLE app.ebay_standards_snapshots ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.ebay_standards_snapshots FORCE ROW LEVEL SECURITY;
CREATE POLICY ebay_standards_snapshots_tenant ON app.ebay_standards_snapshots
  USING (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid)
  WITH CHECK (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid);
CREATE POLICY ebay_standards_snapshots_scope ON app.ebay_standards_snapshots AS RESTRICTIVE TO ob_tenant_rw
  USING (company_id = ANY (coalesce(nullif(current_setting('app.company_ids', true), '')::uuid[],
                                    '{}'::uuid[])))
  WITH CHECK (company_id = ANY (coalesce(nullif(current_setting('app.company_ids', true), '')::uuid[],
                                         '{}'::uuid[])));
REVOKE DELETE ON app.ebay_standards_snapshots FROM ob_tenant_rw;
