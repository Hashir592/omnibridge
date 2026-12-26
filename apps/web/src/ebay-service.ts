import type { ebayServiceRoutes } from '@omnibridge/contract';
import { EBAY_THREAD_MAX, pageOffset, pageResult, TOTAL_COUNT_CAP } from '@omnibridge/contract';
import {
  ApiError,
  EBAY_STANDARD_METRICS,
  hasContacts,
  messageTextExpiry,
  nextEbayEvaluation,
  type Notifier,
  type TenantContext,
} from '@omnibridge/core';
import {
  ebayChangeWrite,
  ebayFeedbackReplyWrite,
  ebayReplyWrite,
  type AuditLog,
  type EbayConversationRow,
  type EbayFeedbackPeriods,
  type EbayFeedbackRepository,
  type EbayFeedbackRow,
  type EbayInboxRepository,
  type EbayMessageRow,
  type EbayStandardsReading,
  type EbayStandardsRepository,
  type OrderReads,
} from '@omnibridge/db';
import type { OutboundQueue } from '@omnibridge/queue';
import { VaultError, type VaultClient } from '@omnibridge/vault-client';
import type { Handlers } from './contract.ts';

/** What the eBay messages, feedback and health routes need (T-1502). Absent: they answer 404. */
export interface EbayServiceOptions {
  inbox: Pick<
    EbayInboxRepository,
    | 'list'
    | 'thread'
    | 'reply'
    | 'addReply'
    | 'setReplyWrite'
    | 'update'
    | 'setChangeWrite'
    | 'templates'
    | 'putTemplates'
  >;
  feedback: Pick<
    EbayFeedbackRepository,
    'list' | 'counts' | 'startReply' | 'setReplyWrite' | 'clearText'
  >;
  standards: Pick<EbayStandardsRepository, 'cards'>;
  /** The web token: masks, one conversation's text, and the text of a reply (DP-5). */
  vault: Pick<VaultClient, 'mask' | 'readFull' | 'readConversation' | 'ingest'>;
  outbound: Pick<OutboundQueue, 'enqueue'>;
  reads: Pick<OrderReads, 'filterVisible'>;
  audit: Pick<AuditLog, 'record'>;
  notifier: Pick<Notifier, 'resolve'>;
  /** DEL-4: the off-site journal learns of it, so a restore clears it again. In the request's transaction. */
  feedbackCleared: (
    ctx: TenantContext,
    cleared: { provider: 'amazon' | 'ebay'; feedbackId: string },
  ) => Promise<void>;
  now?: () => Date;
}

const notFound = () => Promise.reject(new ApiError({ status: 404, code: 'not_found' }));
const unavailable = () =>
  Promise.reject(new ApiError({ status: 503, code: 'service_unavailable' }));
const contentDeleted = () =>
  new ApiError({
    status: 409,
    code: 'conflict',
    detail: 'The messages of this conversation are deleted. Reply on eBay.',
  });

const DAY_MS = 86_400_000;

/** The buyer's username is on the message's own side: who wrote it, or who it was written to. */
const buyerOf = (fields: Readonly<Record<string, string>>): string | undefined =>
  fields.sender_username ?? fields.buyer_username;

const messageBody = (m: EbayMessageRow, text: string) => ({
  id: m.id,
  from: m.sender,
  sent_by: m.sentByName,
  at: m.writtenAt.toISOString(),
  text,
  attachments: m.attachments,
  state: m.state,
});

/** CS-3: how far back the feedback list goes. */
const FEEDBACK_DAYS = 365;

const feedbackBody = (f: EbayFeedbackRow, masked: string | undefined) => ({
  id: f.id,
  channel_account_id: f.channelAccountId,
  company_id: f.companyId,
  rating: f.rating,
  comment: f.comment,
  comment_removed: f.commentRemoved,
  left_at: f.leftAt.toISOString(),
  buyer_masked: masked ?? null,
  item_title: f.itemTitle,
  order:
    f.orderId === null || f.orderRef === null ? null : { id: f.orderId, order_ref: f.orderRef },
  reply:
    f.reply === null
      ? null
      : {
          text: f.reply.text,
          by: f.reply.byName,
          at: f.reply.at?.toISOString() ?? null,
          state: f.reply.state,
        },
  can_reply:
    f.rating !== 'withdrawn' &&
    !f.commentRemoved &&
    (f.reply === null || f.reply.state === 'failed'),
});

const countPeriods = (c: EbayFeedbackPeriods) => [
  { period: '30d' as const, ...c['30'] },
  { period: '6m' as const, ...c['180'] },
  { period: '12m' as const, ...c['365'] },
];

/** HLT-2: eBay's own figures as they are; nothing is worked out from them. */
const standardsBody = (r: EbayStandardsReading | null) =>
  r === null
    ? null
    : {
        level: r.level,
        evaluated_at: r.evaluatedAt?.toISOString() ?? null,
        metrics: EBAY_STANDARD_METRICS.map((key) => {
          const { from, to, ...figures } = r.metrics[key];
          return { key, ...figures, period: from === null || to === null ? null : { from, to } };
        }),
      };

/**
 * M15 eBay messages, feedback and health (T-1502: CS-1 to CS-3, HLT-2 to HLT-5). db-main says who,
 * when and what about; the words of a message and any buyer's name are read from pii-vault for the
 * answer and never kept. eBay only, so Amazon's figures are never beside them (HLT-3, AT-22).
 */
export function ebayServiceHandlers(
  options: EbayServiceOptions | undefined,
): Handlers<typeof ebayServiceRoutes> {
  if (options === undefined) {
    return {
      listEbayConversations: notFound,
      viewEbayConversation: notFound,
      replyEbayConversation: notFound,
      updateEbayConversation: notFound,
      getReplyTemplates: unavailable,
      updateReplyTemplates: unavailable,
      listEbayFeedback: notFound,
      getEbayFeedbackCounts: notFound,
      replyEbayFeedback: notFound,
      clearEbayFeedbackText: notFound,
      getEbayHealth: notFound,
    };
  }
  const o = options;
  const now = o.now ?? (() => new Date());

  /** Masked buyers by vault record. The list is still useful without them, so a failure is none. */
  const masks = async (
    tenant: TenantContext,
    rows: readonly { readonly buyerRef: string | null }[],
  ) => {
    const refs = rows.flatMap((r) => (r.buyerRef === null ? [] : [r.buyerRef]));
    if (refs.length === 0) return new Map<string, string | undefined>();
    const { records } = await o.vault
      .mask(tenant.workspaceId, refs)
      .catch(() => ({ records: [] as { pii_ref: string; fields: Record<string, string> }[] }));
    return new Map(records.map((r) => [r.pii_ref, buyerOf(r.fields)]));
  };

  const conversationBody = (
    c: EbayConversationRow,
    masked: ReadonlyMap<string, string | undefined>,
  ) => ({
    id: c.id,
    channel_account_id: c.channelAccountId,
    company_id: c.companyId,
    buyer_masked: (c.buyerRef === null ? undefined : masked.get(c.buyerRef)) ?? null,
    listing: c.itemId === null ? null : { item_id: c.itemId, title: c.itemTitle },
    order:
      c.orderId === null || c.orderRef === null ? null : { id: c.orderId, order_ref: c.orderRef },
    last_message_at: c.lastMessageAt.toISOString(),
    last_message_from: c.lastMessageFrom,
    unread: c.unread,
    archived: c.archived,
    content: c.buyerRef === null ? ('deleted' as const) : ('present' as const),
  });

  const textsOf = async (
    tenant: TenantContext,
    conversationId: string,
    messages: readonly EbayMessageRow[],
    actorUserId: string,
  ) => {
    if (messages.length === 0) return new Map<string, string>();
    const read = await o.vault.readConversation({
      workspaceId: tenant.workspaceId,
      conversationId,
      piiRefs: messages.map((m) => m.piiRef),
      actorUserId,
    });
    return new Map(read.messages.map((m) => [m.pii_ref, m.text]));
  };

  const endNotice = (tenant: TenantContext, id: string) =>
    o.notifier.resolve(tenant, 'cs.ebay_message', { kind: 'ebay_conversation', id });

  return {
    listEbayConversations: async ({ tenant, query }) => {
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
            archived: capped(views.archived),
          },
          updated_at: updatedAt?.toISOString() ?? null,
        },
      };
    },

    viewEbayConversation: async ({ tenant, session, params, request }) => {
      const thread = await o.inbox.thread(tenant, params.conversationId, EBAY_THREAD_MAX);
      if (thread === undefined) return notFound();
      const { conversation } = thread;
      // DP-7: the vault logs the read with the user; the audit log says who, which and when.
      const texts = await textsOf(tenant, conversation.id, thread.messages, session.userId);
      await o.audit.record(tenant, {
        action: 'ebay_conversation.viewed',
        actor: { kind: 'user', userId: session.userId },
        entityId: conversation.id,
        ip: request.ip,
      });
      // One the vault no longer has was deleted a moment ago: db-main hears of it next.
      const messages = thread.messages.flatMap((m) => {
        const text = texts.get(m.piiRef);
        return text === undefined ? [] : [messageBody(m, text)];
      });
      const gone = messages.length === 0;
      const shown = gone ? { ...conversation, buyerRef: null } : conversation;
      return {
        status: 200,
        body: {
          conversation: conversationBody(shown, await masks(tenant, [shown])),
          messages,
          older_on_ebay: conversation.olderOnEbay,
          delete_after: gone ? null : (thread.deleteAfter?.toISOString() ?? null),
        },
      };
    },

    replyEbayConversation: async ({ tenant, session, params, body }) => {
      const thread = await o.inbox.thread(tenant, params.conversationId, 1);
      if (thread === undefined) return notFound();
      const { conversation } = thread;
      const before = await o.inbox.reply(tenant, conversation.id, body.client_ref);
      if (before !== undefined) {
        const texts = await textsOf(tenant, conversation.id, [before], session.userId);
        return { status: 202, body: messageBody(before, texts.get(before.piiRef) ?? body.text) };
      }
      if (conversation.buyerRef === null) throw contentDeleted();
      const at = now();
      // DP-5: a reply carries the buyer's name too, so eBay's deletion of that buyer finds it.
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
      const { pii_ref } = await o.vault
        .ingest({
          workspace_id: tenant.workspaceId,
          kind: 'ebay_message',
          channel_account_id: conversation.channelAccountId,
          subject_type: 'conversation',
          subject_id: conversation.id,
          // A buyer eBay deleted since they last wrote is refused, like their own messages are.
          placed_at: conversation.lastMessageAt.toISOString(),
          delete_after: messageTextExpiry(at, at).toISOString(),
          fields: {
            message_body: body.text,
            ...(buyer === undefined ? {} : { buyer_username: buyer }),
          },
        })
        .catch((err: unknown) => {
          throw err instanceof VaultError && err.code === 'buyer_deleted' ? contentDeleted() : err;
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
        const write = await o.outbound.enqueue(tenant, ebayReplyWrite(conversation, added.message));
        await o.inbox.setReplyWrite(tenant, added.message.id, write.id);
        await endNotice(tenant, conversation.id);
      }
      return { status: 202, body: messageBody(added.message, body.text) };
    },

    updateEbayConversation: async ({ tenant, params, body }) => {
      const updated = await o.inbox.update(
        tenant,
        params.conversationId,
        { read: body.read, archived: body.archived },
        now(),
      );
      if (updated === undefined) return notFound();
      const { conversation, changed } = updated;
      for (const change of changed) {
        const value = change === 'read' ? body.read === true : body.archived === true;
        const write = await o.outbound.enqueue(
          tenant,
          ebayChangeWrite(conversation, change, value),
        );
        await o.inbox.setChangeWrite(tenant, conversation.id, change, write.id);
      }
      if (conversation.unread === 0 || conversation.archived) {
        await endNotice(tenant, conversation.id);
      }
      return {
        status: 200,
        body: conversationBody(conversation, await masks(tenant, [conversation])),
      };
    },

    getReplyTemplates: async ({ tenant }) => ({
      status: 200,
      body: { templates: await o.inbox.templates(tenant) },
    }),

    updateReplyTemplates: async ({ body, tenant, session, request }) => {
      const before = await o.inbox.templates(tenant);
      await o.inbox.putTemplates(tenant, body.templates);
      await o.audit.record(tenant, {
        action: 'reply_templates.changed',
        actor: { kind: 'user', userId: session.userId },
        entityId: tenant.workspaceId,
        before: { template_count: before.length },
        after: { template_count: body.templates.length },
        ip: request.ip,
      });
      return { status: 200, body };
    },

    listEbayFeedback: async ({ tenant, query }) => {
      const filter = {
        companyId: query.company_id,
        channelAccountId: query.channel_account_id,
        rating: query.rating,
      };
      if (!(await o.reads.filterVisible(tenant, filter))) return notFound();
      const { items, total } = await o.feedback.list(
        tenant,
        filter,
        new Date(now().getTime() - FEEDBACK_DAYS * DAY_MS),
        { offset: pageOffset(query), limit: query.limit },
        TOTAL_COUNT_CAP + 1,
      );
      const masked = await masks(tenant, items);
      return {
        status: 200,
        body: await pageResult({
          items: items.map((f) => feedbackBody(f, masked.get(f.buyerRef ?? ''))),
          page: query.page,
          limit: query.limit,
          countUpTo: () => Promise.resolve(total),
        }),
      };
    },

    getEbayFeedbackCounts: async ({ tenant, query }) => {
      const filter = { companyId: query.company_id };
      if (!(await o.reads.filterVisible(tenant, filter))) return notFound();
      const accounts = await o.feedback.counts(tenant, filter);
      return {
        status: 200,
        body: {
          accounts: accounts.map((a) => ({
            channel_account_id: a.channelAccountId,
            company_id: a.companyId,
            periods: a.counts === null ? [] : countPeriods(a.counts),
            updated_at: a.readAt?.toISOString() ?? null,
          })),
        },
      };
    },

    replyEbayFeedback: async ({ tenant, session, params, body }) => {
      // DP-8: it would be public on eBay for good, and it cannot be told whose it is.
      if (hasContacts(body.text)) {
        throw new ApiError({
          status: 422,
          code: 'validation_failed',
          detail:
            'This reply is public on eBay for good. Take out the email address, phone number or other long number, then send it again.',
        });
      }
      const at = now();
      const row = await o.feedback.startReply(tenant, params.feedbackId, {
        text: body.text,
        userId: session.userId,
        at,
      });
      if (row === undefined) return notFound();
      if (row === 'taken') {
        throw new ApiError({
          status: 409,
          code: 'conflict',
          detail: 'This feedback already has a reply, was taken back, or its comment was removed.',
        });
      }
      const write = await o.outbound.enqueue(tenant, ebayFeedbackReplyWrite(row, at));
      await o.feedback.setReplyWrite(tenant, row.id, write.id);
      await o.notifier.resolve(tenant, 'cs.negative_feedback', {
        kind: 'ebay_feedback',
        id: row.id,
      });
      const masked = await masks(tenant, [row]);
      return { status: 202, body: feedbackBody(row, masked.get(row.buyerRef ?? '')) };
    },

    clearEbayFeedbackText: async ({ tenant, session, params, request }) => {
      const done = await o.feedback.clearText(tenant, params.feedbackId, now());
      if (done === undefined) return notFound();
      if (done.cleared) {
        await o.audit.record(tenant, {
          action: 'feedback.text_cleared',
          actor: { kind: 'user', userId: session.userId },
          entityId: params.feedbackId,
          after: { provider: 'ebay' },
          ip: request.ip,
        });
        await o.feedbackCleared(tenant, { provider: 'ebay', feedbackId: params.feedbackId });
      }
      const masked = await masks(tenant, [done.row]);
      return { status: 200, body: feedbackBody(done.row, masked.get(done.row.buyerRef ?? '')) };
    },

    getEbayHealth: async ({ tenant, query }) => {
      const filter = { companyId: query.company_id };
      if (!(await o.reads.filterVisible(tenant, filter))) return notFound();
      const cards = await o.standards.cards(tenant, filter);
      return {
        status: 200,
        body: {
          accounts: cards.map((c) => ({
            channel_account_id: c.channelAccountId,
            company_id: c.companyId,
            current: standardsBody(c.current),
            projected: standardsBody(c.projected),
            next_evaluation: nextEbayEvaluation(c.projected?.month ?? null),
            updated_at: c.readAt?.toISOString() ?? null,
            read_failed_at: c.failedAt?.toISOString() ?? null,
          })),
        },
      };
    },
  };
}
