-- 0104 validates the key 0103 added NOT VALID to notifications (T-1401). Runs as ob_owner, in its own
-- migration, so that writes go on while the rows are read.

SET LOCAL lock_timeout = '1s';
SET LOCAL statement_timeout = '5min';

ALTER TABLE app.notifications VALIDATE CONSTRAINT notifications_user_fk;
