import { z } from 'zod';
import { FileDownloadSchema } from '../download.ts';
import { pagedOf, pageQuery } from '../pages.ts';
import { defineRoute } from '../route.ts';
import { AttachmentStateSchema } from './finance.ts';
import { CappedCountSchema } from './orders.ts';

/*
 * M18 Amazon buyer messages (T-1803, CS-6; client-changes-20261112 C6): one inbox per Amazon
 * account, over Amazon's buyer-seller email relay. It has the shapes of the eBay inbox where they
 * fit, and routes of its own: the two channels are never in one list. OmniBridge answers a buyer
 * who wrote; it never starts a conversation, so no route does.
 *
 * What a buyer wrote is PII: the subject, the text, file names and the relay address come from
 * pii-vault, on the thread and file routes alone, and every such read is logged. A list has a masked
 * address and no words.
 */

const At = z.iso.datetime();
const Count = z.number().int().min(0);

const serviceTab = {
  auth: 'session',
  tab: 'customer-service',
  adminOnly: false,
  companyScoped: true,
} as const;

const connectionsTab = {
  auth: 'session',
  tab: 'connections',
  adminOnly: true,
  companyScoped: true,
} as const;

// ---- The inbox ---------------------------------------------------------------------------------

export const AmazonConversationSchema = z
  .object({
    id: z.uuid(),
    channel_account_id: z.uuid(),
    company_id: z.uuid(),
    /**
     * Amazon's anonymous address of the buyer, masked: "k***4". Amazon never gives the name. Null
     * once the content is deleted, or when the vault cannot answer.
     */
    buyer_masked: z.string().nullable(),
    /** Null when the buyer wrote about no order. */
    order: z.object({ id: z.uuid(), order_ref: z.string() }).nullable(),
    last_message_at: At,
    last_message_from: z.enum(['buyer', 'seller']),
    /** Unread messages. */
    unread: Count,
    /** Nothing more to do. A new message from the buyer opens it again. */
    done: z.boolean(),
    /**
     * Amazon expects an answer within 24 hours: that time after the first buyer message not yet
     * answered. It can be in the past. Null when the seller wrote last, or it is done.
     */
    reply_due_at: At.nullable(),
    /** `deleted` 30 days after the last activity. The row stays, its words do not. */
    content: z.enum(['present', 'deleted']),
  })
  .meta({ id: 'AmazonConversation' });

/** `failed`: it was refused, or never confirmed. It is not sent again by itself. */
export const AmazonSendStateSchema = z
  .enum(['sending', 'sent', 'failed'])
  .meta({ id: 'AmazonSendState' });

/** A file is readable only once the virus scan marks it clean, and one that is not is deleted. */
export const AmazonMessageAttachmentSchema = z
  .object({
    id: z.uuid(),
    filename: z.string(),
    content_type: z.string(),
    size_bytes: Count,
    state: AttachmentStateSchema,
  })
  .meta({ id: 'AmazonMessageAttachment' });

export const AmazonMessageSchema = z
  .object({
    id: z.uuid(),
    from: z.enum(['buyer', 'seller']),
    /** Who wrote it in OmniBridge; null for the buyer's. */
    sent_by: z.string().nullable(),
    at: At,
    /** Plain text. Show it as text, never as HTML. */
    text: z.string(),
    attachments: z.array(AmazonMessageAttachmentSchema),
    /** Files that were left out: over 10 MB, or more than a message may have. */
    attachments_left_out: Count,
    state: AmazonSendStateSchema,
  })
  .meta({ id: 'AmazonMessage' });

/** Most messages one thread answers: the newest ones. */
export const AMAZON_THREAD_MAX = 200;

export const AmazonThreadSchema = z
  .object({
    conversation: AmazonConversationSchema,
    /** The subject Amazon gave the email; null once the content is deleted. */
    subject: z.string().nullable(),
    /** Oldest first. Empty once the content is deleted. */
    messages: z.array(AmazonMessageSchema).max(AMAZON_THREAD_MAX),
    /**
     * True when a message of this conversation was deleted at 90 days while the conversation goes on
     * (ADR-110). False in every other thread, also once `content` is `deleted`.
     */
    older_deleted: z.boolean(),
    /** When the words go if nothing more is written; null once they have gone. */
    delete_after: At.nullable(),
  })
  .meta({ id: 'AmazonThread' });

const ConversationParams = z.object({ conversationId: z.uuid() });

/**
 * CS-6: the conversations with Amazon buyers, newest first. `open` is every one that is not done.
 * The counts stop at 10,000 (ADR-040), and follow the company and account filters, not the view.
 */
export const listAmazonConversations = defineRoute({
  id: 'listAmazonConversations',
  method: 'GET',
  path: '/customer-service/amazon/conversations',
  summary: 'Amazon conversations, newest first (no message text)',
  query: pageQuery.extend({
    company_id: z.uuid().optional(),
    channel_account_id: z.uuid().optional(),
    view: z.enum(['open', 'unread', 'done']).default('open'),
  }),
  responses: {
    200: pagedOf(AmazonConversationSchema).extend({
      view_counts: z.object({
        open: CappedCountSchema,
        unread: CappedCountSchema,
        done: CappedCountSchema,
      }),
      /** When the mailbox was last read. Null before the first read. */
      updated_at: At.nullable(),
    }),
  },
  ...serviceTab,
});

/**
 * CS-6: one conversation with its words, read from pii-vault and logged (user, conversation, time).
 * A POST because every call is a logged access. It does not mark the conversation read.
 */
export const viewAmazonConversation = defineRoute({
  id: 'viewAmazonConversation',
  method: 'POST',
  path: '/customer-service/amazon/conversations/:conversationId/view',
  summary: 'Show one Amazon conversation with its messages (logged)',
  params: ConversationParams,
  responses: { 200: AmazonThreadSchema },
  ...serviceTab,
});

/** C6: the longest reply. */
export const AMAZON_REPLY_MAX = 4000;

/**
 * CS-6: a plain-text reply, to the buyer's Amazon address only. It is kept at once as `sending`.
 * `client_ref` makes a resend harmless: the same reply comes back. 422 `link_not_allowed` when it
 * holds a link that is not to the seller's own website; 409 when the content is already deleted, or
 * the account is no longer connected.
 */
export const replyAmazonConversation = defineRoute({
  id: 'replyAmazonConversation',
  method: 'POST',
  path: '/customer-service/amazon/conversations/:conversationId/replies',
  summary: 'Reply to an Amazon buyer',
  params: ConversationParams,
  body: z
    .object({ client_ref: z.uuid(), text: z.string().trim().min(1).max(AMAZON_REPLY_MAX) })
    .strict(),
  responses: { 202: AmazonMessageSchema },
  ...serviceTab,
});

/** CS-6: read or unread, done or open again. Here only: Amazon is not told. */
export const updateAmazonConversation = defineRoute({
  id: 'updateAmazonConversation',
  method: 'PATCH',
  path: '/customer-service/amazon/conversations/:conversationId',
  summary: 'Mark an Amazon conversation read, unread, done or open',
  params: ConversationParams,
  body: z
    .object({ read: z.boolean().optional(), done: z.boolean().optional() })
    .strict()
    .refine((b) => b.read !== undefined || b.done !== undefined, {
      message: 'read or done is required',
    }),
  responses: { 200: AmazonConversationSchema },
  ...serviceTab,
});

/**
 * CS-6: a file a buyer sent, from the vault. A POST because every call is a logged access. 409
 * `file_not_ready` until its scan is clean.
 */
export const downloadAmazonAttachment = defineRoute({
  id: 'downloadAmazonAttachment',
  method: 'POST',
  path: '/customer-service/amazon/conversations/:conversationId/attachments/:attachmentId/download',
  summary: 'Download a file from an Amazon buyer (logged)',
  params: ConversationParams.extend({ attachmentId: z.uuid() }),
  responses: { 200: FileDownloadSchema },
  ...serviceTab,
});

// ---- Setting it up (Connections) ---------------------------------------------------------------

/** How far a test email from OmniBridge to the account's address has got. */
export const AmazonMessagingTestSchema = z
  .object({ state: z.enum(['sending', 'arrived', 'failed']), sent_at: At })
  .meta({ id: 'AmazonMessagingTest' });

/**
 * CS-6: the two steps the seller takes in Seller Central, and whether they work. Add `inbound_address`
 * under Buyer Messages, and `approved_sender` on the Messaging Permissions page.
 */
export const AmazonMessagingSchema = z
  .object({
    /**
     * `off`: no address yet. `waiting`: there is one, and Amazon has sent nothing to it. `working`:
     * a buyer message has come in.
     */
    state: z.enum(['off', 'waiting', 'working']),
    inbound_address: z.string().nullable(),
    approved_sender: z.string(),
    /** The last message from Amazon that passed every check. */
    last_received_at: At.nullable(),
    test: AmazonMessagingTestSchema.nullable(),
  })
  .meta({ id: 'AmazonMessaging' });

const AccountParams = z.object({ accountId: z.uuid() });

export const getAmazonMessaging = defineRoute({
  id: 'getAmazonMessaging',
  method: 'GET',
  path: '/connections/:accountId/amazon-messages',
  summary: 'The set-up of an account’s Amazon buyer messages',
  params: AccountParams,
  responses: { 200: AmazonMessagingSchema },
  ...connectionsTab,
});

/** Makes the account's own address. Again: the same address comes back. Audited. */
export const startAmazonMessaging = defineRoute({
  id: 'startAmazonMessaging',
  method: 'POST',
  path: '/connections/:accountId/amazon-messages',
  summary: 'Get the address for an account’s Amazon buyer messages',
  params: AccountParams,
  responses: { 200: AmazonMessagingSchema },
  ...connectionsTab,
});

/**
 * Sends a test email to the account's address and looks for it in the mailbox. It proves that the
 * address works, not that Seller Central has it: only a buyer message does that. 409 while `off`.
 */
export const testAmazonMessaging = defineRoute({
  id: 'testAmazonMessaging',
  method: 'POST',
  path: '/connections/:accountId/amazon-messages/test',
  summary: 'Send a test email to an account’s Amazon messages address',
  params: AccountParams,
  responses: { 202: AmazonMessagingSchema },
  ...connectionsTab,
});

export const amazonMessageRoutes = [
  listAmazonConversations,
  viewAmazonConversation,
  replyAmazonConversation,
  updateAmazonConversation,
  downloadAmazonAttachment,
  getAmazonMessaging,
  startAmazonMessaging,
  testAmazonMessaging,
] as const;
