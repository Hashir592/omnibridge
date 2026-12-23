import { randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';
import { messageTextExpiry, type Notifier, type TenantRunner } from '@omnibridge/core';
import type { AmazonInboxRepository, AmazonMessageAddress } from '@omnibridge/db';
import { scanWithClamd, type ClamdOptions } from '@omnibridge/files';
import type { Logger } from '@omnibridge/logger';
import type { SyncPorts } from '@omnibridge/provider-kit';
import {
  MailUnavailable,
  MAX_MAIL_BYTES,
  MAX_TRIES,
  readRelayMail,
  type Mailbox,
  type MailboxItem,
  type MailRefusal,
  type RelayMail,
} from '@omnibridge/provider-zoho-mail';
import { amazonMessagesKeepJob, type JobQueue } from '@omnibridge/queue';
import { VaultError, type VaultClient } from '@omnibridge/vault-client';

const HOUR_MS = 3_600_000;
/**
 * An order comes in with the polls of every 2 minutes, and an account is checked minutes after it is
 * authorised. After this the order is another account's, and the account is not connected.
 */
const WAIT_MS = HOUR_MS;
/** An email that could not be stored for this long goes: buyer text never stays in the mailbox. */
const GIVE_UP_MS = 7 * 24 * HOUR_MS;
const PER_RUN = 100;
/** Looked at beyond those, so that emails that wait never hold back the ones behind them. */
const LOOK_AHEAD = 5;
/** No new email is begun after this: the job itself may run for 15 minutes. */
const RUN_MS = 5 * 60_000;
const SCAN_TIMEOUT_MS = 60_000;
/** After this many in a row the vault or the database is away, and the rest would fail too. */
const FAILURES_IN_A_ROW = 3;

/**
 * Why an email was thrown away. `other_order`, `too_old` and `given_up` were Amazon's own messages
 * to a connected account, so its workspace is told; the others are nobody's. `ended_reading`: the
 * process ended twice while it read this one.
 */
export type AmazonMailRefusal =
  | MailRefusal
  | 'ended_reading'
  | 'unknown_address'
  | 'unknown_test'
  | 'disconnected'
  | 'other_order'
  | 'too_old'
  | 'given_up';

export interface AmazonMailRun {
  stored: number;
  /** Here already: an earlier run stored it and could not delete the email. */
  known: number;
  /** Left in the mailbox: its order, or its account's first check, may still come. */
  waiting: number;
  failed: number;
  /** Our own test emails that arrived. */
  tests: number;
  refused: Partial<Record<AmazonMailRefusal, number>>;
}

export interface AmazonMailDeps {
  mailbox: () => Promise<Mailbox>;
  tenancy: Pick<TenantRunner, 'runWorkspace'>;
  /** Gated: an account not confirmed, or whose data is deleted, reads as disconnected. */
  accounts: SyncPorts['accounts'];
  inbox: Pick<
    AmazonInboxRepository,
    'address' | 'look' | 'pick' | 'store' | 'mailboxRead' | 'endTest'
  >;
  vault: Pick<VaultClient, 'ingest' | 'sameSender' | 'storeMessageFile' | 'setExpiry'>;
  clamd: ClamdOptions;
  notifier: Pick<Notifier, 'raise' | 'resolve'>;
  queue: Pick<JobQueue, 'send'>;
  logger: Logger;
  now?: () => Date;
  /** Emails one run takes in. */
  perRun?: number;
}

type Outcome = 'stored' | 'known' | 'waiting' | 'tests' | { refused: AmazonMailRefusal };
type StoredFile = Parameters<AmazonInboxRepository['store']>[2]['files'][number];

class ScannerAway extends Error {
  constructor() {
    super('the virus scanner did not answer');
    this.name = 'ScannerAway';
  }
}

/**
 * The emails this process read to the end while the mailbox failed to take the note off again: that
 * note is no try. Empty unless the mailbox went away in that moment.
 */
const readToTheEnd = new Set<number>();

/** What went wrong, in a word: a message of an error could quote the email (invariant 7). */
const codeOf = (err: unknown): string =>
  err instanceof VaultError ? err.code : err instanceof Error ? err.name : 'unknown';

/**
 * Whether the vault or the database did not answer, or the vault refuses the worker itself, so that
 * the next email would fail too. Any other refusal is about this one email, and never holds back
 * another client's.
 */
function isAway(err: unknown): boolean {
  if (err instanceof VaultError) return err.status >= 500 || [401, 403].includes(err.status);
  if (!(err instanceof Error)) return false;
  if (['TimeoutError', 'AbortError'].includes(err.name)) return true;
  // SQLSTATE: connection, resources, shut down, system. Or the connection's own: ECONNREFUSED.
  const codes = [err, err.cause].map((e) => (e as { code?: unknown } | undefined)?.code);
  if (
    codes.some((c) => typeof c === 'string' && /^(?:(?:08|53|57|58)[0-9A-Z]{3}|E[A-Z_]+)$/.test(c))
  )
    return true;
  return /^(?:fetch failed$|Connection terminated|timeout exceeded)/.test(err.message);
}

/**
 * amazon.mail-poll (CS-6, AT-28): the emails Amazon sent to the one mailbox, oldest first. Each is
 * checked, its words go to the vault, the rest to its own account's inbox, and the email is deleted.
 * Anybody can write to the mailbox: what fails a check is deleted and counted, and never logged.
 */
export async function readAmazonMailbox(deps: AmazonMailDeps): Promise<AmazonMailRun> {
  const { inbox, vault, tenancy, logger } = deps;
  const now = deps.now ?? (() => new Date());
  const startedAt = now();
  const run: AmazonMailRun = { stored: 0, known: 0, waiting: 0, failed: 0, tests: 0, refused: {} };
  let scannerAway = false;

  const scan = async (content: Buffer) => {
    if (scannerAway) throw new ScannerAway();
    try {
      return await scanWithClamd(
        { timeoutMs: SCAN_TIMEOUT_MS, ...deps.clamd },
        Readable.from([content]),
      );
    } catch {
      // Not asked again in this run: each try can take a minute.
      scannerAway = true;
      throw new ScannerAway();
    }
  };

  /**
   * The account an email was for, told that a message of a buyer could not be shown. The account has
   * one such notice, and raising an open one leaves it read: it is ended first, so each is news.
   */
  const tell = (to: AmazonMessageAddress) =>
    tenancy.runWorkspace({ workspaceId: to.workspaceId }, async (ctx) => {
      const type = 'cs.amazon_message_refused';
      const record = { kind: 'channel_account', id: to.channelAccountId };
      await deps.notifier.resolve(ctx, type, record);
      await deps.notifier.raise(ctx, {
        type,
        record,
        companyId: to.companyId,
        channelAccountId: to.channelAccountId,
      });
    });

  /** One checked email of an account: the vault first, then db-main in one transaction. */
  async function store(
    mail: RelayMail,
    to: AmazonMessageAddress,
    orderId: string | null,
    receivedAt: Date,
  ): Promise<Outcome> {
    const { workspaceId, channelAccountId } = to;
    const files: (StoredFile & { content: Buffer })[] = [];
    for (const f of mail.files) {
      files.push({
        id: randomUUID(),
        contentType: f.contentType,
        sizeBytes: f.content.length,
        state: await scan(f.content),
        content: f.content,
      });
    }
    const { subject_ids } = await vault.sameSender({
      workspace_id: workspaceId,
      channel_account_id: channelAccountId,
      address: mail.sender,
    });
    const conversationId =
      (await tenancy.runWorkspace({ workspaceId }, (ctx) =>
        inbox.pick(ctx, channelAccountId, subject_ids, orderId),
      )) ?? randomUUID();
    const { pii_ref } = await vault.ingest({
      workspace_id: workspaceId,
      kind: 'amazon_message',
      channel: 'amazon',
      channel_account_id: channelAccountId,
      subject_type: 'conversation',
      subject_id: conversationId,
      placed_at: receivedAt.toISOString(),
      delete_after: messageTextExpiry(receivedAt, receivedAt).toISOString(),
      fields: {
        ...(mail.text === '' ? {} : { message_body: mail.text }),
        ...(mail.subject === '' ? {} : { subject: mail.subject }),
        sender_address: mail.sender,
        ...(files.length === 0
          ? {}
          : { file_names: JSON.stringify(mail.files.map((f) => f.name)) }),
      },
    });
    let kept = false;
    try {
      for (const f of files) {
        if (f.state !== 'clean') continue;
        await vault.storeMessageFile({
          workspaceId,
          fileId: f.id,
          piiRef: pii_ref,
          content: f.content,
        });
      }
      kept = await tenancy.runWorkspace({ workspaceId }, async (ctx) => {
        const added = await inbox.store(
          ctx,
          to,
          {
            conversationId,
            externalId: mail.externalId,
            writtenAt: receivedAt,
            orderId,
            piiRef: pii_ref,
            files: files.map(({ id, contentType, sizeBytes, state }) => ({
              id,
              contentType,
              sizeBytes,
              state,
            })),
            filesLeftOut: mail.filesLeftOut,
          },
          now(),
        );
        if (!added) return false;
        await deps.queue.send(amazonMessagesKeepJob, {
          ctx,
          idempotencyKey: `amazon.messages_keep:${conversationId}:${mail.externalId}`,
          payload: { conversation_id: conversationId },
        });
        await deps.notifier.raise(ctx, {
          type: 'cs.amazon_message',
          record: { kind: 'amazon_conversation', id: conversationId },
          companyId: to.companyId,
          channelAccountId,
        });
        return true;
      });
      return kept ? 'stored' : 'known';
    } finally {
      // Nothing points at the vault's record: it and its files go with the next expiry run. Should
      // this fail too, they go on the date they have.
      if (!kept) {
        await vault
          .setExpiry({
            workspace_id: workspaceId,
            pii_refs: [pii_ref],
            delete_after: now().toISOString(),
            reason: 'orphan',
          })
          .catch((err: unknown) => {
            logger.warn(
              { event: 'amazon_mail.orphan', workspaceId, errorCode: codeOf(err) },
              'an unused record of an Amazon message stays until its own date',
            );
          });
      }
    }
  }

  type Read = Awaited<ReturnType<typeof readRelayMail>>;
  async function take(mail: Read, receivedAt: Date): Promise<Outcome> {
    if ('refused' in mail) return mail;
    const test = 'test' in mail ? mail.test : undefined;
    const to = await inbox.address(test?.token ?? ('token' in mail ? mail.token : ''));
    if (to === undefined) return { refused: 'unknown_address' };
    if (!('token' in mail)) {
      // Only the worker sent the id, so no one else's email can say the address works.
      const ours = await tenancy.runWorkspace({ workspaceId: to.workspaceId }, (ctx) =>
        inbox.endTest(ctx, to.channelAccountId, mail.test.id, 'arrived'),
      );
      return ours ? 'tests' : { refused: 'unknown_test' };
    }
    const age = now().getTime() - receivedAt.getTime();
    const { account, known, orders } = await tenancy.runWorkspace(
      { workspaceId: to.workspaceId },
      async (ctx) => ({
        account: await deps.accounts.get(ctx, to.channelAccountId, now()),
        ...(await inbox.look(ctx, to.channelAccountId, mail.externalId, mail.orderIds)),
      }),
    );
    // Also while a new authorisation waits for its first call, which takes minutes.
    if (account === undefined || account.status === 'disconnected')
      return age < WAIT_MS ? 'waiting' : { refused: 'disconnected' };
    if (known) return 'known';
    const told = async (refused: AmazonMailRefusal): Promise<Outcome> => {
      await tell(to);
      return { refused };
    };
    if (mail.orderIds.some((ref) => !orders.has(ref)))
      return age < WAIT_MS ? 'waiting' : told('other_order');
    if (messageTextExpiry(receivedAt, receivedAt) <= now()) return told('too_old');
    try {
      return await store(mail, to, orders.get(mail.orderIds[0] ?? '') ?? null, receivedAt);
    } catch (err) {
      if (age < GIVE_UP_MS) throw err;
      return told('given_up');
    }
  }

  const mailbox = await deps.mailbox();
  let ended = true;
  try {
    const perRun = deps.perRun ?? PER_RUN;
    let taken = 0;
    let inARow = 0;
    const triesOf = (item: MailboxItem) => (readToTheEnd.has(item.uid) ? 0 : item.tries);
    /**
     * Read with a note of it on the server. An email that ends the process while it is read ends the
     * next run too, and no other would ever come in: after two tries it goes unread. The note is off
     * before the scanner, the vault or the database is asked, so none of them can cost a message.
     */
    const read = async (item: MailboxItem): Promise<Read | undefined> => {
      const mail = await mailbox.read(item.uid, MAX_MAIL_BYTES);
      if (mail === undefined) return undefined;
      await mailbox.mark(item.uid, triesOf(item) + 1);
      try {
        return await readRelayMail(mail.source, { cut: mail.cut });
      } finally {
        readToTheEnd.add(item.uid);
        await mailbox.unmark(item.uid);
        readToTheEnd.delete(item.uid);
      }
    };
    const one = async (item: MailboxItem) => {
      let outcome: Outcome = { refused: 'ended_reading' };
      if (triesOf(item) < MAX_TRIES) {
        const mail = await read(item);
        if (mail === undefined) return;
        outcome = await take(mail, item.receivedAt);
      }
      if (outcome === 'waiting') {
        run.waiting += 1;
        return;
      }
      await mailbox.remove(item.uid);
      taken += 1;
      if (typeof outcome === 'string') run[outcome] += 1;
      else run.refused[outcome.refused] = (run.refused[outcome.refused] ?? 0) + 1;
    };
    for (const item of await mailbox.list(perRun * LOOK_AHEAD)) {
      if (taken >= perRun || now().getTime() - startedAt.getTime() > RUN_MS) {
        ended = false;
        break;
      }
      try {
        await one(item);
        inARow = 0;
      } catch (err) {
        if (err instanceof MailUnavailable) throw err;
        // This one stays for the next run; those behind it are tried.
        run.failed += 1;
        logger.warn(
          { event: 'amazon_mail.failed', errorCode: codeOf(err) },
          'an email of the Amazon mailbox could not be stored yet',
        );
        if (!isAway(err)) continue;
        inARow += 1;
        if (inARow >= FAILURES_IN_A_ROW)
          throw new Error('the emails of the Amazon mailbox cannot be stored', { cause: err });
      }
    }
    if (ended) await inbox.mailboxRead(now());
  } finally {
    await mailbox.close();
    if (run.stored > 0)
      logger.info({ event: 'amazon_mail.stored', count: run.stored }, 'Amazon messages stored');
    for (const [errorCode, count] of Object.entries(run.refused))
      logger.warn(
        { event: 'amazon_mail.refused', errorCode, count },
        'emails of the Amazon mailbox thrown away',
      );
  }
  return run;
}
