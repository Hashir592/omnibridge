import { z } from 'zod';
import { pagedOf, pageQuery } from '../pages.ts';
import { defineRoute } from '../route.ts';
import { CappedCountSchema } from './orders.ts';

/*
 * M15 eBay messages, feedback and health (T-1502): one inbox (CS-1, CS-2), seller feedback (CS-3)
 * and one health card per eBay account (HLT-2 to HLT-5). eBay only: Amazon's figures have their
 * own routes and shapes, so no answer can hold both (HLT-3, AT-22).
 *
 * Message text and buyer usernames are buyer PII (CS-2, DP-5): they come from pii-vault, on the
 * thread route alone, and every such read is logged. A list has masked usernames and no text.
 */

const At = z.iso.datetime();
const Day = z.iso.date();
const Count = z.number().int().min(0);

const serviceTab = {
  auth: 'session',
  tab: 'customer-service',
  adminOnly: false,
  companyScoped: true,
} as const;

const healthTab = {
  auth: 'session',
  tab: 'account-health',
  adminOnly: false,
  companyScoped: true,
} as const;

const byCompany = z.object({ company_id: z.uuid().optional() });
const byAccount = byCompany.extend({ channel_account_id: z.uuid().optional() });

/** Text a seller types: plain, and never empty or only spaces. */
const PlainText = (max: number) => z.string().trim().min(1).max(max);

/** An order the user may open; null when there is none, or it is older than OmniBridge's copy. */
const OrderLink = z.object({ id: z.uuid(), order_ref: z.string() }).nullable();

/**
 * How far something written in OmniBridge has got. `failed`: eBay refused it, or never confirmed
 * it. It is not sent again by itself, so a buyer never gets the same words twice.
 */
export const EbaySendStateSchema = z
  .enum(['sending', 'sent', 'failed'])
  .meta({ id: 'EbaySendState' });

// ---- Messages (CS-1, CS-2) ---------------------------------------------------------------------

export const EbayConversationSchema = z
  .object({
    id: z.uuid(),
    channel_account_id: z.uuid(),
    company_id: z.uuid(),
    /** For example "j***7". Null once the content is deleted, or when the vault cannot answer. */
    buyer_masked: z.string().nullable(),
    /** The listing it is about. `title` is null when OmniBridge does not have the listing. */
    listing: z.object({ item_id: z.string(), title: z.string().nullable() }).nullable(),
    order: OrderLink,
    last_message_at: At,
    last_message_from: z.enum(['buyer', 'seller']),
    /** Unread messages. */
    unread: Count,
    archived: z.boolean(),
    /** CS-2: `deleted` 30 days after the last activity. The row stays, its text does not. */
    content: z.enum(['present', 'deleted']),
  })
  .meta({ id: 'EbayConversation' });

export const EbayMessageSchema = z
  .object({
    id: z.uuid(),
    from: z.enum(['buyer', 'seller']),
    /** Who wrote it in OmniBridge; null for the buyer's, and for one written on eBay. */
    sent_by: z.string().nullable(),
    at: At,
    /** Plain text. Show it as text, never as HTML. */
    text: z.string(),
    /** Pictures or files eBay holds with the message. They are opened on eBay. */
    attachments: Count,
    state: EbaySendStateSchema,
  })
  .meta({ id: 'EbayMessage' });

/** Most messages one thread answers: the newest ones. */
export const EBAY_THREAD_MAX = 200;

export const EbayThreadSchema = z
  .object({
    conversation: EbayConversationSchema,
    /** Oldest first. Empty once the content is deleted. */
    messages: z.array(EbayMessageSchema).max(EBAY_THREAD_MAX),
    /** There are older messages than these; they can be read on eBay. */
    older_on_ebay: z.boolean(),
    /** CS-2: when the text goes if nothing more is written; null once it has gone. */
    delete_after: At.nullable(),
  })
  .meta({ id: 'EbayThread' });

/**
 * CS-1: the conversations with buyers, newest first. `open` is every one that is not archived.
 * The counts stop at 10,000 like every list's (ADR-040), and follow the company and account
 * filters, not the view.
 */
export const listEbayConversations = defineRoute({
  id: 'listEbayConversations',
  method: 'GET',
  path: '/customer-service/ebay/conversations',
  summary: 'eBay conversations, newest first (no message text)',
  query: pageQuery.extend({
    ...byAccount.shape,
    view: z.enum(['open', 'unread', 'archived']).default('open'),
  }),
  responses: {
    200: pagedOf(EbayConversationSchema).extend({
      view_counts: z.object({
        open: CappedCountSchema,
        unread: CappedCountSchema,
        archived: CappedCountSchema,
      }),
      /** When eBay was last read; the oldest of the accounts shown. Null before the first read. */
      updated_at: At.nullable(),
    }),
  },
  ...serviceTab,
});

/**
 * CS-1: one conversation with its text, read from pii-vault and logged (user, conversation, time).
 * A POST because every call is a logged access. It does not mark the conversation read.
 */
export const viewEbayConversation = defineRoute({
  id: 'viewEbayConversation',
  method: 'POST',
  path: '/customer-service/ebay/conversations/:conversationId/view',
  summary: 'Show one eBay conversation with its messages (logged)',
  params: z.object({ conversationId: z.uuid() }),
  responses: { 200: EbayThreadSchema },
  ...serviceTab,
});

/** eBay's limit for one message. */
export const EBAY_MESSAGE_MAX = 2000;

/**
 * CS-1: a plain-text reply. It is kept at once as `sending` and goes to eBay within a minute.
 * `client_ref` makes a resend harmless: the same reply comes back. 409 when the content of the
 * conversation is already deleted.
 */
export const replyEbayConversation = defineRoute({
  id: 'replyEbayConversation',
  method: 'POST',
  path: '/customer-service/ebay/conversations/:conversationId/replies',
  summary: 'Reply to an eBay buyer',
  params: z.object({ conversationId: z.uuid() }),
  body: z.object({ client_ref: z.uuid(), text: PlainText(EBAY_MESSAGE_MAX) }).strict(),
  responses: { 202: EbayMessageSchema },
  ...serviceTab,
});

/** CS-1: read or unread, archived or back in the inbox. It changes here at once, then on eBay. */
export const updateEbayConversation = defineRoute({
  id: 'updateEbayConversation',
  method: 'PATCH',
  path: '/customer-service/ebay/conversations/:conversationId',
  summary: 'Mark an eBay conversation read, unread, archived or open',
  params: z.object({ conversationId: z.uuid() }),
  body: z
    .object({ read: z.boolean().optional(), archived: z.boolean().optional() })
    .strict()
    .refine((b) => b.read !== undefined || b.archived !== undefined, {
      message: 'read or archived is required',
    }),
  responses: { 200: EbayConversationSchema },
  ...serviceTab,
});

// ---- Saved replies (CS-1, SHOULD) --------------------------------------------------------------

export const ReplyTemplateSchema = z
  .object({ id: z.uuid(), name: PlainText(60), text: PlainText(EBAY_MESSAGE_MAX) })
  .strict()
  .meta({ id: 'ReplyTemplate' });

const ReplyTemplates = z
  .object({
    templates: z
      .array(ReplyTemplateSchema)
      .max(50)
      .refine((all) => new Set(all.map((t) => t.id)).size === all.length, {
        message: 'each template needs its own id',
      }),
  })
  .strict()
  .meta({ id: 'ReplyTemplates' });

const templateRoute = { ...serviceTab, companyScoped: false } as const;

/** The workspace's saved replies, in its own order. */
export const getReplyTemplates = defineRoute({
  id: 'getReplyTemplates',
  method: 'GET',
  path: '/customer-service/reply-templates',
  summary: 'Saved replies of the workspace',
  responses: { 200: ReplyTemplates },
  ...templateRoute,
});

/** The whole list, in the order to show. A new one brings its own new UUID. Audited. */
export const updateReplyTemplates = defineRoute({
  id: 'updateReplyTemplates',
  method: 'PUT',
  path: '/customer-service/reply-templates',
  summary: 'Change the saved replies of the workspace',
  body: ReplyTemplates,
  responses: { 200: ReplyTemplates },
  ...templateRoute,
  adminOnly: true,
});

// ---- Seller feedback (CS-3) --------------------------------------------------------------------

/** `withdrawn`: taken back on eBay. It counts for nothing, but its comment is still shown. */
export const EbayFeedbackRatingSchema = z
  .enum(['positive', 'neutral', 'negative', 'withdrawn'])
  .meta({ id: 'EbayFeedbackRating' });

export const EbayFeedbackSchema = z
  .object({
    id: z.uuid(),
    channel_account_id: z.uuid(),
    company_id: z.uuid(),
    rating: EbayFeedbackRatingSchema,
    comment: z.string().nullable(),
    /**
     * The comment was deleted on an eBay deletion notice, on an erasure request (ADR-109) or by an
     * admin (`clearEbayFeedbackText`). It takes no reply. False with no comment: the buyer left only a rating, which can be answered.
     */
    comment_removed: z.boolean(),
    left_at: At,
    buyer_masked: z.string().nullable(),
    /** The item's title as eBay gives it; none for a listing that ended over 90 days ago. */
    item_title: z.string().nullable(),
    order: OrderLink,
    /** `by` and `at` are null for a reply written on eBay. */
    reply: z
      .object({
        text: z.string(),
        by: z.string().nullable(),
        at: At.nullable(),
        state: EbaySendStateSchema,
      })
      .nullable(),
    /** eBay takes one reply and never lets it be changed. True again after a `failed` one. */
    can_reply: z.boolean(),
  })
  .meta({ id: 'EbayFeedback' });

/** CS-3: new feedback by rating, newest first, for the last 12 months. */
export const listEbayFeedback = defineRoute({
  id: 'listEbayFeedback',
  method: 'GET',
  path: '/customer-service/ebay/feedback',
  summary: 'eBay seller feedback, newest first',
  query: pageQuery.extend({
    ...byAccount.shape,
    rating: EbayFeedbackRatingSchema.optional(),
  }),
  responses: { 200: pagedOf(EbayFeedbackSchema) },
  ...serviceTab,
});

export const EbayFeedbackCountsSchema = z
  .object({
    channel_account_id: z.uuid(),
    company_id: z.uuid(),
    /** eBay's own counts, always these three periods; empty until the first read. */
    periods: z
      .array(
        z.object({
          period: z.enum(['30d', '6m', '12m']),
          positive: Count,
          neutral: Count,
          negative: Count,
        }),
      )
      .max(3),
    updated_at: At.nullable(),
  })
  .meta({ id: 'EbayFeedbackCounts' });

/** CS-3: the rating counts eBay gives for 30 days, 6 months and 12 months, per account. */
export const getEbayFeedbackCounts = defineRoute({
  id: 'getEbayFeedbackCounts',
  method: 'GET',
  path: '/customer-service/ebay/feedback/counts',
  summary: 'eBay feedback counts, one row per eBay account',
  query: byCompany,
  responses: { 200: z.object({ accounts: z.array(EbayFeedbackCountsSchema) }) },
  ...serviceTab,
});

/** eBay's limit for a reply to feedback (Trading schema, RespondToFeedback). */
export const EBAY_FEEDBACK_REPLY_MAX = 500;

/**
 * CS-3: reply to feedback. The reply is public on eBay and can never be changed, so ask first.
 * 409 when it already has one that is sent or on its way, so also when an accepted reply is sent
 * again: read the list again. 422 `validation_failed` when it holds an email address, a phone
 * number or another number as long as one: `detail` says so.
 */
export const replyEbayFeedback = defineRoute({
  id: 'replyEbayFeedback',
  method: 'POST',
  path: '/customer-service/ebay/feedback/:feedbackId/reply',
  summary: 'Reply in public to an eBay feedback',
  params: z.object({ feedbackId: z.uuid() }),
  body: z.object({ text: PlainText(EBAY_FEEDBACK_REPLY_MAX) }).strict(),
  responses: { 202: EbayFeedbackSchema },
  ...serviceTab,
});

/**
 * DEL-4: a buyer asks for their words to go and points at the feedback. The comment and our reply are
 * deleted for good, and no later read brings them back; the rating stays. Admins only; audited
 * without the words. It does not change eBay's own page. Safe to send again: it answers the feedback
 * as it is.
 */
export const clearEbayFeedbackText = defineRoute({
  id: 'clearEbayFeedbackText',
  method: 'POST',
  path: '/customer-service/ebay/feedback/:feedbackId/clear-text',
  summary: 'Delete the text of one eBay feedback for good',
  params: z.object({ feedbackId: z.uuid() }),
  responses: { 200: EbayFeedbackSchema },
  ...serviceTab,
  adminOnly: true,
});

// ---- Health (HLT-2 to HLT-5) -------------------------------------------------------------------

/** eBay's own seller levels. OmniBridge works out no score or band of its own (HLT-2). */
export const EbaySellerLevelSchema = z
  .enum(['top_rated', 'above_standard', 'below_standard'])
  .meta({ id: 'EbaySellerLevel' });

/** HLT-2. Valid Tracking Rate is not here: eBay counts it in the US only. */
export const EBAY_METRICS = [
  'transaction_defect_rate',
  'cases_without_resolution',
  'late_delivery_rate',
] as const;
export const EbayMetricKeySchema = z.enum(EBAY_METRICS).meta({ id: 'EbayMetricKey' });

export const EbayMetricSchema = z
  .object({
    key: EbayMetricKeySchema,
    /** Percent, as eBay gives it; null when it gives none. The other fields likewise. */
    value: z.number().min(0).max(100).nullable(),
    /** The sales behind the rate: `count` out of `of`. */
    count: Count.nullable(),
    of: Count.nullable(),
    /** The seller level this metric alone meets. */
    level: EbaySellerLevelSchema.nullable(),
    /** The days eBay counted. */
    period: z.object({ from: Day, to: Day }).nullable(),
  })
  .meta({ id: 'EbayMetric' });

export const EbayStandardsSchema = z
  .object({
    level: EbaySellerLevelSchema,
    evaluated_at: At.nullable(),
    /** In the order of EBAY_METRICS. */
    metrics: z.array(EbayMetricSchema),
  })
  .meta({ id: 'EbayStandards' });

export const EbayHealthCardSchema = z
  .object({
    channel_account_id: z.uuid(),
    company_id: z.uuid(),
    /** eBay's last monthly evaluation. Null until the first read, or when eBay has none yet. */
    current: EbayStandardsSchema.nullable(),
    /** What eBay would decide today. */
    projected: EbayStandardsSchema.nullable(),
    /** eBay evaluates around the 20th: say "around" this day. */
    next_evaluation: Day.nullable(),
    /** HLT-5: when the figures were read. */
    updated_at: At.nullable(),
    /** HLT-4: the last answer could not be read, so the figures are older. */
    read_failed_at: At.nullable(),
  })
  .meta({ id: 'EbayHealthCard' });

/** HLT-2: one card per eBay account the user may see. */
export const getEbayHealth = defineRoute({
  id: 'getEbayHealth',
  method: 'GET',
  path: '/account-health/ebay',
  summary: 'eBay seller standards, one card per eBay account',
  query: byCompany,
  responses: { 200: z.object({ accounts: z.array(EbayHealthCardSchema) }) },
  ...healthTab,
});

export const ebayServiceRoutes = [
  listEbayConversations,
  viewEbayConversation,
  replyEbayConversation,
  updateEbayConversation,
  getReplyTemplates,
  updateReplyTemplates,
  listEbayFeedback,
  getEbayFeedbackCounts,
  replyEbayFeedback,
  clearEbayFeedbackText,
  getEbayHealth,
] as const;
