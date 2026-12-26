-- 0121 validates 0120's NOT VALID rule (T-0205). Runs as ob_owner.

SET LOCAL lock_timeout = '1s';
SET LOCAL statement_timeout = '30s';

ALTER TABLE app.workspaces VALIDATE CONSTRAINT workspaces_setup_skipped;
