/**
 * eBay's Message API (CS-1, commerce/message/v1): conversations with buyers, their messages, a
 * reply, and read or archived. Message text and usernames are buyer PII (DP-5): they leave here
 * only for pii-vault, and never through an error.
 */
import {
  cleanId,
  defineParser,
  freeText,
  ProviderParserError,
  type AccessToken,
  type ProviderHttp,
} from '@omnibridge/provider-kit';
import { z } from 'zod';
import { bearer, ebayJson } from './call.ts';

/** eBay's limit for one page of conversations or messages. */
export const EBAY_MESSAGE_PAGE = 50;

/** One message: `sender` and `recipient` are eBay usernames, for the vault only. */
export interface EbayMessage {
  readonly messageId: string;
  readonly sender: string;
  readonly recipient: string;
  readonly text: string;
  readonly attachments: number;
  readonly writtenAt: Date;
}

/** One conversation as the list gives it. eBay's title is dropped: it can name the buyer. */
export interface EbayConversation {
  readonly conversationId: string;
  readonly itemId: string | null;
  readonly archived: boolean;
  readonly unread: number;
  readonly latest: EbayMessage;
}

const At = z.iso.datetime({ offset: true }).transform((v) => new Date(v));
/** A username, or the anonymous one eBay gives a member who left; blank when it names none. */
const Username = z.string().max(200).nullish();

const MessageShape = z
  .object({
    messageId: cleanId(160),
    senderUsername: Username,
    recipientUsername: Username,
    messageBody: freeText(4000).nullish(),
    messageMedia: z.array(z.unknown()).nullish(),
    createdDate: At,
  })
  .transform((m): EbayMessage => ({
    messageId: m.messageId,
    sender: m.senderUsername ?? '',
    recipient: m.recipientUsername ?? '',
    text: m.messageBody ?? '',
    attachments: m.messageMedia?.length ?? 0,
    writtenAt: m.createdDate,
  }));

const ConversationPageV1 = defineParser(
  'ebay',
  'conversations',
  1,
  z.object({
    conversations: z.array(z.unknown()).nullish(),
    limit: z.number().int().min(1),
    next: z.string().nullish(),
  }),
);
const ConversationV1 = defineParser(
  'ebay',
  'conversation',
  1,
  z.object({
    conversationId: cleanId(160),
    conversationStatus: z.string().max(40).nullish(),
    referenceId: z.string().max(40).nullish(),
    referenceType: z.string().max(40).nullish(),
    unreadCount: z.number().int().min(0).nullish(),
    latestMessage: MessageShape,
  }),
);
const MessageV1 = defineParser('ebay', 'message', 1, MessageShape);
const MessagesV1 = defineParser(
  'ebay',
  'messages',
  1,
  z.object({
    messages: z.array(z.unknown()).nullish(),
    total: z.number().int().min(0),
  }),
);
const SentV1 = defineParser(
  'ebay',
  'message_sent',
  1,
  z.object({ messageId: cleanId(160), createdDate: At.nullish() }),
);

export interface EbayMessagesApi {
  /**
   * One page of the conversations with buyers that have a message since `since`. One that cannot
   * be read is counted in `unreadable`, and the rest of the page is kept.
   */
  conversations(
    access: AccessToken,
    since: Date,
    offset: number,
  ): Promise<{ items: EbayConversation[]; unreadable: number; next: number | undefined }>;
  /**
   * One page of a conversation's messages. eBay's spec does not say in which order. One that cannot
   * be read is counted in `unreadable`, and the rest of the page is kept.
   */
  messages(
    access: AccessToken,
    conversationId: string,
    offset: number,
  ): Promise<{ items: EbayMessage[]; unreadable: number; total: number }>;
  /** CS-1: a plain-text reply. eBay has no key against sending it twice. */
  sendMessage(
    access: AccessToken,
    conversationId: string,
    text: string,
  ): Promise<{ messageId: string; sentAt: Date | null }>;
  /** Read or unread, or archived or active: eBay takes one of the two per call. */
  updateConversation(
    access: AccessToken,
    conversationId: string,
    set: { read: boolean } | { archived: boolean },
  ): Promise<void>;
}

/** Each entry of a page on its own: one that cannot be read is counted, never the page's end. */
function readable<T>(
  page: readonly unknown[] | null | undefined,
  read: (raw: unknown) => T,
): { items: T[]; unreadable: number } {
  const items: T[] = [];
  let unreadable = 0;
  for (const raw of page ?? []) {
    try {
      items.push(read(raw));
    } catch (err) {
      if (!(err instanceof ProviderParserError)) throw err;
      unreadable += 1;
    }
  }
  return { items, unreadable };
}

export function ebayMessages(http: ProviderHttp, base: URL, pageSize?: number): EbayMessagesApi {
  const per = Math.min(pageSize ?? EBAY_MESSAGE_PAGE, EBAY_MESSAGE_PAGE);
  const url = (path: string, offset?: number) => {
    const u = new URL(`commerce/message/v1/${path}`, base);
    if (offset !== undefined) {
      u.searchParams.set('conversation_type', 'FROM_MEMBERS');
      u.searchParams.set('limit', String(per));
      u.searchParams.set('offset', String(offset));
    }
    return u;
  };
  const post = async (access: AccessToken, path: string, body: Record<string, unknown>) =>
    ebayJson(
      await http.request('ebay', {
        url: url(path),
        method: 'POST',
        headers: { ...bearer(access), 'content-type': 'application/json' },
        body: JSON.stringify(body),
      }),
    );

  return {
    async conversations(access, since, offset) {
      const list = url('conversation', offset);
      list.searchParams.set('start_time', since.toISOString());
      const res = await http.request('ebay', { url: list, headers: bearer(access) });
      const page = ConversationPageV1.parse(await ebayJson(res));
      const { items, unreadable } = readable(page.conversations, (raw): EbayConversation => {
        const c = ConversationV1.parse(raw);
        return {
          conversationId: c.conversationId,
          itemId: c.referenceType === 'LISTING' && c.referenceId ? c.referenceId : null,
          archived: c.conversationStatus === 'ARCHIVE',
          unread: c.unreadCount ?? 0,
          latest: c.latestMessage,
        };
      });
      return { items, unreadable, next: page.next ? offset + page.limit : undefined };
    },

    async messages(access, conversationId, offset) {
      const res = await http.request('ebay', {
        url: url(`conversation/${encodeURIComponent(conversationId)}`, offset),
        headers: bearer(access),
      });
      const body = MessagesV1.parse(await ebayJson(res));
      return { ...readable(body.messages, (raw) => MessageV1.parse(raw)), total: body.total };
    },

    async sendMessage(access, conversationId, text) {
      const sent = SentV1.parse(
        await post(access, 'send_message', { conversationId, messageText: text }),
      );
      return { messageId: sent.messageId, sentAt: sent.createdDate ?? null };
    },

    async updateConversation(access, conversationId, set) {
      await post(access, 'update_conversation', {
        conversationId,
        conversationType: 'FROM_MEMBERS',
        ...('read' in set
          ? { read: set.read }
          : { conversationStatus: set.archived ? 'ARCHIVE' : 'ACTIVE' }),
      });
    },
  };
}
