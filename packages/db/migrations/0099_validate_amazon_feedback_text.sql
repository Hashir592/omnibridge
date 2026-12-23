-- 0099 validates the rule 0098 added NOT VALID to amazon_feedback (T-1806). Runs as ob_owner, in its
-- own transaction so the check does not hold 0098's locks. Every row meets it: the column is new.

SET LOCAL lock_timeout = '1s';
SET LOCAL statement_timeout = '30s';

ALTER TABLE app.amazon_feedback VALIDATE CONSTRAINT amazon_feedback_text_removed;
