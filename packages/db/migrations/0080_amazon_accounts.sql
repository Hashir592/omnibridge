-- 0080 Amazon seller accounts (T-1801: AMZ-2, AMZ-6, AMZ-7, AMZ-8, AMZ-12, AMZ-13, ADR-104 2 and 6).
-- Runs as ob_owner. Expand only: two new tables (the accounts, and the OAuth states that start a
-- new one) and one function.
--
-- One row per Amazon channel account that a seller has authorised. Amazon's public ID of the seller
-- is unique across the whole database (AMZ-7): the index answers "taken" and nothing about where.
-- It goes with the account's data on day 10 (AMZ-13), or when the first call shows that the token is
-- not that seller's, and is then free again.
--
-- authorised_at: the last time the seller authorised. checked_at: when the first call proved the
-- present token; null while it has not, and nothing syncs until then. uk_confirmed_at: the first
-- time the UK marketplace was confirmed (AMZ-6 6).

SET LOCAL lock_timeout = '1s';
SET LOCAL statement_timeout = '30s';

CREATE TABLE app.amazon_accounts (
  workspace_id uuid NOT NULL REFERENCES app.workspaces (id),
  channel_account_id uuid NOT NULL,
  company_id uuid NOT NULL,
  selling_partner_id text CHECK (selling_partner_id ~ '^[A-Z0-9]{8,32}$'),
  authorised_at timestamptz NOT NULL,
  checked_at timestamptz,
  uk_confirmed_at timestamptz,
  deletion_cause text CHECK (deletion_cause IN ('revoked', 'disconnected')),
  deletion_started_at timestamptz,
  deleted_at timestamptz,
  created_at timestamptz NOT NULL,
  PRIMARY KEY (workspace_id, channel_account_id),
  CONSTRAINT amazon_accounts_seller UNIQUE (selling_partner_id),
  CONSTRAINT amazon_accounts_clock
    CHECK ((deletion_cause IS NULL) = (deletion_started_at IS NULL)),
  CONSTRAINT amazon_accounts_deleted
    CHECK (deleted_at IS NULL OR (deletion_started_at IS NOT NULL AND selling_partner_id IS NULL)),
  CONSTRAINT amazon_accounts_account_fk FOREIGN KEY (workspace_id, channel_account_id)
    REFERENCES app.channel_accounts (workspace_id, id),
  CONSTRAINT amazon_accounts_company_fk FOREIGN KEY (workspace_id, company_id)
    REFERENCES app.companies (workspace_id, id)
);
ALTER TABLE app.amazon_accounts ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.amazon_accounts FORCE ROW LEVEL SECURITY;
CREATE POLICY amazon_accounts_tenant ON app.amazon_accounts
  USING (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid)
  WITH CHECK (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid);
CREATE POLICY amazon_accounts_scope ON app.amazon_accounts AS RESTRICTIVE TO ob_tenant_rw
  USING (company_id = ANY (coalesce(nullif(current_setting('app.company_ids', true), '')::uuid[],
                                    '{}'::uuid[])))
  WITH CHECK (company_id = ANY (coalesce(nullif(current_setting('app.company_ids', true), '')::uuid[],
                                         '{}'::uuid[])));
-- The count below reads every row, as ob_owner, and nothing else does.
CREATE POLICY amazon_accounts_count ON app.amazon_accounts FOR SELECT TO ob_owner
  USING (current_setting('app.amazon_count', true) = 'on');
-- The row goes with its account, never on its own.
REVOKE DELETE ON app.amazon_accounts FROM ob_tenant_rw;

-- AMZ-2: sellers authorised across all workspaces. A number only: no ID, no workspace.
CREATE FUNCTION app.amazon_authorisations() RETURNS bigint
  LANGUAGE plpgsql SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  used bigint;
BEGIN
  PERFORM set_config('app.amazon_count', 'on', true);
  SELECT count(*) INTO used FROM app.amazon_accounts a WHERE a.selling_partner_id IS NOT NULL;
  PERFORM set_config('app.amazon_count', '', true);
  RETURN used;
END
$$;
REVOKE ALL ON FUNCTION app.amazon_authorisations() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.amazon_authorisations() TO ob_tenant_rw;

-- AMZ-6 (1): a state that starts a new Amazon account carries the company and the name; the
-- account itself is made when Amazon sends the seller back. These states have their own table:
-- app.oauth_states keeps naming an existing account, unchanged, so the previous version reads it
-- as before. Single use, a SHA-256 hash of the state, 10 minutes, as app.oauth_states.
CREATE TABLE app.amazon_connect_states (
  workspace_id uuid NOT NULL REFERENCES app.workspaces (id),
  state_hash bytea NOT NULL CHECK (octet_length(state_hash) = 32),
  company_id uuid NOT NULL,
  display_name text NOT NULL CHECK (char_length(display_name) BETWEEN 1 AND 100),
  user_id uuid NOT NULL,
  created_at timestamptz NOT NULL,
  expires_at timestamptz NOT NULL,
  used_at timestamptz,
  PRIMARY KEY (workspace_id, state_hash),
  CONSTRAINT amazon_connect_states_company_fk FOREIGN KEY (workspace_id, company_id)
    REFERENCES app.companies (workspace_id, id)
);
CREATE INDEX amazon_connect_states_expiry ON app.amazon_connect_states (workspace_id, expires_at);
ALTER TABLE app.amazon_connect_states ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.amazon_connect_states FORCE ROW LEVEL SECURITY;
CREATE POLICY amazon_connect_states_tenant ON app.amazon_connect_states
  USING (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid)
  WITH CHECK (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid);
CREATE POLICY amazon_connect_states_scope ON app.amazon_connect_states AS RESTRICTIVE
  TO ob_tenant_rw
  USING (company_id = ANY (coalesce(nullif(current_setting('app.company_ids', true), '')::uuid[],
                                    '{}'::uuid[])))
  WITH CHECK (company_id = ANY (coalesce(nullif(current_setting('app.company_ids', true), '')::uuid[],
                                         '{}'::uuid[])));
