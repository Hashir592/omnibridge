/**
 * CS-6: reading one email of the Amazon messages mailbox. Inbound email is untrusted input: anybody
 * can write to the address, so what it says of itself counts only where Zoho or the DKIM signature
 * stands behind it. Nothing here logs, and a refusal is a word, never a part of the email.
 */
import { createHash } from 'node:crypto';
import { amazonTokensIn, isAmazonRelayAddress } from '@omnibridge/core';
import { simpleParser, type HeaderLines, type ParsedMail } from 'mailparser';

/**
 * The name Zoho's server signs its own checks with (RFC 8601).
 * [Verify live]: the name, and that the header stands above the first Received line.
 */
export const ZOHO_AUTHSERV_ID = 'mx.zohomail.eu';
/** Amazon signs with one of these. [Verify live] */
const DKIM_DOMAINS: readonly string[] = ['amazon.co.uk', 'marketplace.amazon.co.uk'];

/** C6: a file above this is left out; the message itself is kept. */
export const MAX_FILE_BYTES = 10 * 1024 * 1024;
export const MAX_FILES = 10;
/** The most of one email that is read: a 10 MB file in base64, and room for the text. */
export const MAX_MAIL_BYTES = 15 * 1024 * 1024;
const MAX_TEXT = 20_000;
const MAX_SUBJECT = 500;
const MAX_NAME = 120;

/**
 * `unreadable`: no email at all, or two senders. `address`: none of our addresses, or more than one.
 * `signature`: Amazon's DKIM signature did not pass. `sender`: not a buyer's address at Amazon.
 */
export type MailRefusal = 'unreadable' | 'address' | 'signature' | 'sender';

export interface RelayFile {
  name: string;
  contentType: string;
  content: Buffer;
}

export interface RelayMail {
  /** One per email: a hash of its Message-ID, which can hold an address. */
  externalId: string;
  token: string;
  /** The buyer's anonymous address, in lower case. */
  sender: string;
  subject: string;
  text: string;
  /** Every Amazon order ID it names, those of the subject first. */
  orderIds: string[];
  files: RelayFile[];
  /** Files over the size or the number a message may have, or lost where the email was cut. */
  filesLeftOut: number;
}

/** The test email of an account's address (CS-6): it comes from us, so no signature of Amazon's. */
export interface TestMail {
  token: string;
  id: string;
}

/** Names a test email. Only the worker and the database know the id, so nobody else can send one. */
export const TEST_HEADER = 'x-omnibridge-test';

/**
 * Whether Zoho saw a good DKIM signature of Amazon. Only the header Zoho itself put above its first
 * Received line counts: everything the sender wrote stands below that line. The header also quotes
 * the sender's own address in comments, so comments go first and anything odd left over refuses it.
 */
export function signedByAmazon(lines: HeaderLines): boolean {
  const own = lines.slice(
    0,
    Math.max(
      0,
      lines.findIndex((l) => l.key === 'received'),
    ),
  );
  const results = own.filter((l) => l.key === 'authentication-results');
  if (results.length !== 1) return false;
  let text = (results[0]?.line ?? '').replace(/^[^:]*:/, '').replace(/\s+/g, ' ');
  if (/["\\]/.test(text)) return false;
  for (let before = ''; before !== text;) {
    before = text;
    text = text.replace(/\([^()]*\)/g, ' ');
  }
  if (/[()]/.test(text)) return false;
  const [server = '', ...checks] = text.split(';').map((s) => s.trim().toLowerCase());
  if (server.split(' ')[0] !== ZOHO_AUTHSERV_ID) return false;
  return checks.some((check) => {
    const [result, ...props] = check.split(' ').filter((p) => p !== '');
    if (result !== 'dkim=pass') return false;
    const domain = props
      .map((p) => /^header\.(?:d=|i=[^@=]*@)([a-z0-9.-]+)$/.exec(p)?.[1])
      .find((d) => d !== undefined);
    return domain !== undefined && DKIM_DOMAINS.includes(domain);
  });
}

/** Line breaks, and the joiners that hold an emoji together. */
const KEPT = '\n\t\u200c\u200d';

/** Plain text as it may be shown: no control or hidden characters, and no page of empty lines. */
const plain = (text: string) =>
  text
    .replace(/\r\n?/g, '\n')
    .replace(/[\p{Cc}\p{Cf}]/gu, (c) => (KEPT.includes(c) ? c : ''))
    .replace(/[^\S\n]+\n/g, '\n')
    .replace(/\n{4,}/g, '\n\n\n')
    .trim();

const oneLine = (text: string, max: number) =>
  plain(text).replace(/\s+/g, ' ').slice(0, max).trim();

const orderIdsIn = (text: string) =>
  [...text.matchAll(/(?<![\d-])\d{3}-\d{7}-\d{7}(?![\d-])/g)].map((m) => m[0]);

function filesOf(mail: ParsedMail, cut: boolean): { files: RelayFile[]; leftOut: number } {
  // A picture that is part of the page's own layout is not a file the buyer sent.
  const sent = mail.attachments.filter((a) => !a.related);
  // Where the email was cut, its files are not whole.
  if (cut) return { files: [], leftOut: Math.max(1, sent.length) };
  const files = sent
    .filter((a) => a.content.length > 0 && a.content.length <= MAX_FILE_BYTES)
    .slice(0, MAX_FILES)
    .map((a, i) => ({
      name: oneLine((a.filename ?? '').replace(/[/\\]/g, ' '), MAX_NAME) || `file-${String(i + 1)}`,
      contentType: /^[a-z0-9][a-z0-9.+-]{0,60}\/[a-z0-9][a-z0-9.+-]{0,60}$/i.test(a.contentType)
        ? a.contentType.toLowerCase()
        : 'application/octet-stream',
      content: a.content,
    }));
  return { files, leftOut: sent.filter((a) => a.content.length > 0).length - files.length };
}

const PARSE = { skipTextToHtml: true, skipTextLinks: true, skipImageLinks: true } as const;

/**
 * The words of an email. The parser turns HTML into text only where the HTML is the whole email, so
 * HTML with a file beside it is given to it once more on its own.
 */
async function wordsOf(mail: ParsedMail): Promise<string> {
  if ((mail.text ?? '').trim() !== '' || typeof mail.html !== 'string') return mail.text ?? '';
  const alone = `Content-Type: text/html; charset=utf-8\r\n\r\n${mail.html}`;
  return (await simpleParser(Buffer.from(alone, 'utf8'), PARSE)).text ?? '';
}

/**
 * One email, checked and taken apart; a test email of ours by its id, which the caller checks; or the
 * word for why it is neither.
 */
export async function readRelayMail(
  source: Buffer,
  options: { cut?: boolean } = {},
): Promise<RelayMail | { test: TestMail } | { refused: MailRefusal }> {
  let mail: ParsedMail;
  try {
    mail = await simpleParser(source, PARSE);
  } catch {
    return { refused: 'unreadable' };
  }
  const lines = mail.headerLines;
  const of = (...keys: string[]) => lines.filter((l) => keys.includes(l.key)).map((l) => l.line);
  const tokens = amazonTokensIn(
    of('delivered-to', 'x-original-to', 'to', 'cc')
      .join('\n')
      .replace(/\r?\n[ \t]+/g, ' '),
  );
  const [token] = tokens;
  if (token === undefined || tokens.length > 1) return { refused: 'address' };
  const [test, ...tests] = of(TEST_HEADER);
  const id = /^[^:]*:\s*([0-9a-f-]{36})\s*$/i.exec(test ?? '')?.[1];
  if (id !== undefined && tests.length === 0) return { test: { token, id } };
  if (!signedByAmazon(lines)) return { refused: 'signature' };
  const from = mail.from?.value ?? [];
  const sender = from[0]?.address ?? '';
  if (of('from').length !== 1 || from.length !== 1) return { refused: 'unreadable' };
  if (!isAmazonRelayAddress(sender)) return { refused: 'sender' };
  const subject = oneLine(mail.subject ?? '', MAX_SUBJECT);
  const text = plain(await wordsOf(mail)).slice(0, MAX_TEXT);
  const { files, leftOut } = filesOf(mail, options.cut === true);
  return {
    externalId: createHash('sha256')
      .update(mail.messageId === undefined ? source : `id:${mail.messageId}`)
      .digest('hex'),
    token,
    sender: sender.toLowerCase(),
    subject,
    text,
    orderIds: [...new Set([...orderIdsIn(subject), ...orderIdsIn(text)])],
    files,
    filesLeftOut: leftOut,
  };
}
