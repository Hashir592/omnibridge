import type { MockApp, ScenarioStore } from './scenarios.ts';

/*
 * eBay's Message API (commerce/message/v1), from its official OpenAPI file: getConversations
 * (conversation_type required, start_time by message time, conversation_status, limit up to 50 with
 * an offset that is a multiple of it), getConversation, sendMessage (201) and updateConversation
 * (204; read or conversationStatus). Buyers' names and texts carry the PIIMARK- marker.
 */

/** The seller's own eBay username, for every mock account. */
export const MOCK_SELLER = 'mock-seller';

interface MockMessage {
  messageId: string;
  senderUsername: string;
  recipientUsername: string;
  subject: string;
  messageBody: string;
  createdDate: string;
  readStatus: boolean;
  messageMedia: { mediaName: string; mediaType: string; mediaUrl: string }[];
}

interface MockConversation {
  id: string;
  buyer: string;
  item: string | undefined;
  archived: boolean;
  unread: number;
  /** Oldest first. */
  messages: MockMessage[];
}

type CallAccount = (
  authorization: string | undefined,
  reply: { code: (n: number) => { send: (b: unknown) => unknown } },
) => string | undefined;

const HOUR_MS = 3_600_000;

export function ebayMessageRoutes(
  app: MockApp,
  scenarios: ScenarioStore,
  callAccount: CallAccount,
): void {
  const inboxes = new Map<string, MockConversation[]>();
  let made = 0;

  const add = (
    c: MockConversation,
    from: 'buyer' | 'seller',
    text: string,
    at: Date,
    media = 0,
  ): MockMessage => {
    const message: MockMessage = {
      messageId: `MOCK-MSG-${String((made += 1)).padStart(6, '0')}`,
      senderUsername: from === 'buyer' ? c.buyer : MOCK_SELLER,
      recipientUsername: from === 'buyer' ? MOCK_SELLER : c.buyer,
      subject: `${c.buyer} sent a message`,
      messageBody: text,
      createdDate: at.toISOString(),
      readStatus: from === 'seller',
      messageMedia: Array.from({ length: media }, (_, i) => ({
        mediaName: `picture-${String(i + 1)}.jpg`,
        mediaType: 'IMAGE',
        mediaUrl: 'https://example.test/picture.jpg',
      })),
    };
    c.messages.push(message);
    return message;
  };

  /** The account's conversations; made at first sight, with dates a little before now. */
  const inboxOf = (account: string): MockConversation[] => {
    const known = inboxes.get(account);
    if (known !== undefined) return known;
    const ago = (hours: number) => new Date(Date.now() - hours * HOUR_MS);
    const make = (
      n: number,
      buyer: string,
      item: string | undefined,
      state: { unread?: number; archived?: boolean } = {},
    ): MockConversation => ({
      id: `MOCK-CV-${String(n)}`,
      buyer: `PIIMARK-${buyer}`,
      item,
      unread: state.unread ?? 0,
      archived: state.archived ?? false,
      messages: [],
    });
    const parcel = make(1, 'buyer-1001', 'MOCK-L-1', { unread: 1 });
    add(parcel, 'buyer', 'PIIMARK-Hello, when will my parcel arrive?', ago(50));
    add(parcel, 'seller', 'It left today, so by Thursday.', ago(48));
    add(parcel, 'buyer', 'PIIMARK-It is not here yet. Can you check?', ago(3));
    const colour = make(2, 'buyer-2002', '110000000201');
    add(colour, 'buyer', 'PIIMARK-Is this the same blue as in my picture?', ago(30), 1);
    add(colour, 'seller', 'Yes, it is the same one.', ago(26));
    const thanks = make(3, 'buyer-3003', undefined, { archived: true });
    add(thanks, 'buyer', 'PIIMARK-Thank you, all good now.', ago(200));
    const old = make(4, 'buyer-4004', 'MOCK-L-2');
    add(old, 'buyer', 'PIIMARK-An old question.', ago(45 * 24));
    const all = [parcel, colour, thanks, old];
    inboxes.set(account, all);
    return all;
  };

  const latest = (c: MockConversation) => c.messages.at(-1)?.createdDate ?? '';
  const refused = (errorId: number, message: string) => ({
    errors: [{ errorId, domain: 'API_MESSAGE', category: 'REQUEST', message }],
  });
  /** The page asked for, or undefined when eBay would refuse its limit or offset. */
  const pageOf = (query: { limit?: string; offset?: string }) => {
    const limit = Number(query.limit ?? '25');
    const offset = Number(query.offset ?? '0');
    if (!Number.isInteger(limit) || limit < 1 || limit > 50) return undefined;
    return Number.isInteger(offset) && offset >= 0 && offset % limit === 0
      ? { limit, offset }
      : undefined;
  };

  interface ListQuery {
    conversation_type?: string;
    conversation_status?: string;
    start_time?: string;
    limit?: string;
    offset?: string;
  }
  app.get<{ Querystring: ListQuery }>(
    '/ebay/commerce/message/v1/conversation',
    (request, reply) => {
      const account = callAccount(request.headers.authorization, reply);
      if (account === undefined) return reply;
      const q = request.query;
      if (q.conversation_type !== 'FROM_MEMBERS') {
        return reply.code(400).send(refused(355017, 'conversation_type is required'));
      }
      const page = pageOf(q);
      if (page === undefined) return reply.code(400).send(refused(355008, 'Invalid offset'));
      const since = q.start_time ?? '';
      const all = inboxOf(account)
        .filter((c) => latest(c) >= since)
        .filter((c) => q.conversation_status !== 'ACTIVE' || !c.archived)
        .sort((a, b) => latest(b).localeCompare(latest(a)));
      const { limit, offset } = page;
      return {
        href: 'mock',
        limit,
        offset,
        total: all.length,
        ...(offset + limit < all.length ? { next: `mock?offset=${String(offset + limit)}` } : {}),
        conversations: all.slice(offset, offset + limit).map((c) => ({
          conversationId: c.id,
          conversationStatus: c.archived ? 'ARCHIVE' : 'ACTIVE',
          conversationTitle: `Conversation with ${c.buyer}`,
          conversationType: 'FROM_MEMBERS',
          createdDate: c.messages[0]?.createdDate,
          latestMessage: c.messages.at(-1),
          ...(c.item === undefined ? {} : { referenceId: c.item, referenceType: 'LISTING' }),
          unreadCount: c.unread,
        })),
      };
    },
  );

  app.get<{
    Params: { id: string };
    Querystring: { conversation_type?: string; limit?: string; offset?: string };
  }>('/ebay/commerce/message/v1/conversation/:id', (request, reply) => {
    const account = callAccount(request.headers.authorization, reply);
    if (account === undefined) return reply;
    const page = pageOf(request.query);
    if (request.query.conversation_type !== 'FROM_MEMBERS' || page === undefined) {
      return reply.code(400).send(refused(355017, 'Invalid request'));
    }
    const c = inboxOf(account).find((x) => x.id === request.params.id);
    if (c === undefined) return reply.code(404).send(refused(355007, 'Invalid conversation_id'));
    const { limit, offset } = page;
    return {
      conversationStatus: c.archived ? 'ARCHIVE' : 'ACTIVE',
      conversationTitle: `Conversation with ${c.buyer}`,
      conversationType: 'FROM_MEMBERS',
      limit,
      offset,
      total: c.messages.length,
      messages: [...c.messages].reverse().slice(offset, offset + limit),
    };
  });

  app.post<{ Body: { conversationId?: string; messageText?: string } }>(
    '/ebay/commerce/message/v1/send_message',
    (request, reply) => {
      const account = callAccount(request.headers.authorization, reply);
      if (account === undefined) return reply;
      const c = inboxOf(account).find((x) => x.id === request.body.conversationId);
      const text = request.body.messageText ?? '';
      if (c === undefined) return reply.code(400).send(refused(355007, 'Invalid conversation_id'));
      if (text === '' || text.length > 2000 || scenarios.take('ebay', account, 'message_refused')) {
        return reply.code(400).send(refused(355013, 'The message was refused'));
      }
      const message = add(c, 'seller', text, new Date());
      // eBay sent it to the buyer, but the answer never arrives.
      if (scenarios.take('ebay', account, 'lost_answer')) return reply.code(502).send({});
      return reply.code(201).send(message);
    },
  );

  app.post<{
    Body: {
      conversationId?: string;
      conversationType?: string;
      conversationStatus?: string;
      read?: boolean;
    };
  }>('/ebay/commerce/message/v1/update_conversation', (request, reply) => {
    const account = callAccount(request.headers.authorization, reply);
    if (account === undefined) return reply;
    const b = request.body;
    const c = inboxOf(account).find((x) => x.id === b.conversationId);
    // eBay's spec: one call changes the read status or the conversation status, never both.
    const one = (b.read === undefined) !== (b.conversationStatus === undefined);
    if (c === undefined || b.conversationType !== 'FROM_MEMBERS' || !one) {
      return reply.code(400).send(refused(355007, 'Invalid request'));
    }
    if (b.read !== undefined) c.unread = b.read ? 0 : Math.max(1, c.unread);
    else if (b.conversationStatus === 'ARCHIVE') c.archived = true;
    else if (b.conversationStatus === 'ACTIVE') c.archived = false;
    else return reply.code(400).send(refused(355001, 'Invalid conversationStatus'));
    return reply.code(204).send();
  });

  // ---- For tests and the demo: a buyer writes, and what eBay holds --------------------------
  app.post<{
    Body: {
      account?: string;
      conversation?: string;
      from?: 'buyer' | 'seller';
      text?: string;
      buyer?: string;
      item?: string;
      at?: string;
      /** Another message ID than the mock's own: a blank one cannot be read. */
      messageId?: string;
      /** Other names in it than the usual two: a seller's old one, or none (empty). */
      sender?: string;
      recipient?: string;
    };
  }>('/_mock/ebay/messages', (request, reply) => {
    const { account, conversation, from, text, buyer, item, at, messageId, sender, recipient } =
      request.body;
    if (account === undefined || conversation === undefined || text === undefined) {
      return reply.code(400).send({ error: 'account, conversation and text' });
    }
    const inbox = inboxOf(account);
    let c = inbox.find((x) => x.id === conversation);
    if (c === undefined) {
      c = {
        id: conversation,
        buyer: buyer ?? 'PIIMARK-buyer-new',
        item,
        archived: false,
        unread: 0,
        messages: [],
      };
      inbox.push(c);
    }
    const message = add(c, from ?? 'buyer', text, at === undefined ? new Date() : new Date(at));
    if (messageId !== undefined) message.messageId = messageId;
    if (sender !== undefined) message.senderUsername = sender;
    if (recipient !== undefined) message.recipientUsername = recipient;
    if (from !== 'seller') {
      c.unread += 1;
      c.archived = false;
    }
    return reply.code(201).send(message);
  });
  app.get<{ Querystring: { account?: string } }>('/_mock/ebay/messages', (request) => ({
    conversations: inboxOf(request.query.account ?? ''),
  }));
}
