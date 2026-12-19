-- 0082 validates the API name check 0081 added NOT VALID (T-1801: RL-5). Runs as ob_owner, in its
-- own transaction: VALIDATE scans the usage rows under SHARE UPDATE EXCLUSIVE, which blocks
-- neither reads nor writes.

SET LOCAL lock_timeout = '1s';
SET LOCAL statement_timeout = '5min';

ALTER TABLE app.api_usage_daily VALIDATE CONSTRAINT api_usage_daily_api_check;
