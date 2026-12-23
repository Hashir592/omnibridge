import { randomBytes, randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';
import type { amazonMessageRoutes } from '@omnibridge/contract';
import { AMAZON_THREAD_MAX, pageOffset, pageResult, TOTAL_COUNT_CAP } from '@omnibridge/contract';
import {
  AMAZON_MESSAGES_ADDRESS,
  amazonInboundAddress,
  ApiError,
  hasOtherLink,
  messageTextExpiry,
  type Notifier,
  type TenantContext,
} from '@omnibridge/core';
import {
  amazonReplyWrite,
  type AmazonAccountRepository,
  type AmazonConversationRow,
  type AmazonInboxRepository,
  type AmazonMessageRow,
  type AmazonMessagingRow,
  type AuditLog,
  type ConnectionRepository,
  type OrderReads,
} from '@omnibridge/db';
import { amazonMessageTestJob, type JobQueue, type OutboundQueue } from '@omnibridge/queue';
import { VaultError, type VaultClient } from '@omnibridge/vault-client';
import type { Handlers } from './contract.ts';

/** What the Amazon buyer messages routes need (T-1803). Absent: they answer 404. */
export interface AmazonMessagesOptions {
  inbox: Pick<
    AmazonInboxRepository,
    | 'list'
    | 'thread'
    | 'reply'
    | 'sites'
    | 'addReply'
    | 'setReplyWrite'
    | 'update'
    | 'file'
    | 'messaging'
    | 'start'
    | 'startTest'
  >;
  /** The web token: masks, one conversation's words and files, and the text of a reply (DP-5). */
  vault: Pick<VaultClient, 'mask' | 'readFull' | 'readConversation' | 'readMessageFile' | 'ingest'>;
  connections: Pick<ConnectionRepository, 'get'>;
  accounts: Pick<AmazonAccountRepository, 'get'>;
  outbound: Pick<OutboundQueue, 'enqueue'>;
  queue: Pick<JobQueue, 'send'>;
  reads: Pick<OrderReads, 'filterVisible'>;
  audit: Pick<AuditLog, 'record'>;
  notifier: Pick<Notifier, 'resolve'>;
  now?: () => Date;
}

const notFound = () => Promise.reject(new ApiError({ status: 404, code: 'not_found' }));
const conflict = (detail: string) => new ApiError({ status: 409, code: 'conflict', detail });
const contentDeleted = () =>
  conflict('The messages of this conversation are deleted. Reply in Seller Central.');

/** CS-6: Amazon expects an answer to a buyer within this. */
const REPLY_DUE_MS = 24 * 3_600_000;
/** The mailbox is read every 2 minutes: a test email not seen by then is lost. */
const TEST_LOST_MS = 10 * 60_000;

/** The buyer's address is on the message's own side: who wrote it, or who it was written to. */
const buyerOf = (fields: Readonly<Record<string, string>>): string | undefined =>
  fields.sender_address ?? fields.buyer_address;

interface Words {
  text: string;
  subject?: string | undefined;
  file_names?: string[] | undefined;
}

const messageBody = (m: AmazonMessageRow, words: Words) => ({
  id: m.id,
  from: m.sender,
  sent_by: m.sentByName,
  at: m.writtenAt.toISOString(),
  text: words.text,
  attachments: m.files.map((f) => ({
    id: f.id,
    filename: words.file_names?.[f.position] ?? 'file',
    content_type: f.contentType,
    size_bytes: f.sizeBytes,
    state: f.state,
  })),
  attachments_left_out: m.filesLeftOut,
  state: m.state,
});

/**
 * M18 Amazon buyer messages (T-1803, CS-6). db-main says who, when and which order; the subject, the
 * words, the file names and the buyer's address are read from pii-vault for the answer and never
 * kept. A reply is queued here and emailed by the worker, to the buyer's address at Amazon only.
 */
export function amazonMessageHandlers(
  options: AmazonMessagesOptions | undefined,
): Handlers<typeof amazonMessageRoutes> {
  if (options === undefined) {
    return {
      listAmazonConversations: notFound,
      viewAmazonConversation: notFound,
      replyAmazonConversation: notFound,
      updateAmazonConversation: notFound,
      downloadAmazonAttachment: notFound,
      getAmazonMessaging: notFound,
      startAmazonMessaging: notFound,
      testAmazonMessaging: notFound,
    };
  }
  const o = options;
  const now = o.now ?? (() => new Date());

  /** Masked buyers by vault record. The list is still useful without them, so a failure is none. */
  const masks = async (tenant: TenantContext, rows: readonly AmazonConversationRow[]) => {
    const refs = rows.flatMap((r) => (r.buyerRef === null ? [] : [r.buyerRef]));
    if (refs.length === 0) return new Map<string, string | undefined>();
    const { records } = await o.vault
      .mask(tenant.workspaceId, refs)
      .catch(() => ({ records: [] as { pii_ref: string; fields: Record<string, string> }[] }));
    return new Map(records.map((r) => [r.pii_ref, buyerOf(r.fields)]));
  };

  const conversationBody = (
    c: AmazonConversationRow,
    masked: ReadonlyMap<string, string | undefined>,
  ) => ({
    id: c.id,
    channel_account_id: c.channelAccountId,
    company_id: c.companyId,
    buyer_masked: (c.buyerRef === null ? undefined : masked.get(c.buyerRef)) ?? null,
    order:
      c.orderId === null || c.orderRef === null ? null : { id: c.orderId, order_ref: c.orderRef },
    last_message_at: c.lastMessageAt.toISOString(),
    last_message_from: c.lastMessageFrom,
    unread: c.unread,
    done: c.done,
    reply_due_at:
      c.waitingSince === null || c.done || c.buyerRef === null
        ? null
        : new Date(c.waitingSince.getTime() + REPLY_DUE_MS).toISOString(),
    content: c.buyerRef === null ? ('deleted' as const) : ('present' as const),
  });

  const wordsOf = async (
    tenant: TenantContext,
    conversationId: string,
    messages: readonly AmazonMessageRow[],
    actorUserId: string,
  ) => {
    if (messages.length === 0) return new Map<string, Words>();
    const read = await o.vault.readConversation({
      workspaceId: tenant.workspaceId,
      conversationId,
      piiRefs: messages.map((m) => m.piiRef),
      actorUserId,
    });
    return new Map(read.messages.map((m) => [m.pii_ref, m]));
  };

  const endNotice = (tenant: TenantContext, id: string) =>
    o.notifier.resolve(tenant, 'cs.amazon_message', { kind: 'amazon_conversation', id });

  /** AMZ-6: Amazon confirmed the account, it is authorised, and its data is not being deleted. */
  const connected = async (tenant: TenantContext, id: string) => {
    const account = await o.connections.get(tenant, id, now());
    if (account === undefined || account.status === 'disconnected') return false;
    const amazon = await o.accounts.get(tenant, id, now());
    return amazon !== undefined && amazon.checkedAt !== null && amazon.deletion === null;
  };

  const messagingBody = (m: AmazonMessagingRow) => ({
    state:
      m.token === null
        ? ('off' as const)
        : m.lastReceivedAt === null
          ? ('waiting' as const)
          : ('working' as const),
    inbound_address: m.token === null ? null : amazonInboundAddress(m.token),
    approved_sender: AMAZON_MESSAGES_ADDRESS,
    last_received_at: m.lastReceivedAt?.toISOString() ?? null,
    test:
      m.test === null
        ? null
        : {
            state:
              m.test.state === 'sending' && now().getTime() - m.test.sentAt.getTime() > TEST_LOST_MS
                ? ('failed' as const)
                : m.test.state,
            sent_at: m.test.sentAt.toISOString(),
          },
  });

  return {
    listAmazonConversations: async ({ tenant, query }) => {
      const filter = {
        companyId: query.company_id,
        channelAccountId: query.channel_account_id,
        view: query.view,
      };
      // A filter naming an account or company the user cannot see is a 404, never an empty list.
      if (!(await o.reads.filterVisible(tenant, filter))) return notFound();
      const { items, views, updatedAt } = await o.inbox.list(
        tenant,
        filter,
        { offset: pageOffset(query), limit: query.limit },
        TOTAL_COUNT_CAP + 1,
      );
      const masked = await masks(tenant, items);
      const capped = (n: number) => ({
        total: Math.min(n, TOTAL_COUNT_CAP),
        capped: n > TOTAL_COUNT_CAP,
      });
      return {
        status: 200,
        body: {
          ...(await pageResult({
            items: items.map((c) => conversationBody(c, masked)),
            page: query.page,
            limit: query.limit,
            countUpTo: () => Promise.resolve(views[query.view]),
          })),
          view_counts: {
            open: capped(views.open),
            unread: capped(views.unread),
            done: capped(views.done),
          },
          updated_at: updatedAt?.toISOString() ?? null,
        },
      };
    },

    viewAmazonConversation: async ({ tenant, session, params, request }) => {
      const thread = await o.inbox.thread(tenant, params.conversationId, AMAZON_THREAD_MAX);
      if (thread === undefined) return notFound();
      const { conversation } = thread;
      // DP-7: the vault logs the read with the user; the audit log says who, which and when.
      const words = await wordsOf(tenant, conversation.id, thread.messages, session.userId);
      await o.audit.record(tenant, {
        action: 'amazon_conversation.viewed',
        actor: { kind: 'user', userId: session.userId },
        entityId: conversation.id,
        ip: request.ip,
      });
      // One the vault no longer has was deleted a moment ago: db-main hears of it next.
      const present = thread.messages.flatMap((m) => {
        const w = words.get(m.piiRef);
        return w === undefined ? [] : [{ m, w }];
      });
      const gone = present.length === 0;
      const shown = gone ? { ...conversation, buyerRef: null } : conversation;
      return {
        status: 200,
        body: {
          conversation: conversationBody(shown, await masks(tenant, [shown])),
          subject:
            present.findLast(({ m, w }) => m.sender === 'buyer' && w.subject !== undefined)?.w
              .subject ??
            present.findLast(({ w }) => w.subject !== undefined)?.w.subject ??
            null,
          messages: present.map(({ m, w }) => messageBody(m, w)),
          older_deleted: !gone && conversation.olderDeleted,
          delete_after: gone ? null : (thread.deleteAfter?.toISOString() ?? null),
        },
      };
    },

    replyAmazonConversation: async ({ tenant, session, params, body }) => {
      const thread = await o.inbox.thread(tenant, params.conversationId, 1);
      if (thread === undefined) return notFound();
      const { conversation } = thread;
      const before = await o.inbox.reply(tenant, conversation.id, body.client_ref);
      if (before !== undefined) {
        const words = await wordsOf(tenant, conversation.id, [before], session.userId);
        return {
          status: 202,
          body: messageBody(before, words.get(before.piiRef) ?? { text: body.text }),
        };
      }
      if (conversation.buyerRef === null) throw contentDeleted();
      if (!(await connected(tenant, conversation.channelAccountId)))
        throw conflict('This Amazon account is not connected. Reply in Seller Central.');
      if (hasOtherLink(body.text, await o.inbox.sites(tenant, conversation.companyId)))
        throw new ApiError({
          status: 422,
          code: 'link_not_allowed',
          detail: 'Amazon allows no links to other websites. Take the link out.',
        });
      const at = now();
      const { fields } = await o.vault
        .readFull({
          workspaceId: tenant.workspaceId,
          piiRef: conversation.buyerRef,
          purpose: 'inbox',
          actorUserId: session.userId,
        })
        .catch((err: unknown) => {
          throw err instanceof VaultError && err.status === 404 ? contentDeleted() : err;
        });
      const buyer = buyerOf(fields);
      if (buyer === undefined) throw new Error('an Amazon message without its buyer');
      const { pii_ref } = await o.vault.ingest({
        workspace_id: tenant.workspaceId,
        kind: 'amazon_message',
        channel: 'amazon',
        channel_account_id: conversation.channelAccountId,
        subject_type: 'conversation',
        subject_id: conversation.id,
        placed_at: conversation.lastMessageAt.toISOString(),
        delete_after: messageTextExpiry(at, at).toISOString(),
        fields: {
          message_body: body.text,
          ...(fields.subject === undefined ? {} : { subject: fields.subject }),
          buyer_address: buyer,
        },
      });
      const added = await o.inbox.addReply(tenant, {
        conversationId: conversation.id,
        clientRef: body.client_ref,
        piiRef: pii_ref,
        userId: session.userId,
        at,
      });
      if (added === undefined) return notFound();
      if (added === 'deleted') throw contentDeleted();
      if (added.created) {
        const write = await o.outbound.enqueue(
          tenant,
          amazonReplyWrite(conversation, added.message),
        );
        await o.inbox.setReplyWrite(tenant, added.message.id, write.id);
        await endNotice(tenant, conversation.id);
      }
      return { status: 202, body: messageBody(added.message, { text: body.text }) };
    },

    updateAmazonConversation: async ({ tenant, params, body }) => {
      const conversation = await o.inbox.update(
        tenant,
        params.conversationId,
        { read: body.read, done: body.done },
        now(),
      );
      if (conversation === undefined) return notFound();
      if (conversation.unread === 0 || conversation.done) await endNotice(tenant, conversation.id);
      return {
        status: 200,
        body: conversationBody(conversation, await masks(tenant, [conversation])),
      };
    },

    downloadAmazonAttachment: async ({ tenant, session, params, request }) => {
      const file = await o.inbox.file(tenant, params.conversationId, params.attachmentId);
      if (file === undefined) return notFound();
      if (file.state !== 'clean')
        throw new ApiError({
          status: 409,
          code: 'file_not_ready',
          detail: 'This file did not pass the virus check, so it was not kept.',
        });
      const content = await o.vault
        .readMessageFile({
          workspaceId: tenant.workspaceId,
          fileId: file.id,
          piiRef: file.piiRef,
          actorUserId: session.userId,
        })
        .catch((err: unknown) => {
          throw err instanceof VaultError && err.status === 404
            ? new ApiError({ status: 404, code: 'not_found' })
            : err;
        });
      await o.audit.record(tenant, {
        action: 'amazon_conversation.file_downloaded',
        actor: { kind: 'user', userId: session.userId },
        entityId: params.conversationId,
        ip: request.ip,
      });
      return {
        status: 200,
        body: {
          stream: Readable.from([content]),
          contentType: file.contentType,
          sizeBytes: content.length,
        },
      };
    },

    getAmazonMessaging: async ({ tenant, params }) => {
      const m = await o.inbox.messaging(tenant, params.accountId);
      return m === undefined ? notFound() : { status: 200, body: messagingBody(m) };
    },

    startAmazonMessaging: async ({ tenant, session, params, request }) => {
      const m = await o.inbox.messaging(tenant, params.accountId);
      if (m === undefined) return notFound();
      if (m.token !== null) return { status: 200, body: messagingBody(m) };
      const made = randomBytes(16).toString('hex');
      const token = await o.inbox.start(
        tenant,
        { channelAccountId: params.accountId, companyId: m.companyId },
        made,
        now(),
      );
      if (token === made) {
        await o.audit.record(tenant, {
          action: 'amazon_messages.started',
          actor: { kind: 'user', userId: session.userId },
          entityId: params.accountId,
          ip: request.ip,
        });
      }
      return { status: 200, body: messagingBody({ ...m, token }) };
    },

    testAmazonMessaging: async ({ tenant, params }) => {
      const m = await o.inbox.messaging(tenant, params.accountId);
      if (m === undefined) return notFound();
      if (m.token === null) throw conflict('This account has no address yet. Get one first.');
      const testId = randomUUID();
      if (await o.inbox.startTest(tenant, params.accountId, testId, now())) {
        await o.queue.send(amazonMessageTestJob, {
          ctx: tenant,
          channelAccountId: params.accountId,
          idempotencyKey: `amazon.message_test:${testId}`,
          payload: { test_id: testId },
        });
      }
      const after = await o.inbox.messaging(tenant, params.accountId);
      return after === undefined ? notFound() : { status: 202, body: messagingBody(after) };
    },
  };
}
