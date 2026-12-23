import type { ProviderMode } from '@omnibridge/core';
import type { Secret } from '@omnibridge/crypto';
import { ImapFlow } from 'imapflow';
import { MailUnavailable } from './errors.ts';

export interface MailServer {
  host: string;
  port: number;
  secure: boolean;
}

/** The mock mailbox's port, beside the mock's HTTP server. */
export const MOCK_IMAP_PORT = 1143;

/**
 * Invariant 17: the one mail server this mode may reach. The live host is fixed here and never comes
 * from the environment; mock mode reaches provider-mocks only.
 */
export function mailboxServer(options: {
  mode: ProviderMode;
  mocksUrl?: string | undefined;
  mockPort?: number;
}): MailServer {
  if (options.mode !== 'mock') return { host: 'imappro.zoho.eu', port: 993, secure: true };
  if (options.mocksUrl === undefined) throw new Error('mock mode needs the address of the mocks');
  return {
    host: new URL(options.mocksUrl).hostname,
    port: options.mockPort ?? MOCK_IMAP_PORT,
    secure: false,
  };
}

export interface MailboxItem {
  uid: number;
  /** When the mailbox took it in: the server's own clock, not a header. */
  receivedAt: Date;
  /** How often reading it was begun and never ended: the process ended with it. */
  tries: number;
}

/**
 * The flag an email gets at its first try, and the one the second adds. Two of IMAP's own flags,
 * which every server keeps; it need not take one of ours. [Verify live]
 */
const TRY_FLAGS = ['\\Flagged', '\\Answered'] as const;
export const MAX_TRIES = TRY_FLAGS.length;

export interface Mailbox {
  /** The oldest emails, at most `limit`. */
  list(limit: number): Promise<MailboxItem[]>;
  /** The first `maxBytes` of an email; `cut` when there was more. Undefined once it has gone. */
  read(uid: number, maxBytes: number): Promise<{ source: Buffer; cut: boolean } | undefined>;
  /** Notes on the server that try 1 or 2 begins, or throws. */
  mark(uid: number, tries: number): Promise<void>;
  /** Takes the notes off again: the email was read. */
  unmark(uid: number): Promise<void>;
  /** Deletes it from the mailbox for good, or throws. */
  remove(uid: number): Promise<void>;
  close(): Promise<void>;
}

/** One connection to the Amazon messages mailbox. It reads the inbox and nothing else. */
export async function openMailbox(options: {
  server: MailServer;
  user: string;
  password: Secret;
  timeoutMs?: number;
}): Promise<Mailbox> {
  const { server, timeoutMs = 30_000 } = options;
  const client = new ImapFlow({
    host: server.host,
    port: server.port,
    secure: server.secure,
    // The live server speaks TLS from the first byte; the mock speaks none.
    doSTARTTLS: false,
    auth: { user: options.user, pass: options.password.reveal() },
    // Its log quotes commands and answers: an email's own text among them.
    logger: false,
    disableAutoIdle: true,
    connectionTimeout: timeoutMs,
    greetingTimeout: timeoutMs,
    socketTimeout: timeoutMs,
  });
  // A dropped connection also fails the call that waits on it; without this it would end the worker.
  client.on('error', () => undefined);
  const guard = async <T>(fn: () => Promise<T>): Promise<T> => {
    try {
      return await fn();
    } catch (err) {
      throw err instanceof MailUnavailable ? err : new MailUnavailable(err);
    }
  };
  /** The library answers false, and throws nothing, when the server says no to a command. */
  const done = (answer: unknown) => {
    if (answer !== true) throw new MailUnavailable({ code: 'refused_command' });
  };
  const close = async () => {
    await client.logout().catch(() => {
      client.close();
    });
  };
  try {
    await guard(async () => {
      await client.connect();
      await client.mailboxOpen('INBOX');
    });
  } catch (err) {
    client.close();
    throw err;
  }
  return {
    list: (limit) =>
      guard(async () => {
        const uids = await client.search({ all: true }, { uid: true });
        // Never taken for an empty mailbox.
        if (!Array.isArray(uids)) throw new MailUnavailable({ code: 'refused_command' });
        const first = uids.sort((a, b) => a - b).slice(0, limit);
        if (first.length === 0) return [];
        const items = await client.fetchAll(
          first.join(','),
          { uid: true, internalDate: true, flags: true },
          { uid: true },
        );
        return items
          .map((m) => ({
            uid: m.uid,
            receivedAt: new Date(m.internalDate ?? Number.NaN),
            // Both, or it is one try at most: an answer from the webmail sets one of them too.
            tries: TRY_FLAGS.filter((flag) => m.flags?.has(flag) === true).length,
          }))
          .filter((m) => !Number.isNaN(m.receivedAt.getTime()))
          .sort((a, b) => a.uid - b.uid);
      }),
    read: (uid, maxBytes) =>
      guard(async () => {
        const m = await client.fetchOne(
          String(uid),
          { source: { start: 0, maxLength: maxBytes + 1 } },
          { uid: true },
        );
        if (m === false || m.source === undefined) return undefined;
        return { source: m.source.subarray(0, maxBytes), cut: m.source.length > maxBytes };
      }),
    mark: (uid, tries) =>
      guard(async () => {
        const flags = TRY_FLAGS.slice(0, tries);
        done(await client.messageFlagsAdd(String(uid), flags, { uid: true }));
      }),
    unmark: (uid) =>
      guard(async () => {
        done(await client.messageFlagsRemove(String(uid), [...TRY_FLAGS], { uid: true }));
      }),
    remove: (uid) =>
      guard(async () => {
        done(await client.messageFlagsAdd(String(uid), ['\\Deleted'], { uid: true }));
        done(await client.messageDelete(String(uid), { uid: true }));
      }),
    close,
  };
}
