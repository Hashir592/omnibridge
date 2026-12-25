-- 0116 validates 0115's checks on app.ads_changes (T-1903, AD-3), in a transaction of its own so that
-- the table is not locked while it is read. Runs as ob_owner. Every row passes: no rule made an edit
-- before 0115, and the list of problems only grew.

SET LOCAL lock_timeout = '1s';
SET LOCAL statement_timeout = '5min';

ALTER TABLE app.ads_changes VALIDATE CONSTRAINT ads_changes_rule;
ALTER TABLE app.ads_changes VALIDATE CONSTRAINT ads_changes_rule_fk;
ALTER TABLE app.ads_changes VALIDATE CONSTRAINT ads_changes_problem_check;
