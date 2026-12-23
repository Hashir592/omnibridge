import { randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';
import {
  AMAZON_MESSAGES_ADDRESS,
  amazonInboundAddress,
  isAmazonMessagesToken,
  isAmazonRelayAddress,
  type ProviderMode,
} from '@omnibridge/core';
import type { Secret } from '@omnibridge/crypto';
import MailComposer from 'nodemailer/lib/mail-composer';
import SMTPConnection from 'nodemailer/lib/smtp-connection';
import { MailNotSent } from './errors.ts';
import type { MailServer } from './mailbox.ts';
import { TEST_HEADER } from './relay.ts';

/** The mock's sending port, beside its HTTP server. */
export const MOCK_SMTP_PORT = 1587;
const DOMAIN = AMAZON_MESSAGES_ADDRESS.split('@')[1] ?? '';

/** Invariant 17: the one server this mode may send through; the live host is fixed here. */
export function sendingServer(options: {
  mode: ProviderMode;
  mocksUrl?: string | undefined;
  mockPort?: number;
}): MailServer {
  if (options.mode !== 'mock') return { host: 'smtppro.zoho.eu', port: 465, secure: true };
  if (options.mocksUrl === undefined) throw new Error('mock mode needs the address of the mocks');
  return {
    host: new URL(options.mocksUrl).hostname,
    port: options.mockPort ?? MOCK_SMTP_PORT,
    secure: false,
  };
}

export interface Outgoing {
  server: MailServer;
  password: Secret;
  timeoutMs?: number;
}

interface Email {
  to: string;
  subject: string;
  text: string;
  messageId: string;
  headers?: Record<string, string>;
}

/** The answer's own code: 4xx may pass another time, 5xx never. */
const refusedForGood = (err: unknown): boolean => {
  const code = (err as { responseCode?: unknown }).responseCode;
  return typeof code === 'number' && code >= 500;
};
const answered = (err: unknown): boolean =>
  typeof (err as { responseCode?: unknown }).responseCode === 'number';

async function send(via: Outgoing, email: Email): Promise<void> {
  const { server, timeoutMs = 30_000 } = via;
  const raw = await new MailComposer({
    from: AMAZON_MESSAGES_ADDRESS,
    to: email.to,
    subject: email.subject,
    text: email.text,
    messageId: email.messageId,
    headers: email.headers ?? {},
    // The text is a user's: it can never name a file or an address to read from.
    disableFileAccess: true,
    disableUrlAccess: true,
  })
    .compile()
    .build();
  const connection = new SMTPConnection({
    host: server.host,
    port: server.port,
    secure: server.secure,
    // The live server speaks TLS from the first byte; the mock speaks none.
    ignoreTLS: !server.secure,
    // Its log quotes the email.
    logger: false,
    connectionTimeout: timeoutMs,
    greetingTimeout: timeoutMs,
    socketTimeout: timeoutMs,
  });
  // A dropped connection fails the step that waits on it, whether that step's callback runs or not.
  const dropped = new Promise<never>((_resolve, reject) => {
    connection.on('error', reject);
  });
  dropped.catch(() => undefined);
  const step = (run: (done: (err?: Error | null) => void) => void) =>
    Promise.race([
      dropped,
      new Promise<void>((resolve, reject) => {
        run((err) => {
          if (err) reject(err);
          else resolve();
        });
      }),
    ]);
  // Asked for its first byte only once the server said it takes the email.
  let handedOver = false;
  const body = Readable.from(
    (function* () {
      handedOver = true;
      yield raw;
    })(),
  );
  try {
    try {
      await step((done) => {
        connection.connect(done);
      });
      await step((done) => {
        connection.login({ user: AMAZON_MESSAGES_ADDRESS, pass: via.password.reveal() }, done);
      });
    } catch (err) {
      // A refused password too: somebody has to put it right, and the email can go then.
      throw new MailNotSent('later', err);
    }
    await step((done) => {
      connection.send({ from: AMAZON_MESSAGES_ADDRESS, to: [email.to] }, body, done);
    }).catch((err: unknown) => {
      if (answered(err)) throw new MailNotSent(refusedForGood(err) ? 'refused' : 'later', err);
      throw new MailNotSent(handedOver ? 'unknown' : 'later', err);
    });
    connection.quit();
  } catch (err) {
    connection.close();
    throw err;
  }
}

const refused = (code: string) => new MailNotSent('refused', { code });

/**
 * CS-6, AT-28: a reply to a buyer, from the approved sender to their anonymous address at Amazon.
 * Any other recipient is refused here, whoever asks: this is the only email that may carry a
 * buyer's words (invariant 7, ADR-055). Throws MailNotSent, which says whether to try again.
 */
export async function sendBuyerReply(
  via: Outgoing,
  reply: { id: string; to: string; subject: string; text: string },
): Promise<void> {
  if (!isAmazonRelayAddress(reply.to)) throw refused('not_a_relay_address');
  const subject = reply.subject
    .replace(/[\p{Cc}\s]+/gu, ' ')
    .trim()
    .replace(/^(?:re: ?)+/i, '');
  await send(via, {
    to: reply.to,
    subject: `Re: ${subject === '' ? 'your message' : subject}`,
    text: reply.text,
    messageId: `<${reply.id}@${DOMAIN}>`,
  });
}

/** CS-6: a test email to one account's own inbound address, and to no other. */
export async function sendAddressTest(
  via: Outgoing,
  test: { id: string; token: string },
): Promise<void> {
  if (!isAmazonMessagesToken(test.token)) throw refused('not_our_address');
  await send(via, {
    to: amazonInboundAddress(test.token),
    subject: 'OmniBridge test',
    text: 'This email checks that the address works. OmniBridge deletes it by itself.',
    messageId: `<${randomUUID()}@${DOMAIN}>`,
    headers: { [TEST_HEADER]: test.id },
  });
}
