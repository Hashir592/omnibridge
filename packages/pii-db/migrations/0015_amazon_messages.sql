-- 0015 Amazon buyer messages (T-1803: CS-6, DP-5, DEL-1). Runs as vault_owner. Expand only: a new
-- kind of record, its four fields and one new table.
--
-- A buyer's message is a record like an eBay one. A file they sent is PII too: it lives in the vault's
-- own volume beside the labels, encrypted under the workspace's data key, and is never backed up.
-- This row holds IDs and a size only. A file has no date of its own: it goes with its message, in the
-- same deletion run, and a row whose message is gone is swept every hour. After a restore the rows
-- point at files that are not there; apply-tombstones.sql empties the table.

SET LOCAL lock_timeout = '1s';
SET LOCAL statement_timeout = '30s';

-- The two lists are widened, never narrowed: what the app version still running writes passes both.
ALTER TABLE vault.records ADD CONSTRAINT records_kinds
  CHECK (kind IN ('buyer_contact', 'ebay_message', 'ebay_feedback', 'amazon_message')) NOT VALID;
-- waiver: replaced by records_kinds; T-1803
-- squawk-ignore ban-drop-constraint
ALTER TABLE vault.records DROP CONSTRAINT records_kind_check;

ALTER TABLE vault.record_fields ADD CONSTRAINT record_fields_names
  CHECK (field IN (
    'name', 'email', 'phone', 'address_line1', 'address_line2', 'address_line3', 'city', 'county',
    'postcode', 'country', 'delivery_instructions', 'channel_buyer_id', 'channel_username',
    'message_body', 'sender_username', 'buyer_username',
    'subject', 'sender_address', 'buyer_address', 'file_names')) NOT VALID;
-- waiver: replaced by record_fields_names; T-1803
-- squawk-ignore ban-drop-constraint
ALTER TABLE vault.record_fields DROP CONSTRAINT record_fields_field_check;

CREATE TABLE vault.message_files (
  workspace_id uuid NOT NULL,
  file_id uuid NOT NULL,
  -- The message it came with. No foreign key: the deletion run deletes the record first, then its files.
  pii_ref uuid NOT NULL,
  bytes bigint NOT NULL CHECK (bytes BETWEEN 1 AND 10485760),
  created_at timestamptz NOT NULL,
  PRIMARY KEY (workspace_id, file_id)
);
CREATE INDEX message_files_message ON vault.message_files (workspace_id, pii_ref);
ALTER TABLE vault.message_files ENABLE ROW LEVEL SECURITY;
ALTER TABLE vault.message_files FORCE ROW LEVEL SECURITY;
CREATE POLICY message_files_tenant ON vault.message_files
  USING (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid)
  WITH CHECK (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid);
-- Stored once and never rewritten; it is only ever deleted.
REVOKE UPDATE ON vault.message_files FROM vault_app;
-- Invariant 10: a hard DELETE is followed by VACUUM, which needs MAINTAIN (PostgreSQL 17+).
GRANT MAINTAIN ON vault.message_files TO vault_app;
