import type { TenantContext, TenantRunner } from '@omnibridge/core';
import type { AmazonInboxRepository } from '@omnibridge/db';
import type { Logger } from '@omnibridge/logger';
import { AMAZON_APIS, type AmazonAdapter } from '@omnibridge/provider-amazon';
import {
  ProviderPending,
  ProviderRejected,
  retryDelayMs,
  type OutboundOperation,
} from '@omnibridge/provider-kit';
import {
  MailNotSent,
  sendAddressTest,
  sendBuyerReply,
  type Outgoing,
} from '@omnibridge/provider-zoho-mail';
import { amazonMessagesKeepJob, type JobQueue, type PhasedHandler } from '@omnibridge/queue';
import { VaultError, type VaultClient } from '@omnibridge/vault-client';
import { z } from 'zod';

/** What a reply is counted under: an email, so no SP-API operation of Amazon's. */
const RELAY_API = 'messages.relay_reply';

/** After 1, 2, 4 ... 60 minutes, about five hours in all: Amazon expects an answer in 24. */
const MAX_TRIES = 11;
/** The vault did not answer: it is asked again this soon. */
const VAULT_WAIT_MS = 60_000;

const Reply = z.object({ conversation_id: z.uuid(), pii_ref: z.uuid() }).strict();
const Tries = z.object({ tries: z.number().int().min(0) });

/**
 * amazon.message_reply (CS-6, AT-28): one reply by email, to the buyer's address at Amazon. Email has
 * no key against sending it twice, so the database is told right before the mail server gets it. An
 * attempt that finds that mark ends as failed: the email may have gone, and is never sent again by
 * itself. A server that could not be reached, or said "later", never took it, and it waits.
 */
export function amazonReplyOperations(deps: {
  adapter: () => Promise<Pick<AmazonAdapter, 'authenticate'>>;
  /** Undefined while the mailbox is not set up. */
  mail: Outgoing | undefined;
  vault: Pick<VaultClient, 'readFull'>;
  inbox: Pick<AmazonInboxRepository, 'handOver' | 'handBack'>;
  tenancy: Pick<TenantRunner, 'runWorkspace'>;
  logger: Logger;
  now?: () => Date;
}): Readonly<Record<string, OutboundOperation<unknown>>> {
  const now = deps.now ?? (() => new Date());
  const wait = (ms: number, tries: number) =>
    new ProviderPending('amazon', new Date(now().getTime() + ms), { tries });
  return {
    'amazon.message_reply': {
      operation: 'amazon.message_reply',
      provider: 'amazon',
      api: RELAY_API,
      authApi: AMAZON_APIS.lwa,
      governsCalls: true,
      payload: Reply,
      authenticate: async (credential) => (await deps.adapter()).authenticate(credential),
      send: async (_token, p, write) => {
        const { workspaceId } = write;
        const kept = Tries.safeParse(write.progress);
        const tries = kept.success ? kept.data.tries : 0;
        const inW = <T>(fn: (ctx: TenantContext) => Promise<T>) =>
          deps.tenancy.runWorkspace({ workspaceId }, fn);
        // The write keeps one code for every refusal, so the reason is told here.
        const ended = (errorCode: string) => {
          deps.logger.warn(
            { event: 'amazon_mail.reply_failed', workspaceId, errorCode },
            'a reply to an Amazon buyer ended as failed',
          );
          return new ProviderRejected('amazon', errorCode);
        };
        const later = (code: string) => {
          deps.logger.warn(
            { event: 'amazon_mail.reply_waits', workspaceId, errorCode: code },
            'a reply to an Amazon buyer could not be sent yet',
          );
          return tries + 1 >= MAX_TRIES
            ? ended('amazon.reply_not_sent')
            : wait(retryDelayMs(tries + 1), tries + 1);
        };
        const fields = await deps.vault
          .readFull({ workspaceId, piiRef: p.pii_ref, purpose: 'inbox' })
          .then((r) => r.fields)
          .catch((err: unknown) => {
            if (err instanceof VaultError && err.status === 404) return undefined;
            throw wait(VAULT_WAIT_MS, tries);
          });
        const { message_body: text, buyer_address: to, subject } = fields ?? {};
        if (text === undefined || to === undefined) throw ended('amazon.reply_text_gone');
        const mail = deps.mail;
        if (mail === undefined) throw later('no_mailbox');
        await write.call(RELAY_API, async () => {
          if (!(await inW((ctx) => deps.inbox.handOver(ctx, write.id, now()))))
            throw ended('amazon.reply_unconfirmed');
          try {
            await sendBuyerReply(mail, { id: write.id, to, subject: subject ?? '', text });
          } catch (err) {
            if (!(err instanceof MailNotSent)) throw err;
            if (err.outcome === 'refused') throw ended('amazon.reply_refused');
            if (err.outcome === 'unknown') throw ended('amazon.reply_unconfirmed');
            await inW((ctx) => deps.inbox.handBack(ctx, write.id));
            throw later(err.code);
          }
        });
        return { sent_at: now().toISOString() };
      },
    } satisfies OutboundOperation<z.infer<typeof Reply>>,
  };
}

/** What a settled write means for an Amazon conversation; its text's deletion date moves with it. */
export function amazonReplySettled(deps: {
  inbox: Pick<AmazonInboxRepository, 'settled'>;
  queue: Pick<JobQueue, 'send'>;
  now?: () => Date;
}): (ctx: TenantContext, writeId: string) => Promise<void> {
  const now = deps.now ?? (() => new Date());
  return async (ctx, writeId) => {
    const conversationId = await deps.inbox.settled(ctx, writeId, now());
    if (conversationId === undefined) return;
    await deps.queue.send(amazonMessagesKeepJob, {
      ctx,
      idempotencyKey: `amazon.messages_keep:${conversationId}:${writeId}`,
      payload: { conversation_id: conversationId },
    });
  };
}

/**
 * amazon.message_test (CS-6): the test email to an account's own address. It is sent once: a failure
 * is the answer the user asked for. The mailbox read marks it arrived.
 */
export function amazonMessageTestHandler(deps: {
  tenancy: Pick<TenantRunner, 'runWorkspace'>;
  mail: Outgoing | undefined;
  inbox: Pick<AmazonInboxRepository, 'testAddress' | 'endTest'>;
  logger: Logger;
}): PhasedHandler<{ test_id: string }, { sent: boolean }> {
  return {
    prepare: async (job) => {
      const { workspace_id: workspaceId, channel_account_id: accountId } = job.envelope;
      const id = job.payload.test_id;
      if (accountId === undefined) throw new Error('a test email needs an account');
      const inW = <T>(fn: (ctx: TenantContext) => Promise<T>) =>
        deps.tenancy.runWorkspace({ workspaceId }, fn);
      const token = await inW((ctx) => deps.inbox.testAddress(ctx, accountId, id));
      if (token === undefined) return { sent: false };
      try {
        if (deps.mail === undefined) throw new MailNotSent('later', { code: 'no_mailbox' });
        await sendAddressTest(deps.mail, { id, token });
        return { sent: true };
      } catch (err) {
        if (!(err instanceof MailNotSent)) throw err;
        // It may be on its way: the mailbox read, or the time, says so.
        if (err.outcome === 'unknown') return { sent: true };
        deps.logger.warn(
          { event: 'amazon_mail.test_failed', workspaceId, errorCode: err.code },
          'the test email to an Amazon messages address was not sent',
        );
        await inW((ctx) => deps.inbox.endTest(ctx, accountId, id, 'failed'));
        return { sent: false };
      }
    },
    commit: (_job, result) => Promise.resolve(result),
  };
}
