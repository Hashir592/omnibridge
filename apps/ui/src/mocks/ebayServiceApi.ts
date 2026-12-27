/**
 * MSW mock of the T-1502 routes (eBay messages, feedback, health) for the T-0328 screens. It
 * follows packages/contract/src/routes/ebay-service.ts: the tab must be ticked, only permitted
 * companies' accounts are answered, message text comes from the view route alone and every view is
 * logged. Synthetic data only; everything a buyer wrote starts with PIIMARK-.
 *
 * The demo admin has two accounts, read 10 minutes and 26 hours ago. The second workspace (Robin
 * Admin) has just connected: nothing is read yet, and one health answer could not be read.
 */
import { HttpResponse, http } from 'msw/http';
import { getPersona } from '../app/persona.ts';
import type {
  EbayConversation,
  EbayConversationPage,
  EbayFeedback,
  EbayFeedbackCounts,
  EbayHealthCard,
  EbayMessage,
  EbayMetric,
  EbayMetricKey,
  EbaySellerLevel,
  EbayStandards,
  EbayThread,
  InboxView,
  ReplyTemplate,
} from '../auth/api.ts';
import { addDays, todayLondon } from '../lib/dates.ts';
import { channelAccounts, orders } from './data.ts';
import { uid } from './ids.ts';
import { DAY, HOUR, ago, rng } from './random.ts';
import { currentSession } from './session.ts';
import type { Tab } from './types.ts';

const MINUTE = 60_000;
const problem = (status: number, code: string) => HttpResponse.json({ code }, { status });
const query = (request: Request) => new URL(request.url).searchParams;

/** The eBay accounts this user may see on this tab, in one company or Combined. */
function accountsFor(tab: Tab, companyId: string | null) {
  const s = currentSession();
  if (!s.tabs.includes(tab)) return null;
  const allowed = new Set(s.companies.map((c) => c.id));
  return channelAccounts.filter(
    (a) =>
      a.channel === 'ebay' && allowed.has(a.companyId) && (!companyId || a.companyId === companyId),
  );
}

/** The second workspace has not been read yet. */
const isNew = () => getPersona() === 'starter';
const READ_AT: Record<string, string> = { ca_2: ago(10 * MINUTE), ca_5: ago(26 * HOUR) };
/** The oldest of the accounts shown, or null while one of them was never read. */
const oldest = (ids: string[]): string | null =>
  isNew() || ids.length === 0 ? null : (ids.map((id) => READ_AT[id] ?? '').sort()[0] ?? null);

function pageOf<T>(all: T[], p: URLSearchParams) {
  const limit = Number(p.get('limit') ?? 50);
  const page = Math.max(1, Number(p.get('page') ?? 1));
  return {
    items: all.slice((page - 1) * limit, page * limit),
    page,
    limit,
    total: all.length,
    totalCapped: false,
  };
}

/* ---------- messages (CS-1, CS-2) ---------- */

const TITLES = [
  'Glass storage jar with bamboo lid, 1 litre, set of 6',
  'Bamboo chopping board, large, 45 x 30 cm',
  'Linen tea towels, natural, pack of 4',
  'Wall-mounted spice rack, 3 tier, black steel',
  'Ceramic plant pot with saucer, 18 cm, sage green',
  'Stackable drawer organiser, clear, pack of 8',
];
const BUYER = [
  'PIIMARK-Hello, I ordered on Friday and have not had a tracking update yet. Could you check it for me?',
  'PIIMARK-The lid on one of the jars was cracked when it arrived. Can you send a replacement?',
  'PIIMARK-How long does delivery usually take to Scotland?',
  'PIIMARK-Do you have this in the larger size as well?',
  'PIIMARK-I would like to return this as it is the wrong colour. How do I do that?',
  'PIIMARK-Could I have a VAT invoice for this order, please?',
];
const SELLER = [
  'Thanks for getting in touch. It was sent with a tracked service yesterday and should arrive tomorrow.',
  'Sorry about that. We have sent a replacement today, and there is no need to return the damaged one.',
  'Yes, the larger size is listed separately. You will find it in our shop under the same name.',
  'Please open a return from your order page and we will send you a label.',
];

interface Stored {
  c: EbayConversation;
  messages: EbayMessage[];
  older: boolean;
  /** A reply already taken, by its client_ref. */
  replies: Map<string, EbayMessage>;
}

/** The special cases of the brief, by row. The rest are ordinary conversations. */
const AT = {
  files: 1,
  noTitle: 2,
  noOrder: 3,
  failed: 4,
  sending: 7,
  long: 6,
  noListing: 8,
  deleted: 47,
  deletedToo: 55,
};
const COUNT = 60;

let inbox: Stored[] | undefined;
function conversations(): Stored[] {
  if (inbox) return inbox;
  const r = rng(328);
  const accounts = channelAccounts.filter((a) => a.channel === 'ebay');
  inbox = Array.from({ length: COUNT }, (_, i): Stored => {
    const a = accounts[i % 3 === 2 ? 1 : 0];
    const gone = i === AT.deleted || i === AT.deletedToo;
    // The second account was read 26 hours ago, so it has nothing newer.
    const lastAt = Date.parse(
      ago(
        gone
          ? (33 + i / 10) * DAY
          : i === AT.sending
            ? 40_000
            : (a?.id === 'ca_5' ? 27 * HOUR : 0) + i * 5.4 * HOUR + r.int(12, 50) * MINUTE,
      ),
    );
    const n = i === AT.long ? 200 : i === AT.failed || i === AT.sending ? 2 : r.int(1, 4);
    const own = orders.filter((o) => o.channelAccountId === a?.id);
    const order = i !== AT.noOrder && r.chance(0.75) ? r.pick(own) : undefined;
    const messages = Array.from({ length: n }, (_, k): EbayMessage => {
      const buyer = k % 2 === 0;
      const last = k === n - 1;
      return {
        id: uid(`ebay_msg_${String(i)}_${String(k)}`),
        from: buyer ? 'buyer' : 'seller',
        // Some replies were written on eBay itself: nobody here is named.
        sent_by: buyer || (i % 4 === 3 && !last) ? null : r.pick(['Jo Support', 'Sam Admin']),
        at: new Date(lastAt - (n - 1 - k) * (i === AT.long ? 3.2 : 5.5) * HOUR).toISOString(),
        text: buyer ? r.pick(BUYER) : r.pick(SELLER),
        attachments: i === AT.files && k === 0 ? 2 : 0,
        state: last && i === AT.failed ? 'failed' : last && i === AT.sending ? 'sending' : 'sent',
      };
    });
    const from = messages.at(-1)?.from ?? 'buyer';
    return {
      c: {
        id: uid(`ebay_conv_${String(i)}`),
        channel_account_id: a?.id ?? '',
        company_id: a?.companyId ?? '',
        buyer_masked: gone
          ? null
          : `${r.pick(['j', 'm', 'a', 'k', 's', 'p', 't'])}***${r.pick(['e', 'n', '7', '2', 'y'])}`,
        listing:
          i === AT.noListing
            ? null
            : {
                item_id: String(r.int(110_000_000_000, 399_999_999_999)),
                title: i === AT.noTitle ? null : r.pick(TITLES),
              },
        order: order ? { id: order.id, order_ref: order.ref } : null,
        last_message_at: new Date(lastAt).toISOString(),
        last_message_from: from,
        unread: from === 'buyer' && i < 24 ? r.int(1, 2) : 0,
        archived: i >= 48,
        content: gone ? 'deleted' : 'present',
      },
      messages: gone ? [] : messages,
      older: i === AT.long,
      replies: new Map(),
    };
  }).sort((x, y) => y.c.last_message_at.localeCompare(x.c.last_message_at));
  return inbox;
}

const inView = (c: EbayConversation, view: InboxView) =>
  view === 'archived' ? c.archived : !c.archived && (view === 'open' || c.unread > 0);

/** Every view of message text (CS-2): user, conversation, time. */
export const messageViewLog: Array<{ user: string; conversationId: string; at: string }> = [];

/** A new reply is confirmed by "eBay" after this long. The seeded one stays on its way. */
const SENT_AFTER = 45_000;
function settle(s: Stored) {
  for (const m of s.replies.values())
    if (m.state === 'sending' && Date.now() - Date.parse(m.at) >= SENT_AFTER) m.state = 'sent';
}

function find(id: unknown): Stored | undefined {
  const ids = new Set(accountsFor('customer-service', null)?.map((a) => a.id));
  return isNew()
    ? undefined
    : conversations().find((s) => s.c.id === id && ids.has(s.c.channel_account_id));
}

let templates: ReplyTemplate[] = [
  {
    id: uid('ebay_tpl_1'),
    name: 'Dispatched today',
    text: 'Thank you for your message. Your order was dispatched today and the tracking number is on the order page.',
  },
  {
    id: uid('ebay_tpl_2'),
    name: 'Return instructions',
    text: 'Sorry to hear the item is not right. Please open a return from your order page and we will send you a label.',
  },
  {
    id: uid('ebay_tpl_3'),
    name: 'Combined postage',
    text: 'We can combine postage on several items. Add them to your basket and we will refund the difference.',
  },
];

/* ---------- feedback (CS-3) ---------- */

const GOOD = [
  'PIIMARK-Fast delivery and very well packed. Thank you.',
  'PIIMARK-Exactly as described.',
  'PIIMARK-Great seller, would buy again.',
];
/** By row. One is withdrawn, one has no comment, one had a reply that eBay did not confirm,
 * and one lost its comment, reply and buyer to an eBay deletion notice (ADR-108). */
const FB = { negative: 1, removed: 3, neutral: 4, withdrawn: 7, silent: 9, failed: 12 };

let feedbackRows: EbayFeedback[] | undefined;
function allFeedback(): EbayFeedback[] {
  if (feedbackRows) return feedbackRows;
  const r = rng(3281);
  const accounts = channelAccounts.filter((a) => a.channel === 'ebay');
  feedbackRows = Array.from({ length: 25 }, (_, i): EbayFeedback => {
    const a = accounts[i % 4 === 2 ? 1 : 0];
    const own = orders.filter((o) => o.channelAccountId === a?.id);
    const order = i < 14 ? r.pick(own) : undefined;
    const rating =
      i === FB.negative
        ? 'negative'
        : i === FB.neutral || i === FB.failed
          ? 'neutral'
          : i === FB.withdrawn
            ? 'withdrawn'
            : 'positive';
    const left = ago((a?.id === 'ca_5' ? 27 * HOUR : 0) + i * i * 13 * HOUR + 3 * HOUR);
    const reply: EbayFeedback['reply'] =
      i === FB.neutral
        ? {
            text: 'Sorry for the wait. The courier had delays in your area that week.',
            by: 'Jo Support',
            at: new Date(Date.parse(left) + 5 * HOUR).toISOString(),
            state: 'sent',
          }
        : i === FB.failed
          ? {
              text: 'Sorry it was smaller than you expected. The size is in the listing.',
              by: 'Sam Admin',
              at: new Date(Date.parse(left) + 7 * HOUR).toISOString(),
              state: 'failed',
            }
          : i === 15
            ? { text: 'Thank you for buying from us.', by: null, at: null, state: 'sent' }
            : null;
    return {
      id: uid(`ebay_feedback_${String(i)}`),
      channel_account_id: a?.id ?? '',
      company_id: a?.companyId ?? '',
      rating,
      comment:
        i === FB.silent || i === FB.removed
          ? null
          : i === FB.negative
            ? 'PIIMARK-Two of the six jars were broken when the parcel arrived, and nobody answered me for two days. The ones that survived are fine, but I bought these as a set for a gift.'
            : i === FB.neutral
              ? 'PIIMARK-Item is fine but it took a week to arrive.'
              : i === FB.failed
                ? 'PIIMARK-Smaller than I expected.'
                : i === FB.withdrawn
                  ? 'PIIMARK-Wrong colour sent.'
                  : r.pick(GOOD),
      comment_removed: i === FB.removed,
      left_at: left,
      buyer_masked:
        i === FB.removed
          ? null
          : `${r.pick(['j', 'm', 'a', 'k', 's'])}***${r.pick(['e', 'n', '7', '2', 'y'])}`,
      item_title: i > 20 ? null : r.pick(TITLES),
      order: order ? { id: order.id, order_ref: order.ref } : null,
      reply,
      can_reply:
        rating !== 'withdrawn' && i !== FB.removed && (reply === null || reply.state === 'failed'),
    };
  }).sort((x, y) => y.left_at.localeCompare(x.left_at));
  return feedbackRows;
}

const COUNTS: Record<string, EbayFeedbackCounts['periods']> = {
  ca_2: [
    { period: '30d', positive: 84, neutral: 1, negative: 1 },
    { period: '6m', positive: 512, neutral: 4, negative: 3 },
    { period: '12m', positive: 1046, neutral: 9, negative: 5 },
  ],
  ca_5: [
    { period: '30d', positive: 31, neutral: 0, negative: 0 },
    { period: '6m', positive: 208, neutral: 2, negative: 1 },
    { period: '12m', positive: 402, neutral: 5, negative: 2 },
  ],
};

/* ---------- health (HLT-2 to HLT-5) ---------- */

type Figures = Record<EbayMetricKey, [value: number, count: number, of: number, EbaySellerLevel]>;

function standards(
  level: EbaySellerLevel,
  figures: Figures,
  months: number,
  endsDaysAgo: number,
  evaluatedAt: string | null,
): EbayStandards {
  const to = addDays(todayLondon(), -endsDaysAgo);
  const period = { from: addDays(to, -Math.round(months * 30.4)), to };
  return {
    level,
    evaluated_at: evaluatedAt,
    metrics: (Object.keys(figures) as EbayMetricKey[]).map((key): EbayMetric => {
      const [value, count, of, meets] = figures[key];
      return { key, value, count, of, level: meets, period };
    }),
  };
}

/** The next 20th of a month: eBay evaluates around that day. */
function next20th(): string {
  const today = todayLondon();
  const month = Number(today.slice(8)) < 20 ? today : addDays(`${today.slice(0, 7)}-28`, 5);
  return `${month.slice(0, 7)}-20`;
}

function healthCard(a: { id: string; companyId: string }): EbayHealthCard {
  const base = { channel_account_id: a.id, company_id: a.companyId, next_evaluation: next20th() };
  const top = {
    current: standards(
      'top_rated',
      {
        transaction_defect_rate: [0.21, 9, 4286, 'top_rated'],
        cases_without_resolution: [0, 0, 4286, 'top_rated'],
        late_delivery_rate: [2.4, 26, 1083, 'top_rated'],
      },
      12,
      22,
      ago(2 * DAY),
    ),
    projected: standards(
      'top_rated',
      {
        transaction_defect_rate: [0.24, 10, 4167, 'top_rated'],
        cases_without_resolution: [0.02, 1, 4167, 'top_rated'],
        late_delivery_rate: [2.9, 31, 1069, 'top_rated'],
      },
      12,
      1,
      null,
    ),
  };
  if (isNew())
    return a.id === 'ca_2'
      ? {
          ...base,
          current: null,
          projected: null,
          next_evaluation: null,
          updated_at: null,
          read_failed_at: null,
        }
      : { ...base, ...top, updated_at: ago(50 * HOUR), read_failed_at: ago(2 * HOUR) };
  if (a.id === 'ca_2')
    return { ...base, ...top, updated_at: READ_AT[a.id] ?? null, read_failed_at: null };
  return {
    ...base,
    current: standards(
      'above_standard',
      {
        transaction_defect_rate: [0.9, 5, 556, 'above_standard'],
        cases_without_resolution: [0.18, 1, 556, 'above_standard'],
        late_delivery_rate: [5.1, 17, 333, 'above_standard'],
      },
      12,
      22,
      ago(2 * DAY),
    ),
    projected: standards(
      'below_standard',
      {
        transaction_defect_rate: [2.3, 12, 522, 'below_standard'],
        cases_without_resolution: [0.19, 1, 522, 'above_standard'],
        late_delivery_rate: [4.6, 15, 326, 'above_standard'],
      },
      12,
      1,
      null,
    ),
    updated_at: READ_AT[a.id] ?? null,
    read_failed_at: null,
  };
}

/* ---------- the routes ---------- */

export const ebayServiceHandlers = [
  http.get('*/api/customer-service/ebay/conversations', ({ request }) => {
    const p = query(request);
    const accounts = accountsFor('customer-service', p.get('company_id'));
    if (!accounts) return problem(403, 'forbidden');
    const one = p.get('channel_account_id');
    const ids = accounts.map((a) => a.id).filter((id) => !one || id === one);
    const all = isNew()
      ? []
      : conversations()
          .map((s) => s.c)
          .filter((c) => ids.includes(c.channel_account_id));
    const view = (p.get('view') ?? 'open') as InboxView;
    const count = (v: InboxView) => ({
      total: all.filter((c) => inView(c, v)).length,
      capped: false,
    });
    const body: EbayConversationPage = {
      ...pageOf(
        all.filter((c) => inView(c, view)),
        p,
      ),
      view_counts: { open: count('open'), unread: count('unread'), archived: count('archived') },
      updated_at: oldest(ids),
    };
    return HttpResponse.json(body);
  }),
  http.post('*/api/customer-service/ebay/conversations/:id/view', ({ params }) => {
    const s = find(params.id);
    if (!s) return problem(404, 'not_found');
    messageViewLog.push({
      user: currentSession().user.name,
      conversationId: s.c.id,
      at: new Date().toISOString(),
    });
    settle(s);
    const body: EbayThread = {
      conversation: s.c,
      messages: s.messages,
      older_on_ebay: s.older,
      delete_after:
        s.c.content === 'deleted'
          ? null
          : new Date(Date.parse(s.c.last_message_at) + 30 * DAY).toISOString(),
    };
    return HttpResponse.json(body);
  }),
  http.post(
    '*/api/customer-service/ebay/conversations/:id/replies',
    async ({ params, request }) => {
      const s = find(params.id);
      if (!s) return problem(404, 'not_found');
      const body = (await request.json()) as { client_ref: string; text: string };
      const before = s.replies.get(body.client_ref);
      if (before) return HttpResponse.json(before, { status: 202 });
      if (s.c.content === 'deleted') return problem(409, 'conflict');
      const m: EbayMessage = {
        id: uid(`ebay_reply_${body.client_ref}`),
        from: 'seller',
        sent_by: currentSession().user.name,
        at: new Date().toISOString(),
        text: body.text.trim(),
        attachments: 0,
        state: 'sending',
      };
      s.replies.set(body.client_ref, m);
      s.messages = [...s.messages, m];
      s.c = { ...s.c, last_message_at: m.at, last_message_from: 'seller' };
      inbox?.sort((x, y) => y.c.last_message_at.localeCompare(x.c.last_message_at));
      return HttpResponse.json(m, { status: 202 });
    },
  ),
  http.patch('*/api/customer-service/ebay/conversations/:id', async ({ params, request }) => {
    const s = find(params.id);
    if (!s) return problem(404, 'not_found');
    const body = (await request.json()) as { read?: boolean; archived?: boolean };
    s.c = {
      ...s.c,
      ...(body.read === undefined ? {} : { unread: body.read ? 0 : Math.max(1, s.c.unread) }),
      ...(body.archived === undefined ? {} : { archived: body.archived }),
    };
    return HttpResponse.json(s.c);
  }),
  http.get('*/api/customer-service/reply-templates', () =>
    accountsFor('customer-service', null)
      ? HttpResponse.json({ templates })
      : problem(403, 'forbidden'),
  ),
  http.put('*/api/customer-service/reply-templates', async ({ request }) => {
    if (!accountsFor('customer-service', null) || !currentSession().user.isAdmin)
      return problem(403, 'forbidden');
    templates = ((await request.json()) as { templates: ReplyTemplate[] }).templates;
    return HttpResponse.json({ templates });
  }),
  http.post('*/api/customer-service/ebay/feedback/:id/clear-text', ({ params }) => {
    const accounts = accountsFor('customer-service', null);
    if (!accounts || !currentSession().user.isAdmin) return problem(403, 'forbidden');
    const rows = allFeedback();
    const i = rows.findIndex(
      (f) => f.id === params.id && accounts.some((a) => a.id === f.channel_account_id),
    );
    const row = rows[i];
    if (!row) return problem(404, 'not_found');
    rows[i] = {
      ...row,
      comment: null,
      comment_removed: true,
      reply: null,
      can_reply: false,
      buyer_masked: null,
    };
    return HttpResponse.json(rows[i]);
  }),
  http.get('*/api/customer-service/ebay/feedback', ({ request }) => {
    const p = query(request);
    const accounts = accountsFor('customer-service', p.get('company_id'));
    if (!accounts) return problem(403, 'forbidden');
    const ids = new Set(accounts.map((a) => a.id));
    const all = isNew()
      ? []
      : allFeedback().filter(
          (f) =>
            ids.has(f.channel_account_id) &&
            (!p.get('channel_account_id') ||
              f.channel_account_id === p.get('channel_account_id')) &&
            (!p.get('rating') || f.rating === p.get('rating')),
        );
    return HttpResponse.json(pageOf(all, p));
  }),
  http.get('*/api/customer-service/ebay/feedback/counts', ({ request }) => {
    const accounts = accountsFor('customer-service', query(request).get('company_id'));
    if (!accounts) return problem(403, 'forbidden');
    return HttpResponse.json({
      accounts: accounts.map((a): EbayFeedbackCounts => ({
        channel_account_id: a.id,
        company_id: a.companyId,
        periods: isNew() ? [] : (COUNTS[a.id] ?? []),
        updated_at: isNew() ? null : (READ_AT[a.id] ?? null),
      })),
    });
  }),
  http.post('*/api/customer-service/ebay/feedback/:id/reply', async ({ params, request }) => {
    const ids = new Set(accountsFor('customer-service', null)?.map((a) => a.id));
    const rows = allFeedback();
    const i = rows.findIndex((f) => f.id === params.id && ids.has(f.channel_account_id));
    const f = rows[i];
    if (!f || isNew()) return problem(404, 'not_found');
    if (!f.can_reply) return problem(409, 'conflict');
    const { text } = (await request.json()) as { text: string };
    const next: EbayFeedback = {
      ...f,
      can_reply: false,
      reply: {
        text: text.trim(),
        by: currentSession().user.name,
        at: new Date().toISOString(),
        state: 'sending',
      },
    };
    rows[i] = next;
    return HttpResponse.json(next, { status: 202 });
  }),
  http.get('*/api/account-health/ebay', ({ request }) => {
    const accounts = accountsFor('account-health', query(request).get('company_id'));
    if (!accounts) return problem(403, 'forbidden');
    return HttpResponse.json({ accounts: accounts.map(healthCard) });
  }),
];
