-- 0118 the seller accounts an Ads profile belonged to before (AD-6, F-M19-milestone-01; ADR-120).
-- Runs as ob_owner. A payout charge for adverts is left out of the costs when the reports hold those
-- adverts, and the profile's seller account says whose payout it is. After a disconnect the same
-- seller comes back as a new channel account and the profile points there, while the old payouts stay
-- with the old account. So the old one is kept here: its ID only, never the seller's.

SET LOCAL lock_timeout = '1s';
SET LOCAL statement_timeout = '30s';

CREATE TABLE app.ads_profile_sellers (
  workspace_id uuid NOT NULL REFERENCES app.workspaces (id),
  profile_id uuid NOT NULL,
  amazon_account_id uuid NOT NULL,
  company_id uuid NOT NULL,
  PRIMARY KEY (workspace_id, profile_id, amazon_account_id),
  CONSTRAINT ads_profile_sellers_profile_fk FOREIGN KEY (workspace_id, profile_id, company_id)
    REFERENCES app.ads_profiles (workspace_id, id, company_id) ON DELETE CASCADE,
  CONSTRAINT ads_profile_sellers_account_fk FOREIGN KEY (workspace_id, amazon_account_id)
    REFERENCES app.channel_accounts (workspace_id, id)
);
ALTER TABLE app.ads_profile_sellers ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.ads_profile_sellers FORCE ROW LEVEL SECURITY;
CREATE POLICY ads_profile_sellers_tenant ON app.ads_profile_sellers
  USING (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid)
  WITH CHECK (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid);
CREATE POLICY ads_profile_sellers_scope ON app.ads_profile_sellers AS RESTRICTIVE TO ob_tenant_rw
  USING (company_id = ANY (coalesce(nullif(current_setting('app.company_ids', true), '')::uuid[],
                                    '{}'::uuid[])))
  WITH CHECK (company_id = ANY (coalesce(nullif(current_setting('app.company_ids', true), '')::uuid[],
                                         '{}'::uuid[])));
-- A row goes with its profile, never on its own.
REVOKE UPDATE, DELETE ON app.ads_profile_sellers FROM ob_tenant_rw;

-- Whoever points a profile elsewhere: the account before is kept once its seller has left. One that
-- is still connected was the wrong one, and its adverts are its own again.
CREATE FUNCTION app.ads_profile_seller_kept() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  INSERT INTO app.ads_profile_sellers (workspace_id, profile_id, amazon_account_id, company_id)
  SELECT OLD.workspace_id, OLD.id, c.id, OLD.company_id
    FROM app.channel_accounts c
    LEFT JOIN app.amazon_accounts a ON a.workspace_id = c.workspace_id AND a.channel_account_id = c.id
   WHERE c.workspace_id = OLD.workspace_id AND c.id = OLD.amazon_account_id
     AND (c.archived_at IS NOT NULL OR a.deletion_started_at IS NOT NULL)
  ON CONFLICT DO NOTHING;
  RETURN NULL;
END
$$;
REVOKE ALL ON FUNCTION app.ads_profile_seller_kept() FROM PUBLIC;
CREATE TRIGGER ads_profiles_seller_kept AFTER UPDATE OF amazon_account_id ON app.ads_profiles
  FOR EACH ROW WHEN (OLD.amazon_account_id IS NOT NULL
                     AND NEW.amazon_account_id IS DISTINCT FROM OLD.amazon_account_id)
  EXECUTE FUNCTION app.ads_profile_seller_kept();
