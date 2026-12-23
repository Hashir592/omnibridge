export {
  MAX_TRIES,
  openMailbox,
  mailboxServer,
  type Mailbox,
  type MailboxItem,
} from './mailbox.ts';
export { MailNotSent, MailUnavailable, type NotSent } from './errors.ts';
export { sendAddressTest, sendBuyerReply, sendingServer, type Outgoing } from './send.ts';
export {
  MAX_FILE_BYTES,
  MAX_FILES,
  MAX_MAIL_BYTES,
  readRelayMail,
  ZOHO_AUTHSERV_ID,
  type MailRefusal,
  type RelayFile,
  type RelayMail,
  type TestMail,
} from './relay.ts';
