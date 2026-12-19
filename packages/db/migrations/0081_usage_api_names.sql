-- 0081 usage rows take Amazon's operation names (T-1801: RL-5, AMZ-9). Runs as ob_owner. Expand
-- only: the API name check is widened to the one app.amazon_rate_buckets already has, so a name
-- such as sellers.getMarketplaceParticipations is counted under the name its governor bucket uses.
-- Every name the previous version writes still passes. The new check is added NOT VALID and
-- validated by 0082.

SET LOCAL lock_timeout = '1s';
SET LOCAL statement_timeout = '30s';

-- Replaced below by a wider check: every name it allowed still passes.
-- waiver: replaced by api_usage_daily_api_check; ADR-104
-- squawk-ignore ban-drop-constraint
ALTER TABLE app.api_usage_daily DROP CONSTRAINT api_usage_daily_api_check;
ALTER TABLE app.api_usage_daily ADD CONSTRAINT api_usage_daily_api_check
  CHECK (api ~ '^[a-z][A-Za-z0-9_.-]{0,63}$') NOT VALID;
