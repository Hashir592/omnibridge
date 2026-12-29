-- 0134 validates 0133's NOT VALID rules (T-2107). Runs as ob_owner.
SET LOCAL lock_timeout = '1s';
SET LOCAL statement_timeout = '60s';

ALTER TABLE app.ebay_accounts VALIDATE CONSTRAINT ebay_accounts_shop_check;
ALTER TABLE app.ebay_accounts VALIDATE CONSTRAINT ebay_accounts_connected_check;
ALTER TABLE app.ebay_accounts VALIDATE CONSTRAINT ebay_accounts_refused_check;
ALTER TABLE app.ebay_accounts VALIDATE CONSTRAINT ebay_accounts_refused_account_fk;
