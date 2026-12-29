-- 0133 one eBay shop is one account (T-2107, ADR-123; EBAY-1, EBAY-4, EBAY-11). Runs as ob_owner.
-- Expand only: new columns with defaults that the app version before this one never writes.
--
-- * ebay_user_id: eBay's own fixed ID of the shop (getUser), never the username, which can change. It
--   is on the row app.account_data_purge already deletes, so it goes with the account's data.
-- * checked_credential_id: the stored sign-in that eBay named that shop for. Any newer sign-in is
--   another row of app.credentials, so it is unproven until eBay has been asked again. No foreign key:
--   the sign-in is deleted before this row is.
-- * connected: this account holds the shop, so no other workspace may (0135's index).
-- * refused, refused_account_id: why the last sign-in was refused, and which account of the same
--   workspace the shop already is. Never anything about another workspace.

SET LOCAL lock_timeout = '1s';
SET LOCAL statement_timeout = '30s';

ALTER TABLE app.ebay_accounts ADD COLUMN ebay_user_id text;
ALTER TABLE app.ebay_accounts ADD COLUMN checked_credential_id uuid;
ALTER TABLE app.ebay_accounts ADD COLUMN connected boolean NOT NULL DEFAULT false;
ALTER TABLE app.ebay_accounts ADD COLUMN refused text;
ALTER TABLE app.ebay_accounts ADD COLUMN refused_account_id uuid;

-- NOT VALID: existing rows are not scanned under this lock; 0134 validates.
ALTER TABLE app.ebay_accounts ADD CONSTRAINT ebay_accounts_shop_check
  CHECK (char_length(ebay_user_id) BETWEEN 1 AND 200) NOT VALID;
ALTER TABLE app.ebay_accounts ADD CONSTRAINT ebay_accounts_connected_check
  CHECK (NOT connected OR ebay_user_id IS NOT NULL) NOT VALID;
ALTER TABLE app.ebay_accounts ADD CONSTRAINT ebay_accounts_refused_check
  CHECK (refused IN ('already_connected', 'connected_elsewhere', 'other_shop')
         AND (refused_account_id IS NULL OR refused = 'already_connected')) NOT VALID;
ALTER TABLE app.ebay_accounts ADD CONSTRAINT ebay_accounts_refused_account_fk
  FOREIGN KEY (workspace_id, refused_account_id)
  REFERENCES app.channel_accounts (workspace_id, id) NOT VALID;

-- However an account is disconnected, by this app version or the one before it, it lets its shop go
-- for other workspaces. Its own workspace still knows it by ebay_user_id.
CREATE FUNCTION app.ebay_shop_released() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  UPDATE app.ebay_accounts e
     SET connected = false, refused = NULL, refused_account_id = NULL
   WHERE e.workspace_id = NEW.workspace_id AND e.channel_account_id = NEW.id;
  RETURN NULL;
END
$$;
CREATE TRIGGER channel_accounts_shop_released AFTER UPDATE OF archived_at ON app.channel_accounts
  FOR EACH ROW
  WHEN (NEW.provider = 'ebay' AND OLD.archived_at IS NULL AND NEW.archived_at IS NOT NULL)
  EXECUTE FUNCTION app.ebay_shop_released();
