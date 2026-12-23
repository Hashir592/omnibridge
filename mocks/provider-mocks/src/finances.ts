import { createPublicKey, generateKeyPairSync, verify } from 'node:crypto';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { MOCK_ORDERS, type MockApp } from './scenarios.ts';

/*
 * The channels' money (T-1701), from eBay's OpenAPI files (sell/finances/v1 getTransactions and
 * getPayouts, developer/key_management/v1 createSigningKey) and Amazon's models (finances
 * 2024-06-19 listTransactions, finances v0 listFinancialEventGroups). Buyers, memos and bank
 * details carry the PIIMARK- marker: none of them may reach db-main.
 */

const DAY_MS = 86_400_000;

/** An answer's row as the provider writes it. */
type Raw = Record<string, unknown>;
interface Held {
  transactions: Raw[];
  payouts: Raw[];
}

/** A held list per account, made at the first call and replaced by `POST /_mock/finances`. */
function book(seed: (account: string) => Held) {
  const held = new Map<string, Held>();
  return {
    of(account: string): Held {
      const known = held.get(account);
      if (known !== undefined) return known;
      const made = seed(account);
      held.set(account, made);
      return made;
    },
    put(account: string, given: Partial<Held>) {
      held.set(account, { ...this.of(account), ...given });
    },
  };
}

const ago = (days: number) => new Date(Date.now() - days * DAY_MS).toISOString();
const text = (v: unknown) => (typeof v === 'string' ? v : '');

// ---- eBay ------------------------------------------------------------------------------------------

const gbp = (value: string) => ({ value, currency: 'GBP' });

function ebaySeed(): Held {
  const payoutId = 'MOCK-PAYOUT-1';
  const order = MOCK_ORDERS[0].id;
  const base = { payoutId, transactionStatus: 'PAYOUT', transactionMemo: 'PIIMARK-memo' };
  return {
    transactions: [
      {
        ...base,
        transactionId: 'MOCK-T-1',
        transactionType: 'SALE',
        transactionDate: ago(6),
        bookingEntry: 'CREDIT',
        amount: gbp('17.00'),
        totalFeeAmount: gbp('3.00'),
        orderId: order,
        buyer: { username: 'PIIMARK-buyer-1001' },
        orderLineItems: [
          {
            lineItemId: 'L-1',
            marketplaceFees: [
              { feeType: 'FINAL_VALUE_FEE', amount: gbp('2.70') },
              { feeType: 'FINAL_VALUE_FEE_FIXED_PER_ORDER', amount: gbp('0.30') },
            ],
          },
        ],
      },
      {
        ...base,
        transactionId: 'MOCK-T-2',
        transactionType: 'NON_SALE_CHARGE',
        transactionDate: ago(5),
        bookingEntry: 'DEBIT',
        amount: gbp('1.20'),
        feeType: 'AD_FEE',
      },
      {
        ...base,
        transactionId: 'MOCK-T-3',
        transactionType: 'SHIPPING_LABEL',
        transactionDate: ago(5),
        bookingEntry: 'DEBIT',
        amount: gbp('3.60'),
        orderId: order,
        taxes: [{ taxType: 'VAT', amount: gbp('0.60') }],
      },
    ],
    payouts: [
      {
        payoutId,
        payoutStatus: 'SUCCEEDED',
        payoutDate: ago(2),
        amount: gbp('12.20'),
        payoutMemo: 'PIIMARK-payout-memo',
        payoutInstrument: { nickname: 'PIIMARK-bank', accountLastFourDigits: 'PIIMARK-1234' },
      },
    ],
  };
}

const PREFIX = 'mock-jwe.';

/** Checks eBay's three signature headers as eBay would; the mock's JWE holds the public key. */
function signed(headers: Record<string, unknown>, method: string, host: string, url: string) {
  const jwe = text(headers['x-ebay-signature-key']);
  const input = /^sig1=(.+)$/.exec(text(headers['signature-input']))?.[1];
  const signature = /^sig1=:(.+):$/.exec(text(headers.signature))?.[1];
  if (!jwe.startsWith(PREFIX) || input === undefined || signature === undefined) return false;
  const key = createPublicKey({
    key: Buffer.from(jwe.slice(PREFIX.length), 'base64url'),
    format: 'der',
    type: 'spki',
  });
  const base = [
    `"x-ebay-signature-key": ${jwe}`,
    `"@method": ${method}`,
    `"@path": ${url.split('?')[0] ?? ''}`,
    `"@authority": ${host}`,
    `"@signature-params": ${input}`,
  ].join('\n');
  return verify(undefined, Buffer.from(base), key, Buffer.from(signature, 'base64'));
}

export function ebayFinanceRoutes(
  app: MockApp,
  appToken: string,
  callAccount: (
    authorization: string | undefined,
    reply: { code: (n: number) => { send: (b: unknown) => unknown } },
  ) => string | undefined,
): void {
  const money = book(ebaySeed);
  put(app, 'ebay', money);

  app.post('/ebay/developer/key_management/v1/signing_key', (request, reply) => {
    if (request.headers.authorization !== `Bearer ${appToken}`) {
      return reply.code(401).send({ errors: [{ errorId: 1001, message: 'Invalid access token' }] });
    }
    const pair = generateKeyPairSync('ed25519');
    const der = pair.publicKey.export({ format: 'der', type: 'spki' });
    return reply.code(201).send({
      signingKeyId: `mock-key-${String(Date.now())}`,
      signingKeyCipher: 'ED25519',
      privateKey: pair.privateKey.export({ format: 'der', type: 'pkcs8' }).toString('base64'),
      publicKey: der.toString('base64'),
      jwe: `${PREFIX}${der.toString('base64url')}`,
      creationTime: Math.floor(Date.now() / 1000),
      expirationTime: Math.floor(Date.now() / 1000) + 3 * 365 * 86_400,
    });
  });

  for (const [path, list, date] of [
    ['transaction', 'transactions', 'transactionDate'],
    ['payout', 'payouts', 'payoutDate'],
  ] as const) {
    app.get<{ Querystring: { filter?: string; limit?: string; offset?: string } }>(
      `/ebay/sell/finances/v1/${path}`,
      (request, reply) => {
        const account = callAccount(request.headers.authorization, reply);
        if (account === undefined) return reply;
        if (!signed(request.headers, 'GET', request.host, request.url)) {
          return reply.code(403).send({
            errors: [{ errorId: 215_001, message: 'Missing or invalid digital signature' }],
          });
        }
        const filter = request.query.filter ?? '';
        const payout = /payoutId:\{([^}]+)\}/.exec(filter)?.[1];
        const range = /:\[([^\]]+)\.\.([^\]]+)\]/.exec(filter);
        const all = money
          .of(account)
          [list].filter((t) =>
            payout === undefined
              ? range !== null &&
                text(t[date]) >= (range[1] ?? '') &&
                text(t[date]) <= (range[2] ?? '')
              : t.payoutId === payout,
          )
          .sort((a, b) => text(a[date]).localeCompare(text(b[date])));
        if (all.length === 0) return reply.code(204).send();
        const offset = Number(request.query.offset ?? '0');
        const limit = Number(request.query.limit ?? '20');
        return { [list]: all.slice(offset, offset + limit), total: all.length, limit, offset };
      },
    );
  }
}

// ---- Amazon ----------------------------------------------------------------------------------------

const pounds = (currencyAmount: number) => ({ currencyCode: 'GBP', currencyAmount });
const part = (breakdownType: string, amount: number, breakdowns: unknown[] = []) => ({
  breakdownType,
  breakdownAmount: pounds(amount),
  breakdowns,
});

function amazonSeed(): Held {
  const group = 'MOCK-GROUP-1';
  const ids = (order?: string) => [
    { relatedIdentifierName: 'FINANCIAL_EVENT_GROUP_ID', relatedIdentifierValue: group },
    ...(order === undefined
      ? []
      : [{ relatedIdentifierName: 'ORDER_ID', relatedIdentifierValue: order }]),
  ];
  const base = { transactionStatus: 'RELEASED', description: 'PIIMARK-description' };
  return {
    transactions: [
      {
        ...base,
        transactionId: 'MOCK-A-1',
        transactionType: 'Shipment',
        postedDate: ago(6),
        totalAmount: pounds(16.4),
        relatedIdentifiers: ids(MOCK_ORDERS[0].id),
        breakdowns: [
          part('Sales', 20, [part('ProductCharges', 20)]),
          part('Expenses', -3.6, [part('AmazonFees', -3.6, [part('Commission', -3.6)])]),
        ],
      },
      {
        ...base,
        transactionId: 'MOCK-A-2',
        transactionType: 'ServiceFee',
        postedDate: ago(5),
        totalAmount: pounds(-30),
        relatedIdentifiers: ids(),
        breakdowns: [part('Expenses', -30, [part('Subscription', -30)])],
      },
    ],
    payouts: [
      {
        FinancialEventGroupId: group,
        ProcessingStatus: 'Closed',
        FundTransferStatus: 'Succeeded',
        OriginalTotal: { CurrencyCode: 'GBP', CurrencyAmount: -8.6 },
        BeginningBalance: { CurrencyCode: 'GBP', CurrencyAmount: 5 },
        FundTransferDate: ago(2),
        FinancialEventGroupStart: ago(16),
        FinancialEventGroupEnd: ago(2),
        AccountTail: 'PIIMARK-1234',
        TraceId: 'PIIMARK-trace',
      },
    ],
  };
}

const PAGE = 100;

export function amazonFinanceRoutes(
  app: MockApp,
  account: (request: FastifyRequest, reply: FastifyReply, rate: string) => string | undefined,
): void {
  const money = book(amazonSeed);
  put(app, 'amazon', money);

  app.get<{ Querystring: Record<string, string | undefined> }>(
    '/amazon/finances/2024-06-19/transactions',
    (request, reply) => {
      const seller = account(request, reply, '0.5');
      if (seller === undefined) return reply;
      const q = request.query;
      const all = money
        .of(seller)
        .transactions.filter((t) =>
          q.relatedIdentifierValue === undefined
            ? text(t.postedDate) >= (q.postedAfter ?? '') &&
              (q.postedBefore === undefined || text(t.postedDate) < q.postedBefore)
            : (t.relatedIdentifiers as { relatedIdentifierValue: string }[]).some(
                (r) => r.relatedIdentifierValue === q.relatedIdentifierValue,
              ),
        );
      const from = Number(q.nextToken ?? '0');
      const next = from + PAGE < all.length ? { nextToken: String(from + PAGE) } : {};
      return { payload: { transactions: all.slice(from, from + PAGE), ...next } };
    },
  );

  app.get<{ Querystring: Record<string, string | undefined> }>(
    '/amazon/finances/v0/financialEventGroups',
    (request, reply) => {
      const seller = account(request, reply, '0.5');
      if (seller === undefined) return reply;
      const q = request.query;
      const all = money
        .of(seller)
        .payouts.filter(
          (p) =>
            text(p.FinancialEventGroupStart) > (q.FinancialEventGroupStartedAfter ?? '') &&
            text(p.FinancialEventGroupStart) < (q.FinancialEventGroupStartedBefore ?? '9'),
        );
      return { payload: { FinancialEventGroupList: all } };
    },
  );
}

/** For tests and the demo: what one account's money is from now on. */
function put(app: MockApp, channel: 'amazon' | 'ebay', money: ReturnType<typeof book>): void {
  app.post<{ Body: { account?: string } & Partial<Held> }>(
    `/_mock/${channel}/finances`,
    (request, reply) => {
      const { account, transactions, payouts } = request.body;
      if (account === undefined) return reply.code(400).send({ error: 'account' });
      money.put(account, {
        ...(transactions === undefined ? {} : { transactions }),
        ...(payouts === undefined ? {} : { payouts }),
      });
      return reply.code(204).send();
    },
  );
}
