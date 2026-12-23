/**
 * MSW mock of the T-1803 routes (Amazon buyer messages and their set-up) for the T-0329 screens. It
 * follows packages/contract/src/routes/amazon-messages.ts: the tab must be ticked, only permitted
 * companies' accounts are answered, a buyer's words come from the view and download routes alone,
 * and each of those reads is logged. Synthetic data only; everything a buyer wrote, and every file
 * name, starts with PIIMARK-.
 *
 * The demo admin has one account that works, one that waits (its test failed) and one that is not
 * set up. In the second workspace (Robin Admin) nothing is set up yet.
 */
import { HttpResponse, http } from 'msw/http';
import { getPersona } from '../app/persona.ts';
import type {
  AmazonConversation,
  AmazonConversationPage,
  AmazonInboxView,
  AmazonMessage,
  AmazonMessageAttachment,
  AmazonMessaging,
  AmazonThread,
} from '../auth/api.ts';
import { connectionSeed } from './connections.ts';
import { orders } from './data.ts';
import { uid } from './ids.ts';
import { DAY, HOUR, ago, rng } from './random.ts';
import { currentSession } from './session.ts';

const MINUTE = 60_000;
const problem = (status: number, code: string) => HttpResponse.json({ code }, { status });

/** The Amazon accounts this user may see, in one company or Combined; null without the tab. */
function accountsFor(companyId: string | null) {
  const s = currentSession();
  if (!s.tabs.includes('customer-service')) return null;
  return s.channelAccounts.filter(
    (a) => a.channel === 'amazon' && (!companyId || a.companyId === companyId),
  );
}

/* ---------- the set-up ---------- */

const SENDER = 'amazon-msg@omnibridge.example';
const WORKS = 'ca_1';
const WAITS = 'ca_3';
/** A new test arrives this long after it was sent. */
const ARRIVES_AFTER = 8_000;

const setups = new Map<string, AmazonMessaging>();
const isNew = () => getPersona() === 'starter';

function setupOf(accountId: string): AmazonMessaging {
  const key = `${getPersona() === 'starter' ? 'new' : 'demo'}:${accountId}`;
  let m = setups.get(key);
  if (!m) {
    const works = !isNew() && accountId === WORKS;
    const waits = !isNew() && accountId === WAITS;
    m = {
      state: works ? 'working' : waits ? 'waiting' : 'off',
      inbound_address: works
        ? 'amazon-msg+demo0123456789@omnibridge.example'
        : waits
          ? 'amazon-msg+demo9876543210@omnibridge.example'
          : null,
      approved_sender: SENDER,
      last_received_at: works ? ago(12 * MINUTE) : null,
      test: works
        ? { state: 'arrived', sent_at: ago(9 * DAY) }
        : waits
          ? { state: 'failed', sent_at: ago(50 * MINUTE) }
          : null,
    };
    setups.set(key, m);
  }
  if (m.test?.state === 'sending' && Date.now() - Date.parse(m.test.sent_at) >= ARRIVES_AFTER)
    m.test = { ...m.test, state: 'arrived' };
  return m;
}

/** Admins only, and only an Amazon account of their companies. */
function setupFor(id: unknown): AmazonMessaging | null {
  return connectionSeed(String(id))?.provider === 'amazon' ? setupOf(String(id)) : null;
}

/* ---------- the conversations ---------- */

const TOPICS: Array<[subject: string, text: string]> = [
  ['Delivery date', 'Hi, could you tell me when this will be delivered? I need it by Friday.'],
  ['Item arrived damaged', 'The glass jar arrived cracked. Can you send a replacement, please?'],
  ['Return request', 'Can I return this? It is the wrong size for my shelf.'],
  ['Question about the size', 'Is the large board 45 cm or 50 cm long?'],
  ['Order not received', 'Tracking says delivered but nothing has arrived.'],
  ['Invoice request', 'Could you send a VAT invoice for this order, please?'],
];
const FOLLOW_UP = [
  'Thank you. I will let you know when it is here.',
  'Is there any news on this?',
  'That works for me, thanks.',
];
const SELLER = [
  'Thank you for your message. It was sent with a tracked service and should arrive tomorrow.',
  'Sorry about that. We have sent a replacement today, and there is no need to return the first one.',
  'Please open a return from your orders page and we will send you a label.',
];

interface Stored {
  c: AmazonConversation;
  subject: string;
  messages: AmazonMessage[];
  olderDeleted: boolean;
  /** A reply already taken, by its client_ref. */
  replies: Map<string, AmazonMessage>;
}

/** The special cases of the brief, by row. The rest are ordinary conversations. */
const AT = {
  sending: 0,
  files: 1,
  noOrder: 3,
  failed: 4,
  answered: 5,
  long: 6,
  olderDeleted: 8,
  hoursLeft: 11,
  late: 16,
  deleted: [50, 56],
};
const COUNT = 64;
const DONE_FROM = 54;

const file = (
  key: string,
  filename: string,
  content_type: string,
  size_bytes: number,
  state: AmazonMessageAttachment['state'],
): AmazonMessageAttachment => ({
  id: uid(`amazon_file_${key}`),
  filename: `PIIMARK-${filename}`,
  content_type,
  size_bytes,
  state,
});

/** How long ago the last message of row `i` was written. */
function lastAgo(i: number): number {
  if (i === AT.sending) return 40_000;
  if (i === AT.hoursLeft) return 20 * HOUR + 40 * MINUTE;
  if (i === AT.late) return 29 * HOUR + 10 * MINUTE;
  if (AT.deleted.includes(i)) return (33 + i / 10) * DAY;
  return i * 1.8 * HOUR + 14 * MINUTE;
}

let inbox: Stored[] | undefined;
function conversations(): Stored[] {
  if (inbox) return inbox;
  const r = rng(329);
  const own = orders.filter((o) => o.channelAccountId === WORKS);
  inbox = Array.from({ length: COUNT }, (_, i): Stored => {
    const gone = AT.deleted.includes(i);
    const done = i >= DONE_FROM;
    const lastAt = Date.parse(ago(lastAgo(i)));
    // Almost everything older than a day was answered: that is what the timer is for.
    const sellerLast =
      i === AT.sending ||
      i === AT.failed ||
      i === AT.answered ||
      (i > 13 && i !== AT.late && i % 9 !== 0);
    const n =
      i === AT.long
        ? 200
        : i === AT.files
          ? 3
          : i === AT.olderDeleted
            ? 5
            : (sellerLast ? 2 : 1) + (r.chance(0.3) ? 2 : 0);
    // Counted back from the last one, so it always has the right writer.
    const fromAt = (k: number): 'buyer' | 'seller' =>
      (n - 1 - k) % 2 === (sellerLast ? 0 : 1) ? 'seller' : 'buyer';
    const gap = i === AT.long ? 3.1 * HOUR : i === AT.olderDeleted ? 21 * DAY : 5.5 * HOUR;
    const [subject, first] = r.pick(TOPICS);
    const messages = Array.from({ length: n }, (_x, k): AmazonMessage => {
      const from = fromAt(k);
      const last = k === n - 1;
      return {
        id: uid(`amazon_msg_${String(i)}_${String(k)}`),
        from,
        sent_by: from === 'buyer' ? null : r.pick(['Jo Support', 'Sam Admin']),
        at: new Date(lastAt - (n - 1 - k) * gap).toISOString(),
        text: from === 'seller' ? r.pick(SELLER) : `PIIMARK-${k < 2 ? first : r.pick(FOLLOW_UP)}`,
        attachments: [],
        attachments_left_out: 0,
        state: last && i === AT.failed ? 'failed' : last && i === AT.sending ? 'sending' : 'sent',
      };
    });
    if (i === AT.files) {
      const [one, , three] = messages;
      if (one) {
        one.attachments = [
          file('clean', 'photo-of-the-jar.jpg', 'image/jpeg', 482_000, 'clean'),
          file('infected', 'invoice.zip', 'application/zip', 91_000, 'infected'),
        ];
      }
      if (three) {
        three.attachments = [
          file('scanning', 'photo-2.jpg', 'image/jpeg', 1_240_000, 'scanning'),
          file('failed', 'order-form.pdf', 'application/pdf', 77_000, 'scan_failed'),
        ];
        three.attachments_left_out = 1;
      }
    }
    const from = messages.at(-1)?.from ?? 'buyer';
    const order = i === AT.noOrder ? undefined : r.pick(own);
    // The first buyer message after the seller's last one starts the 24 hours.
    const since = messages[messages.findLastIndex((m) => m.from === 'seller') + 1];
    return {
      c: {
        id: uid(`amazon_conv_${String(i)}`),
        channel_account_id: WORKS,
        company_id: 'co_1',
        buyer_masked: gone
          ? null
          : `${r.pick(['b', 'k', 'q', 'w', 'x', '7'])}***${r.pick(['4', 'z', '9', 'm', '2'])}`,
        order: order ? { id: order.id, order_ref: order.ref } : null,
        last_message_at: new Date(lastAt).toISOString(),
        last_message_from: from,
        unread: from === 'buyer' && i < 12 && i !== AT.long ? (i === AT.files ? 2 : 1) : 0,
        done,
        reply_due_at:
          since && !done ? new Date(Date.parse(since.at) + 24 * HOUR).toISOString() : null,
        content: gone ? 'deleted' : 'present',
      },
      subject: `PIIMARK-${subject}`,
      messages: gone ? [] : messages,
      olderDeleted: i === AT.olderDeleted,
      replies: new Map(),
    };
  }).sort((x, y) => y.c.last_message_at.localeCompare(x.c.last_message_at));
  return inbox;
}

const inView = (c: AmazonConversation, view: AmazonInboxView) =>
  view === 'done' ? c.done : !c.done && (view === 'open' || c.unread > 0);

/** Every read of buyer data: the text of a conversation, or one file. */
export const amazonViewLog: Array<{ user: string; id: string; at: string }> = [];
const log = (id: string) =>
  amazonViewLog.push({ user: currentSession().user.name, id, at: new Date().toISOString() });

/** A new reply is confirmed after this long. The seeded one stays on its way. */
const SENT_AFTER = 45_000;
function settle(s: Stored) {
  for (const m of s.replies.values())
    if (m.state === 'sending' && Date.now() - Date.parse(m.at) >= SENT_AFTER) m.state = 'sent';
}

function find(id: unknown): Stored | undefined {
  const ids = new Set(accountsFor(null)?.map((a) => a.id));
  return isNew()
    ? undefined
    : conversations().find((s) => s.c.id === id && ids.has(s.c.channel_account_id));
}

/** The seller's own website in this mock: the one place a reply may link to. */
const OWN_SITE = 'northfield.example';
const otherLink = (text: string): boolean =>
  [...text.matchAll(/(?:https?:\/\/|www\.)([^\s/]+)/gi)].some(
    (m) => (m[1] ?? '').toLowerCase().replace(/^www\./, '') !== OWN_SITE,
  );

/* ---------- the routes ---------- */

const PATH = '*/api/customer-service/amazon/conversations';

export const amazonMessagesHandlers = [
  http.get(PATH, ({ request }) => {
    const p = new URL(request.url).searchParams;
    const accounts = accountsFor(p.get('company_id'));
    if (!accounts) return problem(403, 'forbidden');
    const one = p.get('channel_account_id');
    const ids = accounts.map((a) => a.id).filter((id) => !one || id === one);
    const all = isNew()
      ? []
      : conversations()
          .map((s) => s.c)
          .filter((c) => ids.includes(c.channel_account_id));
    const view = (p.get('view') ?? 'open') as AmazonInboxView;
    const count = (v: AmazonInboxView) => ({
      total: all.filter((c) => inView(c, v)).length,
      capped: false,
    });
    const shown = all.filter((c) => inView(c, view));
    const limit = Number(p.get('limit') ?? 50);
    const page = Math.max(1, Number(p.get('page') ?? 1));
    const body: AmazonConversationPage = {
      items: shown.slice((page - 1) * limit, page * limit),
      page,
      limit,
      total: shown.length,
      totalCapped: false,
      view_counts: { open: count('open'), unread: count('unread'), done: count('done') },
      updated_at: ids.some((id) => setupOf(id).state === 'working') ? ago(2 * MINUTE) : null,
    };
    return HttpResponse.json(body);
  }),
  http.post(`${PATH}/:id/view`, ({ params }) => {
    const s = find(params.id);
    if (!s) return problem(404, 'not_found');
    log(s.c.id);
    settle(s);
    const gone = s.c.content === 'deleted';
    const body: AmazonThread = {
      conversation: s.c,
      subject: gone ? null : s.subject,
      messages: s.messages,
      delete_after: gone
        ? null
        : new Date(Date.parse(s.c.last_message_at) + 30 * DAY).toISOString(),
      // PROPOSED FIELD (ADR-110), asked of S3 for T-1803.
      older_deleted: s.olderDeleted,
    };
    return HttpResponse.json(body);
  }),
  http.post(`${PATH}/:id/replies`, async ({ params, request }) => {
    const s = find(params.id);
    if (!s) return problem(404, 'not_found');
    const body = (await request.json()) as { client_ref: string; text: string };
    const before = s.replies.get(body.client_ref);
    if (before) return HttpResponse.json(before, { status: 202 });
    if (s.c.content === 'deleted') return problem(409, 'conflict');
    if (otherLink(body.text)) return problem(422, 'link_not_allowed');
    const m: AmazonMessage = {
      id: uid(`amazon_reply_${body.client_ref}`),
      from: 'seller',
      sent_by: currentSession().user.name,
      at: new Date().toISOString(),
      text: body.text.trim(),
      attachments: [],
      attachments_left_out: 0,
      state: 'sending',
    };
    s.replies.set(body.client_ref, m);
    s.messages = [...s.messages, m];
    s.c = { ...s.c, last_message_at: m.at, last_message_from: 'seller', reply_due_at: null };
    inbox?.sort((x, y) => y.c.last_message_at.localeCompare(x.c.last_message_at));
    return HttpResponse.json(m, { status: 202 });
  }),
  http.patch(`${PATH}/:id`, async ({ params, request }) => {
    const s = find(params.id);
    if (!s) return problem(404, 'not_found');
    const body = (await request.json()) as { read?: boolean; done?: boolean };
    const since = s.messages[s.messages.findLastIndex((m) => m.from === 'seller') + 1];
    s.c = {
      ...s.c,
      ...(body.read === undefined ? {} : { unread: body.read ? 0 : Math.max(1, s.c.unread) }),
      ...(body.done === undefined
        ? {}
        : {
            done: body.done,
            reply_due_at:
              since && !body.done ? new Date(Date.parse(since.at) + 24 * HOUR).toISOString() : null,
          }),
    };
    return HttpResponse.json(s.c);
  }),
  http.post(`${PATH}/:id/attachments/:fileId/download`, ({ params }) => {
    const a = find(params.id)
      ?.messages.flatMap((m) => m.attachments)
      .find((x) => x.id === params.fileId);
    if (!a) return problem(404, 'not_found');
    if (a.state !== 'clean') return problem(409, 'file_not_ready');
    log(a.id);
    return new HttpResponse(new Blob(['PIIMARK-synthetic file']), {
      headers: { 'content-type': 'application/octet-stream' },
    });
  }),
  http.get('*/api/connections/:id/amazon-messages', ({ params }) => {
    const m = setupFor(params.id);
    return m ? HttpResponse.json(m) : problem(404, 'not_found');
  }),
  http.post('*/api/connections/:id/amazon-messages', ({ params }) => {
    const m = setupFor(params.id);
    if (!m) return problem(404, 'not_found');
    if (m.state === 'off') {
      m.state = 'waiting';
      m.inbound_address = 'amazon-msg+demo5555500000@omnibridge.example';
    }
    return HttpResponse.json(m);
  }),
  http.post('*/api/connections/:id/amazon-messages/test', ({ params }) => {
    const m = setupFor(params.id);
    if (!m) return problem(404, 'not_found');
    if (m.state === 'off') return problem(409, 'conflict');
    m.test = { state: 'sending', sent_at: new Date().toISOString() };
    return HttpResponse.json(m, { status: 202 });
  }),
];
