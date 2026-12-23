-- 0090 eBay messages (T-1502; CS-1, CS-2, DP-5). Runs as ob_owner. Expand only: new tables.
--
-- * ebay_accounts: per eBay account, the seller's own eBay username (which side of a conversation is
--   ours) and when eBay was last read.
-- * ebay_conversations: what stays of a conversation: dates, the listing, the order, read and archived
--   (CS-2). eBay's title is never kept: it can name the buyer. deleted_through is the newest message
--   whose text was deleted; nothing up to it is ever stored again.
-- * ebay_messages: who wrote and when. The text and the buyer's username are in db-pii behind pii_ref
--   only (DP-5); the row goes when its text does, so a conversation without rows has no content.
--   For a reply written here, state says how far the reply has got, and client_ref makes a resend harmless.
-- * reply_templates: the workspace's saved replies, in its own order.

SET LOCAL lock_timeout = '1s';
SET LOCAL statement_timeout = '30s';

CREATE TABLE app.ebay_accounts (
  workspace_id uuid NOT NULL REFERENCES app.workspaces (id),
  channel_account_id uuid NOT NULL,
  company_id uuid NOT NULL,
  username text CHECK (char_length(username) BETWEEN 1 AND 100),
  messages_read_at timestamptz,
  -- The last read of all 30 days, which also brings what was read or archived on eBay.
  messages_full_at timestamptz,
  PRIMARY KEY (workspace_id, channel_account_id),
  CONSTRAINT ebay_accounts_account_fk FOREIGN KEY (workspace_id, channel_account_id)
    REFERENCES app.channel_accounts (workspace_id, id),
  CONSTRAINT ebay_accounts_company_fk FOREIGN KEY (workspace_id, company_id)
    REFERENCES app.companies (workspace_id, id)
);
ALTER TABLE app.ebay_accounts ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.ebay_accounts FORCE ROW LEVEL SECURITY;
CREATE POLICY ebay_accounts_tenant ON app.ebay_accounts
  USING (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid)
  WITH CHECK (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid);
CREATE POLICY ebay_accounts_scope ON app.ebay_accounts AS RESTRICTIVE TO ob_tenant_rw
  USING (company_id = ANY (coalesce(nullif(current_setting('app.company_ids', true), '')::uuid[],
                                    '{}'::uuid[])))
  WITH CHECK (company_id = ANY (coalesce(nullif(current_setting('app.company_ids', true), '')::uuid[],
                                         '{}'::uuid[])));
REVOKE DELETE ON app.ebay_accounts FROM ob_tenant_rw;

CREATE TABLE app.ebay_conversations (
  workspace_id uuid NOT NULL REFERENCES app.workspaces (id),
  id uuid NOT NULL,
  company_id uuid NOT NULL,
  external_id text NOT NULL CHECK (char_length(external_id) BETWEEN 1 AND 160),
  item_id text CHECK (char_length(item_id) BETWEEN 1 AND 40),
  order_id uuid,
  -- When its order was last looked for: only a newer order is asked about again.
  order_checked_at timestamptz,
  last_message_at timestamptz NOT NULL,
  last_message_from text NOT NULL CHECK (last_message_from IN ('buyer', 'seller')),
  unread bigint NOT NULL CHECK (unread >= 0),
  archived boolean NOT NULL,
  -- eBay has older messages than the ones kept here.
  older_on_ebay boolean NOT NULL DEFAULT false,
  deleted_through timestamptz,
  -- Changes made here and not yet on eBay: a read of eBay does not undo them meanwhile.
  read_write_id uuid,
  archive_write_id uuid,
  created_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL,
  PRIMARY KEY (workspace_id, id),
  CONSTRAINT ebay_conversations_order_fk FOREIGN KEY (workspace_id, order_id)
    REFERENCES app.orders (workspace_id, id),
  CONSTRAINT ebay_conversations_read_write_fk FOREIGN KEY (workspace_id, read_write_id)
    REFERENCES app.outbound_writes (workspace_id, id),
  CONSTRAINT ebay_conversations_archive_write_fk FOREIGN KEY (workspace_id, archive_write_id)
    REFERENCES app.outbound_writes (workspace_id, id),
  CONSTRAINT ebay_conversations_company_fk FOREIGN KEY (workspace_id, company_id)
    REFERENCES app.companies (workspace_id, id)
);
-- INT-6: the origin tag and the account, as every table of a channel's records.
CALL app.add_origin_columns('app.ebay_conversations');
ALTER TABLE app.ebay_conversations ADD CONSTRAINT ebay_conversations_external
  UNIQUE (workspace_id, channel_account_id, external_id);
ALTER TABLE app.ebay_conversations ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.ebay_conversations FORCE ROW LEVEL SECURITY;
CREATE POLICY ebay_conversations_tenant ON app.ebay_conversations
  USING (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid)
  WITH CHECK (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid);
CREATE POLICY ebay_conversations_scope ON app.ebay_conversations AS RESTRICTIVE TO ob_tenant_rw
  USING (company_id = ANY (coalesce(nullif(current_setting('app.company_ids', true), '')::uuid[],
                                    '{}'::uuid[])))
  WITH CHECK (company_id = ANY (coalesce(nullif(current_setting('app.company_ids', true), '')::uuid[],
                                         '{}'::uuid[])));
REVOKE DELETE ON app.ebay_conversations FROM ob_tenant_rw;

CREATE INDEX ebay_conversations_newest
  ON app.ebay_conversations (workspace_id, last_message_at DESC, id);

CREATE TABLE app.ebay_messages (
  workspace_id uuid NOT NULL REFERENCES app.workspaces (id),
  id uuid NOT NULL,
  company_id uuid NOT NULL,
  conversation_id uuid NOT NULL,
  -- eBay's own ID; null for a reply eBay has not confirmed.
  external_id text CHECK (char_length(external_id) BETWEEN 1 AND 160),
  sender text NOT NULL CHECK (sender IN ('buyer', 'seller')),
  sent_by uuid REFERENCES app.users (id),
  written_at timestamptz NOT NULL,
  attachments bigint NOT NULL DEFAULT 0 CHECK (attachments >= 0),
  pii_ref uuid NOT NULL,
  state text NOT NULL DEFAULT 'sent' CHECK (state IN ('sending', 'sent', 'failed')),
  client_ref uuid,
  write_id uuid,
  PRIMARY KEY (workspace_id, id),
  CONSTRAINT ebay_messages_external UNIQUE (workspace_id, conversation_id, external_id),
  CONSTRAINT ebay_messages_client_ref UNIQUE (workspace_id, conversation_id, client_ref),
  CONSTRAINT ebay_messages_from_ebay CHECK (external_id IS NOT NULL OR client_ref IS NOT NULL),
  CONSTRAINT ebay_messages_conversation_fk FOREIGN KEY (workspace_id, conversation_id)
    REFERENCES app.ebay_conversations (workspace_id, id),
  CONSTRAINT ebay_messages_write_fk FOREIGN KEY (workspace_id, write_id)
    REFERENCES app.outbound_writes (workspace_id, id),
  CONSTRAINT ebay_messages_company_fk FOREIGN KEY (workspace_id, company_id)
    REFERENCES app.companies (workspace_id, id)
);
-- INT-6: the origin tag and the account, as every table of a channel's records.
CALL app.add_origin_columns('app.ebay_messages');
ALTER TABLE app.ebay_messages ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.ebay_messages FORCE ROW LEVEL SECURITY;
CREATE POLICY ebay_messages_tenant ON app.ebay_messages
  USING (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid)
  WITH CHECK (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid);
CREATE POLICY ebay_messages_scope ON app.ebay_messages AS RESTRICTIVE TO ob_tenant_rw
  USING (company_id = ANY (coalesce(nullif(current_setting('app.company_ids', true), '')::uuid[],
                                    '{}'::uuid[])))
  WITH CHECK (company_id = ANY (coalesce(nullif(current_setting('app.company_ids', true), '')::uuid[],
                                         '{}'::uuid[])));

CREATE INDEX ebay_messages_newest
  ON app.ebay_messages (workspace_id, conversation_id, written_at DESC, id);
-- A deletion run names its records by reference (DEL-1).
CREATE UNIQUE INDEX ebay_messages_pii_ref ON app.ebay_messages (workspace_id, pii_ref);
CREATE INDEX ebay_messages_write ON app.ebay_messages (workspace_id, write_id)
  WHERE write_id IS NOT NULL;

CREATE TABLE app.reply_templates (
  workspace_id uuid NOT NULL REFERENCES app.workspaces (id),
  id uuid NOT NULL,
  position bigint NOT NULL CHECK (position >= 0),
  name text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 60),
  body text NOT NULL CHECK (char_length(body) BETWEEN 1 AND 2000),
  PRIMARY KEY (workspace_id, id)
);
ALTER TABLE app.reply_templates ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.reply_templates FORCE ROW LEVEL SECURITY;
CREATE POLICY reply_templates_tenant ON app.reply_templates
  USING (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid)
  WITH CHECK (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid);
