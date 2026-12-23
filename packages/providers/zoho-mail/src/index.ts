export { openMailbox, mailboxServer, type Mailbox, type MailboxItem } from './mailbox.ts';
export { MailUnavailable } from './errors.ts';
export {
  MAX_FILE_BYTES,
  MAX_FILES,
  MAX_MAIL_BYTES,
  readRelayMail,
  ZOHO_AUTHSERV_ID,
  type MailRefusal,
  type RelayFile,
  type RelayMail,
} from './relay.ts';
