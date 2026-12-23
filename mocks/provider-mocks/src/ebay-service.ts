import type { MockApp, ScenarioStore } from './scenarios.ts';

/*
 * eBay's seller feedback (Trading GetFeedback and RespondToFeedback, from its schema) and seller
 * standards (sell/analytics/v1 getSellerStandardsProfile, from its OpenAPI file and
 * documentation). Buyers' names carry the PIIMARK- marker.
 */

const DAY_MS = 86_400_000;

export interface MockFeedback {
  id: string;
  type: 'Positive' | 'Neutral' | 'Negative' | 'Withdrawn';
  buyer: string;
  comment: string;
  at: Date;
  item: string;
  title: string | undefined;
  transaction: string;
  response: string | undefined;
}

/** Element builders of the Trading mock: a leaf's value is escaped, children are built already. */
export interface XmlTools {
  text(body: string, tag: string): string | undefined;
  leaf(name: string, value: string): string;
  node(name: string, ...children: string[]): string;
  reply(call: string, ...inner: string[]): string;
  error(call: string, code: string, message: string): string;
}

const unescape = (v: string) =>
  v
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');

export function ebayFeedbackMock(app: MockApp, scenarios: ScenarioStore, xml: XmlTools) {
  const held = new Map<string, MockFeedback[]>();
  let made = 0;

  const add = (account: string, f: Omit<MockFeedback, 'id' | 'response'>): MockFeedback => {
    const one = { ...f, id: String(900_000_000_000 + (made += 1)), response: undefined };
    of(account).push(one);
    return one;
  };
  const of = (account: string): MockFeedback[] => {
    const known = held.get(account);
    if (known !== undefined) return known;
    held.set(account, []);
    const ago = (days: number) => new Date(Date.now() - days * DAY_MS);
    const listing = { item: '110000000201', title: 'Mock mug', transaction: '10000001' };
    const seed: Omit<MockFeedback, 'id' | 'response'>[] = [
      {
        type: 'Positive',
        buyer: 'PIIMARK-buyer-1001',
        comment: 'Arrived next day',
        at: ago(1),
        ...listing,
      },
      {
        type: 'Negative',
        buyer: 'PIIMARK-buyer-2002',
        comment: 'Broken. Ring me on 07700 900123',
        at: ago(2),
        ...listing,
        transaction: '10000002',
      },
      {
        type: 'Neutral',
        buyer: 'PIIMARK-buyer-3003',
        comment: 'It was late',
        at: ago(40),
        ...listing,
        transaction: '0',
      },
      {
        type: 'Positive',
        buyer: 'PIIMARK-buyer-4004',
        comment: '',
        at: ago(200),
        ...listing,
        title: undefined,
      },
      {
        type: 'Positive',
        buyer: 'PIIMARK-buyer-5005',
        comment: 'Old',
        at: ago(500),
        ...listing,
        title: undefined,
      },
    ];
    for (const f of seed) add(account, f);
    return of(account);
  };

  const detail = (f: MockFeedback) =>
    xml.node(
      'FeedbackDetail',
      xml.leaf('CommentingUser', f.buyer),
      xml.leaf('CommentText', f.comment),
      xml.leaf('CommentTime', f.at.toISOString()),
      xml.leaf('CommentType', f.type),
      ...(f.response === undefined ? [] : [xml.leaf('FeedbackResponse', f.response)]),
      xml.leaf('ItemID', f.item),
      xml.leaf('Role', 'Seller'),
      ...(f.title === undefined ? [] : [xml.node('ItemTitle', `<![CDATA[${f.title}]]>`)]),
      xml.leaf('FeedbackID', f.id),
      xml.leaf('TransactionID', f.transaction),
    );
  const counts = (all: readonly MockFeedback[], type: MockFeedback['type']) =>
    xml.node(
      `${type}FeedbackPeriodArray`,
      ...[30, 180, 365].map((days) =>
        xml.node(
          'FeedbackPeriod',
          xml.leaf('PeriodInDays', String(days)),
          xml.leaf(
            'Count',
            String(
              all.filter((f) => f.type === type && f.at.getTime() > Date.now() - days * DAY_MS)
                .length,
            ),
          ),
        ),
      ),
    );

  // ---- For tests and the demo: a buyer leaves feedback, changes it, or eBay removes it ---------
  app.post<{
    Body: {
      account?: string;
      id?: string;
      type?: MockFeedback['type'];
      comment?: string;
      buyer?: string;
      at?: string;
      item?: string;
      transaction?: string;
      response?: string;
      remove?: boolean;
    };
  }>('/_mock/ebay/feedback', (request, reply) => {
    const { account, id, type, comment, buyer, at, item, transaction, response, remove } =
      request.body;
    if (account === undefined) return reply.code(400).send({ error: 'account' });
    const all = of(account);
    if (id === undefined) {
      return reply.code(201).send(
        add(account, {
          type: type ?? 'Positive',
          buyer: buyer ?? 'PIIMARK-buyer-new',
          comment: comment ?? '',
          at: at === undefined ? new Date() : new Date(at),
          item: item ?? '110000000201',
          title: 'Mock mug',
          transaction: transaction ?? '10000009',
        }),
      );
    }
    const one = all.find((f) => f.id === id);
    if (one === undefined) return reply.code(404).send({ error: 'id' });
    if (remove === true) all.splice(all.indexOf(one), 1);
    if (type !== undefined) one.type = type;
    if (response !== undefined) one.response = response;
    return one;
  });
  app.get<{ Querystring: { account?: string } }>('/_mock/ebay/feedback', (request) => ({
    feedback: of(request.query.account ?? ''),
  }));

  /** A Trading feedback call's answer; undefined when it is another call. */
  return (
    account: string,
    call: string,
    body: string,
  ): { code?: number; xml: string } | undefined => {
    if (call === 'GetFeedback') {
      const all = of(account);
      const newest = [...all].sort((a, b) => b.at.getTime() - a.at.getTime());
      if (xml.text(body, 'DetailLevel') !== 'ReturnAll') {
        return {
          xml: xml.reply(
            call,
            xml.leaf('Ack', 'Success'),
            xml.node(
              'FeedbackSummary',
              counts(all, 'Negative'),
              counts(all, 'Neutral'),
              counts(all, 'Positive'),
            ),
          ),
        };
      }
      const id = xml.text(body, 'FeedbackID');
      const per = Number(xml.text(body, 'EntriesPerPage') ?? '25');
      const page = Number(xml.text(body, 'PageNumber') ?? '1');
      const listed = scenarios.on('ebay', account, 'feedback_oldest_first')
        ? [...newest].reverse()
        : newest;
      const found = id === undefined ? listed : listed.filter((f) => f.id === id);
      const pages = Math.ceil(found.length / per);
      if (page > Math.max(1, pages))
        return { xml: xml.error(call, '10009', 'Invalid page number') };
      return {
        xml: xml.reply(
          call,
          xml.leaf('Ack', 'Success'),
          xml.node('FeedbackDetailArray', ...found.slice((page - 1) * per, page * per).map(detail)),
          xml.node(
            'PaginationResult',
            xml.leaf('TotalNumberOfPages', String(pages)),
            xml.leaf('TotalNumberOfEntries', String(found.length)),
          ),
        ),
      };
    }
    if (call === 'RespondToFeedback') {
      const one = of(account).find((f) => f.id === xml.text(body, 'FeedbackID'));
      const words = unescape(xml.text(body, 'ResponseText') ?? '');
      const buyer = unescape(xml.text(body, 'TargetUserID') ?? '');
      const right = one?.buyer === buyer && xml.text(body, 'ResponseType') === 'Reply';
      if (one === undefined || !right || words === '' || words.length > 500) {
        return { xml: xml.error(call, '10007', 'Invalid feedback reply') };
      }
      if (one.response !== undefined || scenarios.take('ebay', account, 'feedback_refused')) {
        return { xml: xml.error(call, '55', 'You have already replied to this feedback') };
      }
      one.response = words;
      // eBay shows it, but the answer never arrives.
      if (scenarios.take('ebay', account, 'lost_answer')) return { code: 502, xml: '' };
      return { xml: xml.reply(call, xml.leaf('Ack', 'Success')) };
    }
    return undefined;
  };
}

type Level = 'TOP_RATED' | 'ABOVE_STANDARD' | 'BELOW_STANDARD';
interface MockStandards {
  level: Level;
  /** Per rate: percent, count, of and the level it meets alone. */
  rates: Record<string, [string, number, number, Level]>;
}

export function ebayStandardsMock(
  app: MockApp,
  scenarios: ScenarioStore,
  callAccount: (
    authorization: string | undefined,
    reply: { code: (n: number) => { send: (b: unknown) => unknown } },
  ) => string | undefined,
): void {
  const held = new Map<string, Record<string, MockStandards>>();
  const start = (): Record<string, MockStandards> => ({
    CURRENT: {
      level: 'TOP_RATED',
      rates: {
        DEFECTIVE_TRANSACTION_RATE: ['0.31', 4, 1290, 'TOP_RATED'],
        CLAIMS_SAF_RATE: ['0.00', 0, 1290, 'TOP_RATED'],
        SHIPPING_MISS_RATE: ['2.40', 31, 1290, 'TOP_RATED'],
      },
    },
    PROJECTED: {
      level: 'ABOVE_STANDARD',
      rates: {
        DEFECTIVE_TRANSACTION_RATE: ['0.62', 8, 1302, 'ABOVE_STANDARD'],
        CLAIMS_SAF_RATE: ['0.08', 1, 1302, 'TOP_RATED'],
        SHIPPING_MISS_RATE: ['2.70', 35, 1302, 'TOP_RATED'],
      },
    },
  });
  const of = (account: string) => {
    const known = held.get(account) ?? start();
    held.set(account, known);
    return known;
  };

  app.get<{ Params: { program: string; cycle: string } }>(
    '/ebay/sell/analytics/v1/seller_standards_profile/:program/:cycle',
    (request, reply) => {
      const account = callAccount(request.headers.authorization, reply);
      if (account === undefined) return reply;
      const { program, cycle } = request.params;
      const s = of(account)[cycle];
      if (program !== 'PROGRAM_UK' || s === undefined) return reply.code(404).send({ errors: [] });
      if (scenarios.on('ebay', account, 'no_seller_profile')) return reply.code(204).send();
      const renamed = scenarios.on('ebay', account, 'report_changed_format') ? 'NEW_' : '';
      const today = new Date();
      const month = new Date(
        Date.UTC(
          today.getUTCFullYear(),
          today.getUTCMonth() + (cycle === 'PROJECTED' && today.getUTCDate() >= 20 ? 1 : 0),
          1,
        ),
      );
      return {
        standardsLevel: s.level,
        program,
        defaultProgram: true,
        evaluationReason: 'Seller level generated by standards monthly evaluation cycle',
        cycle: {
          cycleType: cycle,
          evaluationDate: today.toISOString(),
          evaluationMonth: month.toISOString().slice(0, 7),
        },
        metrics: [
          { metricKey: 'MIN_TXN_COUNT', name: 'Transactions', type: 'COUNT', value: '1290' },
          ...Object.entries(s.rates).map(([key, [value, count, total, level]]) => ({
            metricKey: `${renamed}${key}`,
            name: key,
            type: 'RATE',
            level,
            value: { value, numerator: String(count), denominator: String(total) },
            lookbackStartDate: '2025-12-01T07:00:00.000Z',
            lookbackEndDate: '2026-11-30T07:00:00.000Z',
          })),
        ].filter((m) => renamed === '' || m.metricKey.startsWith('NEW_')),
      };
    },
  );

  // For tests and the demo: change what eBay says from now on.
  app.post<{
    Body: { account?: string; cycle?: string; level?: Level; rates?: MockStandards['rates'] };
  }>('/_mock/ebay/standards', (request, reply) => {
    const { account, cycle, level, rates } = request.body;
    const s = of(account ?? '')[cycle ?? 'CURRENT'];
    if (account === undefined || s === undefined) {
      return reply.code(400).send({ error: 'account and cycle' });
    }
    if (level !== undefined) s.level = level;
    s.rates = { ...s.rates, ...rates };
    return s;
  });
}
