-- 0113 validates 0112's checks (T-1901, ADR-116 11), in a transaction of its own so that no table is
-- locked while it is read. Runs as ob_owner. Every row passes: the column is new and false.

SET LOCAL lock_timeout = '1s';
SET LOCAL statement_timeout = '5min';

ALTER TABLE app.expenses VALIDATE CONSTRAINT expenses_one_mark;
ALTER TABLE app.recurring_expenses VALIDATE CONSTRAINT recurring_expenses_one_mark;
