-- migrate: no-transaction
-- 0135 the database keeps one eBay shop to one account (T-2107, ADR-123; ADR-047). Runs as ob_owner,
-- outside a transaction, one statement at a time. Idempotent; the runner rebuilds an index a failed
-- run left invalid, so a repeat is safe.

SET lock_timeout = '1s';
-- A CONCURRENTLY build waits for running transactions and scans the table twice: a wide limit.
SET statement_timeout = '15min';

-- In one workspace, also while the account that has the shop is disconnected.
CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS ebay_accounts_one_shop
  ON app.ebay_accounts (workspace_id, ebay_user_id) WHERE ebay_user_id IS NOT NULL;

-- In all workspaces together, while it is connected. A unique index sees every workspace's rows
-- whatever row-level security lets the caller see, and says nothing of whose row was in the way.
CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS ebay_accounts_connected_shop
  ON app.ebay_accounts (ebay_user_id) WHERE connected;
