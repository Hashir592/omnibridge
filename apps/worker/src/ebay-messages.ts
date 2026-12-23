/**
 * T-1502 (CS-1, CS-2, DP-5): the eBay messages inbox in the worker. A read brings each account's
 * new conversations: text and usernames go to pii-vault first, with no transaction open, then who,
 * when and what about go to db-main. A conversation's messages all go 30 days after the last one.
 * Replies and read or archived go to eBay through the one outbound path (invariant 20).
 */
import { randomUUID } from 'node:crypto';
import {
  MESSAGE_TEXT_DAYS,
  messageTextExpiry,
  type Notifier,
  type TenantContext,
  type TenantRunner,
} from '@omnibridge/core';
import {
  type EbayAccountRef,
  type EbayFeedbackRepository,
  type EbayInboxRepository,
  type EbayMessageInput,
} from '@omnibridge/db';
import type { Logger } from '@omnibridge/logger';
import {
  EBAY_APIS,
  EBAY_MESSAGE_PAGE,
  type EbayConversation,
  type EbayMessage,
  type EbayMessagesApi,
} from '@omnibridge/provider-ebay';
import {
  AuthFailed,
  ProviderParserError,
  ProviderPending,
  ProviderRejected,
  ProviderUnavailable,
  type AccessToken,
  type CallSession,
  type ChannelAdapter,
  type OutboundOperation,
  type SyncPorts,
} from '@omnibridge/provider-kit';
import {
  ebayMessagesKeepJob,
  GovernorWait,
  type JobQueue,
  type PhasedHandler,
  requestDeletion,
} from '@omnibridge/queue';
import { VaultError, type VaultClient } from '@omnibridge/vault-client';
import { z } from 'zod';
import { callFailed } from './amazon.ts';
import { linkBuyerOrders, openEbaySession, sameWords } from './ebay-session.ts';

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;
/** A read starts this long before the last one, so a message eBay showed late is not missed. */
const OVERLAP_MS = HOUR_MS;
/** All 30 days are read this often: it also brings what was read or archived on eBay. */
const FULL_READ_MS = HOUR_MS - 5 * MINUTE_MS;
/** The newest messages kept of one conversation (the contract's EBAY_THREAD_MAX). */
const THREAD_KEEP = 200;
/** Conversations one run opens on eBay before it lets the account's other jobs through. */
const THREADS_PER_RUN = 100;
/** The vault's limit for one change of dates. */
const EXPIRY_MAX = 500;
const PENDING_MS = MINUTE_MS;

/** The eBay calls the inbox makes. */
export type EbayMessagesAdapter = Pick<ChannelAdapter, 'authenticate'> &
  EbayMessagesApi & { ownUsername(access: AccessToken): Promise<string> };

type Call = <R>(fn: (access: AccessToken) => Promise<R>) => Promise<R>;

const same = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();

/** Which side wrote a message, and the buyer in it, from the seller's own username. */
function sideOf(m: EbayMessage, own: string): { sender: 'buyer' | 'seller'; buyer: string } {
  return same(m.sender, own)
    ? { sender: 'seller', buyer: m.recipient }
    : { sender: 'buyer', buyer: m.sender };
}

/**
 * A conversation's newest messages, oldest first. eBay's spec does not say which way it lists
 * them, so a long thread is read from the end where its first page shows the newest to be.
 */
async function readThread(
  call: Call,
  adapter: Pick<EbayMessagesApi, 'messages'>,
  conversationId: string,
): Promise<{ messages: EbayMessage[]; older: boolean; unreadable: number }> {
  const page = (offset: number) => call((a) => adapter.messages(a, conversationId, offset));
  const first = await page(0);
  let unreadable = first.unreadable;
  const found = new Map(first.items.map((m) => [m.messageId, m]));
  const [head, tail] = [first.items[0], first.items.at(-1)];
  const oldestFirst = head !== undefined && tail !== undefined && head.writtenAt < tail.writtenAt;
  const last = Math.ceil(first.total / EBAY_MESSAGE_PAGE) - 1;
  const more = Array.from({ length: Math.max(0, last) }, (_, i) =>
    oldestFirst ? last - i : i + 1,
  );
  // The oldest page is already here when eBay lists the oldest first: it may be dropped again.
  for (const n of more.slice(0, THREAD_KEEP / EBAY_MESSAGE_PAGE)) {
    const next = await page(n * EBAY_MESSAGE_PAGE);
    unreadable += next.unreadable;
    for (const m of next.items) found.set(m.messageId, m);
  }
  const all = [...found.values()].sort(
    (a, b) => a.writtenAt.getTime() - b.writtenAt.getTime() || (a.messageId < b.messageId ? -1 : 1),
  );
  const messages = all.slice(-THREAD_KEEP);
  return { messages, older: first.total > messages.length, unreadable };
}

export type EbayMessagesResult =
  { skipped: 'disconnected' } | { conversations: number; fetched: number };

export interface EbayMessagesDeps {
  ports: Omit<SyncPorts, 'cursors'>;
  adapter: () => Promise<EbayMessagesAdapter>;
  inbox: EbayInboxRepository;
  vault: Pick<VaultClient, 'ingest' | 'sameBuyer'>;
  notifier: Pick<Notifier, 'raise' | 'resolve'>;
  queue: Pick<JobQueue, 'send'>;
  logger: Logger;
  threadsPerRun?: number;
}

/** ebay.messages (CS-1): one eBay account's new conversations and messages. */
export function ebayMessagesHandler(
  deps: EbayMessagesDeps,
): PhasedHandler<Record<string, never>, EbayMessagesResult> {
  const { ports, inbox } = deps;
  const now = ports.now ?? (() => new Date());
  const most = deps.threadsPerRun ?? THREADS_PER_RUN;

  /** One conversation with something new: its text to the vault, then the rest to db-main. */
  async function bring(
    run: {
      workspaceId: string;
      account: EbayAccountRef;
      call: Call;
      unreadable: (what: 'conversation' | 'message', count: number) => Promise<void>;
      adapter: EbayMessagesAdapter;
      own: string;
      /** The account was read before, so what is new is news. */
      news: boolean;
    },
    c: EbayConversation,
    known: { id: string; deletedThrough: Date | null } | undefined,
  ): Promise<void> {
    const actor = { workspaceId: run.workspaceId };
    const id = known?.id ?? randomUUID();
    const thread = await readThread(run.call, run.adapter, c.conversationId);
    await run.unreadable('message', thread.unreadable);
    let through = known?.deletedThrough ?? null;
    const newest = thread.messages.at(-1)?.writtenAt ?? c.latest.writtenAt;
    const live = thread.messages
      .filter(
        (m) =>
          (through === null || m.writtenAt > through) &&
          messageTextExpiry(m.writtenAt, newest) > now(),
      )
      .map((m) => ({ ...m, ...sideOf(m, run.own) }));
    const missing =
      known === undefined
        ? undefined
        : await ports.tenancy.runWorkspace(actor, (ctx) =>
            inbox.missing(
              ctx,
              id,
              live.map((m) => ({ externalId: m.messageId, sender: m.sender })),
            ),
          );
    const last = live.at(-1);
    const lastAt = last?.writtenAt ?? c.latest.writtenAt;
    const stored: EbayMessageInput[] = [];
    const dropped: string[] = [];
    for (const m of live) {
      if (missing !== undefined && !missing.has(m.messageId)) continue;
      const fields = {
        ...(m.text === '' ? {} : { message_body: m.text }),
        ...(m.buyer === ''
          ? {}
          : m.sender === 'buyer'
            ? { sender_username: m.buyer }
            : { buyer_username: m.buyer }),
      };
      // Nothing to keep: neither words nor a name.
      if (Object.keys(fields).length === 0) continue;
      try {
        const { pii_ref } = await deps.vault.ingest({
          workspace_id: run.workspaceId,
          kind: 'ebay_message',
          channel_account_id: run.account.channelAccountId,
          subject_type: 'conversation',
          subject_id: id,
          placed_at: m.writtenAt.toISOString(),
          delete_after: messageTextExpiry(m.writtenAt, lastAt).toISOString(),
          fields,
        });
        stored.push({
          externalId: m.messageId,
          sender: m.sender,
          writtenAt: m.writtenAt,
          attachments: m.attachments,
          piiRef: pii_ref,
        });
      } catch (err) {
        // AT-10: eBay deleted this buyer, and a conversation has one: nothing of it up to here is
        // kept or asked for again, also what named nobody and is in the vault already.
        if (!(err instanceof VaultError) || err.code !== 'buyer_deleted') throw err;
        if (through === null || lastAt > through) through = lastAt;
        dropped.push(...stored.splice(0).map((s) => s.piiRef));
        break;
      }
    }
    await ports.tenancy.runWorkspace(actor, async (ctx) => {
      const { news } = await inbox.store(
        ctx,
        run.account,
        {
          id,
          externalId: c.conversationId,
          itemId: c.itemId,
          unread: c.unread,
          archived: c.archived,
          lastMessageAt: lastAt,
          lastMessageFrom: last?.sender ?? sideOf(c.latest, run.own).sender,
          olderOnEbay: thread.older || live.length < thread.messages.length,
          ...(through === null ? {} : { deletedThrough: through }),
        },
        stored,
        now(),
      );
      if (stored.length > 0) {
        await deps.queue.send(ebayMessagesKeepJob, {
          ctx,
          idempotencyKey: `ebay.messages_keep:${id}:${lastAt.toISOString()}`,
          payload: { conversation_id: id },
        });
      }
      const [first] = dropped;
      if (first !== undefined) {
        await requestDeletion(deps.queue, ctx, {
          trigger: 'ebay_account_deletion',
          scope: { type: 'refs', pii_refs: dropped },
          idempotencyKey: `ebay_messages:${first}`,
        });
      }
      const record = { kind: 'ebay_conversation', id };
      if (c.unread === 0 || c.archived) await deps.notifier.resolve(ctx, 'cs.ebay_message', record);
      else if (run.news && news > 0)
        await deps.notifier.raise(ctx, { type: 'cs.ebay_message', record, ...run.account });
    });
  }

  async function read(
    workspaceId: string,
    account: EbayAccountRef,
    session: CallSession,
    adapter: EbayMessagesAdapter,
  ): Promise<{ conversations: number; fetched: number }> {
    const actor = { workspaceId };
    const id = account.channelAccountId;
    const startedAt = now();
    const call: Call = (fn) => session.call(EBAY_APIS.messages, fn);
    const before = await ports.tenancy.runWorkspace(actor, (ctx) => inbox.account(ctx, id));
    const oldest = startedAt.getTime() - MESSAGE_TEXT_DAYS * DAY_MS;
    const full =
      before.readAt === null ||
      before.fullAt === null ||
      startedAt.getTime() - before.fullAt.getTime() >= FULL_READ_MS;
    const since = new Date(
      full || before.readAt === null
        ? oldest
        : Math.max(oldest, before.readAt.getTime() - OVERLAP_MS),
    );
    let own = before.username;
    let asked = false;
    /** The seller's username; asked for again when a conversation names someone else (a rename). */
    const ownIn = async (m: EbayMessage): Promise<string> => {
      if (own !== null && (asked || same(m.sender, own) || same(m.recipient, own))) return own;
      const name = await session.call(EBAY_APIS.trading, (a) => adapter.ownUsername(a));
      asked = true;
      own = name;
      await ports.tenancy.runWorkspace(actor, (ctx) => inbox.setUsername(ctx, account, name));
      return name;
    };

    /** What eBay sent and cannot be read is left out, logged by count, and told to the operator. */
    const unreadable = async (what: 'conversation' | 'message', count: number) => {
      if (count === 0) return;
      deps.logger.error(
        { event: `ebay.${what}s_unreadable`, workspaceId, channelAccountId: id, count },
        `eBay ${what}s left out: they could not be read`,
      );
      await session.reportParser(new ProviderParserError('ebay', what, 1, `${what}s`));
    };

    let conversations = 0;
    let fetched = 0;
    for (let offset: number | undefined = 0; offset !== undefined;) {
      const at: number = offset;
      const page = await call((a) => adapter.conversations(a, since, at));
      await unreadable('conversation', page.unreadable);
      const known = await ports.tenancy.runWorkspace(actor, (ctx) =>
        inbox.known(
          ctx,
          id,
          page.items.map((c) => ({
            externalId: c.conversationId,
            latestId: c.latest.messageId,
          })),
        ),
      );
      const settled: { externalId: string; unread: number; archived: boolean }[] = [];
      for (const c of page.items) {
        conversations += 1;
        const here = known.get(c.conversationId);
        const gone = here?.deletedThrough ?? null;
        if (here !== undefined && (here.stored || (gone !== null && c.latest.writtenAt <= gone))) {
          settled.push({ externalId: c.conversationId, unread: c.unread, archived: c.archived });
          continue;
        }
        if (fetched >= most) throw new GovernorWait(new Date(now().getTime() + PENDING_MS));
        await bring(
          {
            workspaceId,
            account,
            call,
            unreadable,
            adapter,
            own: await ownIn(c.latest),
            news: before.readAt !== null,
          },
          c,
          here,
        );
        fetched += 1;
      }
      await ports.tenancy.runWorkspace(actor, async (ctx) => {
        for (const done of await inbox.setStates(ctx, id, settled, now())) {
          await deps.notifier.resolve(ctx, 'cs.ebay_message', {
            kind: 'ebay_conversation',
            id: done,
          });
        }
      });
      offset = page.next;
    }
    await ports.tenancy.runWorkspace(actor, (ctx) => inbox.read(ctx, account, startedAt, full));
    return { conversations, fetched };
  }

  return {
    prepare: async (job) => {
      const workspaceId = job.envelope.workspace_id;
      const actor = { workspaceId };
      const opened = await openEbaySession(deps, job);
      if (opened === undefined) return { skipped: 'disconnected' };
      const { adapter, session, account } = opened;
      let result: EbayMessagesResult;
      try {
        result = await read(workspaceId, account, session, adapter);
      } catch (err) {
        // The run's own pause: the calls it made went well.
        if (err instanceof GovernorWait) {
          await ports.tenancy.runWorkspace(actor, (ctx) => session.succeeded(ctx));
          throw err;
        }
        return callFailed(deps, session, err, {
          workspaceId,
          channelAccountId: account.channelAccountId,
        });
      }
      await ports.tenancy.runWorkspace(actor, (ctx) => session.succeeded(ctx));
      await linkBuyerOrders({ ports, vault: deps.vault, store: inbox }, workspaceId, account);
      return result;
    },
    commit: (_job, result) => Promise.resolve(result),
  };
}

/** Told of every settled write (invariant 3): one of eBay's updates its reply or its state. */
export function ebaySettled(deps: {
  inbox: Pick<EbayInboxRepository, 'settled'>;
  feedback: Pick<EbayFeedbackRepository, 'settled'>;
  queue: Pick<JobQueue, 'send'>;
  now?: () => Date;
}): (ctx: TenantContext, writeId: string) => Promise<void> {
  const now = deps.now ?? (() => new Date());
  return async (ctx, writeId) => {
    await deps.feedback.settled(ctx, writeId);
    const conversationId = await deps.inbox.settled(ctx, writeId, now());
    if (conversationId === undefined) return;
    await deps.queue.send(ebayMessagesKeepJob, {
      ctx,
      idempotencyKey: `ebay.messages_keep:${conversationId}:${writeId}`,
      payload: { conversation_id: conversationId },
    });
  };
}

/** ebay.messages_keep (CS-2): all of a conversation's text goes 30 days after its last message. */
export function ebayMessagesKeepHandler(deps: {
  tenancy: Pick<TenantRunner, 'runWorkspace'>;
  inbox: Pick<EbayInboxRepository, 'activity'>;
  vault: Pick<VaultClient, 'setExpiry'>;
  now?: () => Date;
}): PhasedHandler<{ conversation_id: string }, { updated: number }> {
  const now = deps.now ?? (() => new Date());
  return {
    prepare: async (job) => {
      const workspaceId = job.envelope.workspace_id;
      const kept = await deps.tenancy.runWorkspace({ workspaceId }, (ctx) =>
        deps.inbox.activity(ctx, job.payload.conversation_id),
      );
      let updated = 0;
      for (const { piiRefs, deleteAfter } of kept) {
        // Due already: the next expiry run takes them, whatever date they had.
        const goes = new Date(Math.max(deleteAfter.getTime(), now().getTime())).toISOString();
        for (let i = 0; i < piiRefs.length; i += EXPIRY_MAX) {
          const res = await deps.vault.setExpiry({
            workspace_id: workspaceId,
            pii_refs: piiRefs.slice(i, i + EXPIRY_MAX),
            delete_after: goes,
            reason: 'activity',
          });
          updated += res.updated;
        }
      }
      return { updated };
    },
    commit: (_job, result) => Promise.resolve(result),
  };
}

/** CS-1: a reply, by reference only: its text is read from the vault when it is sent (7a). */
const Reply = z
  .object({
    conversation_id: z.uuid(),
    external_id: z.string().min(1).max(160),
    pii_ref: z.uuid(),
    written_at: z.iso.datetime(),
  })
  .strict();

const Change = z
  .object({
    external_id: z.string().min(1).max(160),
    change: z.enum(['read', 'archived']),
    value: z.boolean(),
  })
  .strict();

/** An attempt eBay refused for its token: it sent nothing, so the next one may send. */
const NotSent = z.object({ not_sent: z.number().int().min(1) });

/** The clocks of eBay and OmniBridge may differ by this much. */
const CLOCK_MS = 5 * MINUTE_MS;

/**
 * The two writes of the inbox. eBay has no key against sending a message twice, so after an
 * attempt that may have reached it the thread is looked at: the reply is there, and that is the
 * answer, or it ends as failed. It is never sent again by itself.
 */
export function ebayMessageOperations(deps: {
  adapter: () => Promise<EbayMessagesAdapter>;
  vault: Pick<VaultClient, 'readFull'>;
  inbox: Pick<EbayInboxRepository, 'account' | 'storedIds' | 'isCurrentChange'>;
  tenancy: Pick<TenantRunner, 'runWorkspace'>;
  now?: () => Date;
}): Readonly<Record<string, OutboundOperation<unknown>>> {
  const now = deps.now ?? (() => new Date());
  const authenticate = async (credential: Parameters<EbayMessagesAdapter['authenticate']>[0]) =>
    (await deps.adapter()).authenticate(credential);

  /** The reply's text; a vault that does not answer makes the write wait, with no attempt spent. */
  const textOf = async (workspaceId: string, piiRef: string): Promise<string> => {
    const text = await deps.vault
      .readFull({ workspaceId, piiRef, purpose: 'inbox' })
      .then((r) => r.fields.message_body)
      .catch((err: unknown) => {
        if (err instanceof VaultError && err.status === 404) return undefined;
        throw new ProviderPending('ebay', new Date(now().getTime() + PENDING_MS), {});
      });
    if (text === undefined) throw new ProviderRejected('ebay', 'ebay.reply_text_gone');
    return text;
  };

  return {
    'ebay.message_reply': {
      operation: 'ebay.message_reply',
      provider: 'ebay',
      api: EBAY_APIS.messages,
      authApi: EBAY_APIS.identity,
      governsCalls: true,
      payload: Reply,
      authenticate,
      send: async (token, p, write) => {
        const adapter = await deps.adapter();
        const actor = { workspaceId: write.workspaceId };
        const text = await textOf(write.workspaceId, p.pii_ref);
        const kept = NotSent.safeParse(write.progress);
        if (write.attempts > 0 && !(kept.success && kept.data.not_sent === write.attempts)) {
          const call: Call = (fn) => write.call(EBAY_APIS.messages, () => fn(token));
          const { messages } = await readThread(call, adapter, p.external_id);
          const { own, stored } = await deps.tenancy.runWorkspace(actor, async (ctx) => ({
            own: (await deps.inbox.account(ctx, write.channelAccountId)).username,
            stored: await deps.inbox.storedIds(
              ctx,
              p.conversation_id,
              messages.map((m) => m.messageId),
            ),
          }));
          const since = Date.parse(p.written_at) - CLOCK_MS;
          const found = messages.find(
            (m) =>
              own !== null &&
              same(m.sender, own) &&
              sameWords(m.text, text) &&
              m.writtenAt.getTime() >= since &&
              !stored.has(m.messageId),
          );
          if (found === undefined) throw new ProviderRejected('ebay', 'ebay.unconfirmed');
          return { message_id: found.messageId, sent_at: found.writtenAt.toISOString() };
        }
        try {
          const sent = await write.call(EBAY_APIS.messages, () => {
            // From here on it may reach eBay, whatever an earlier try of this run was told.
            write.keep({});
            return adapter.sendMessage(token, p.external_id, text);
          });
          return {
            message_id: sent.messageId,
            sent_at: (sent.sentAt ?? now()).toISOString(),
          };
        } catch (err) {
          if (err instanceof AuthFailed) write.keep({ not_sent: write.attempts + 1 });
          // eBay took it and its answer cannot be read: the next attempt looks for it.
          if (err instanceof ProviderParserError) throw new ProviderUnavailable('ebay');
          throw err;
        }
      },
    } satisfies OutboundOperation<z.infer<typeof Reply>>,
    'ebay.conversation_update': {
      operation: 'ebay.conversation_update',
      provider: 'ebay',
      api: EBAY_APIS.messages,
      authApi: EBAY_APIS.identity,
      governsCalls: true,
      payload: Change,
      authenticate,
      send: async (token, p, write) => {
        const current = await deps.tenancy.runWorkspace({ workspaceId: write.workspaceId }, (ctx) =>
          deps.inbox.isCurrentChange(ctx, write.id),
        );
        // A later change replaced this one: sending it would undo that on eBay.
        if (!current) return { superseded: true };
        const adapter = await deps.adapter();
        await write.call(EBAY_APIS.messages, () =>
          adapter.updateConversation(
            token,
            p.external_id,
            p.change === 'read' ? { read: p.value } : { archived: p.value },
          ),
        );
        return { updated: true };
      },
    } satisfies OutboundOperation<z.infer<typeof Change>>,
  };
}
