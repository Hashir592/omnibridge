-- 0094 validates the rule 0093 added NOT VALID to ebay_feedback (T-1805). Runs as ob_owner, in its own
-- transaction so the check does not hold 0093's locks. Every row meets it: the column is new.

SET LOCAL lock_timeout = '1s';
SET LOCAL statement_timeout = '30s';

ALTER TABLE app.ebay_feedback VALIDATE CONSTRAINT ebay_feedback_text_removed;
