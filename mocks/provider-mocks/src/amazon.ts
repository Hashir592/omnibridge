import { gzipSync } from 'node:zlib';
import type { FastifyReply, FastifyRequest } from 'fastify';
import {
  accessToken,
  accountOf,
  form,
  MOCK_LISTINGS,
  MOCK_ORDERS,
  mockOrderTotal,
  type MockProvider,
  type MockApp,
  type ScenarioStore,
} from './scenarios.ts';

/*
 * Amazon, from the official docs:
 * - Login with Amazon token: auth/o2/token, grants refresh_token and authorization_code with
 *   client_id and client_secret; errors { error, error_description } (invalid_grant).
 * - SP-API calls carry x-amz-access-token; a 429 is { errors: [{ code: 'QuotaExceeded' }] } with
 *   x-amzn-RateLimit-Limit, the operation's own rate.
 * - Sellers v1 getMarketplaceParticipations: GET sellers/v1/marketplaceParticipations;
 *   { payload: [{ marketplace: { id }, participation: { isParticipating } }] }.
 * - Orders 2026-01-01 searchOrders: GET orders/2026-01-01/orders?marketplaceIds=&lastUpdatedAfter=
 *   &maxResultsPerPage=&paginationToken=; { orders[], pagination: { nextToken? } }.
 * - Listings Items 2021-08-01 searchListingsItems: GET listings/2021-08-01/items/{sellerId};
 *   patchListingsItem: PATCH listings/2021-08-01/items/{sellerId}/{sku};
 *   { sku, status: 'ACCEPTED', submissionId, issues[] }.
 * - Reports 2021-06-30: POST reports { reportType, marketplaceIds } answers 202 { reportId };
 *   GET reports/{id} { processingStatus, reportDocumentId? }; GET documents/{id} { url,
 *   compressionAlgorithm? }. The document link is presigned for another host and takes no token.
 * - Amazon Ads (amazon_ads): the same LWA grants; GET v2/profiles; PUT sp/campaigns (v3).
 */
export function lwaToken(app: MockApp, scenarios: ScenarioStore, provider: MockProvider) {
  app.post(`/${provider}/auth/o2/token`, (request, reply) => {
    const body = form(request.body);
    if (body.get('client_id') === null || body.get('client_secret') === null) {
      return reply.code(401).send({ error: 'invalid_client' });
    }
    const grant = body.get('grant_type');
    const account = grant === 'refresh_token' ? body.get('refresh_token') : body.get('code');
    if (account === null || (grant !== 'refresh_token' && grant !== 'authorization_code')) {
      return reply.code(400).send({ error: 'unsupported_grant_type' });
    }
    if (
      grant === 'refresh_token' &&
      (scenarios.take(provider, account, 'invalid_grant') ||
        scenarios.on(provider, account, 'revoked'))
    ) {
      return reply.code(400).send({
        error: 'invalid_grant',
        error_description: 'The request has an invalid grant parameter',
      });
    }
    return {
      access_token: accessToken(provider, account),
      token_type: 'bearer',
      expires_in: 3600,
      refresh_token: account,
    };
  });
}

/** The account of an SP-API call, or undefined when a refusal was sent. */
function spApiAccount(
  scenarios: ScenarioStore,
  request: FastifyRequest,
  reply: FastifyReply,
  rate: string,
): string | undefined {
  const token = request.headers['x-amz-access-token'];
  const account = accountOf('amazon', typeof token === 'string' ? token : undefined);
  if (account === undefined || scenarios.on('amazon', account, 'revoked')) {
    void reply.code(403).send({
      errors: [{ code: 'Unauthorized', message: 'Access to requested resource is denied.' }],
    });
    return undefined;
  }
  if (scenarios.take('amazon', account, 'rate_limit_storm')) {
    void reply
      .code(429)
      .header('x-amzn-RateLimit-Limit', rate)
      .send({
        errors: [
          { code: 'QuotaExceeded', message: 'You exceeded your quota for the requested resource.' },
        ],
      });
    return undefined;
  }
  return account;
}

const UK = 'A1F83G8C2ARO7P';
const gbp = (amount: string) => ({ amount, currencyCode: 'GBP' });

/** Amazon ships this one (FBA): its buyer-like fields must never get past the parser (INV-9). */
const MOCK_FBA_ORDER = {
  id: 'MOCK-2001',
  placedAt: '2026-11-20T12:30:00.000Z',
  updatedAt: '2026-11-20T13:00:00.000Z',
  sku: 'MOCK-SKU-1-FBA',
  quantity: 1,
  lineTotal: '12.00',
  shipping: '0.00',
  buyer: 'PIIMARK-buyer-2001',
} as const;

interface MockOrder {
  id: string;
  placedAt: string;
  updatedAt: string;
  sku: string;
  quantity: number;
  lineTotal: string;
  shipping: string;
  buyer: string;
}

/** A searchOrders order, VAT-inclusive as UK sellers see it. */
function searchOrder(o: MockOrder, fba: boolean) {
  const total = mockOrderTotal(o);
  return {
    orderId: o.id,
    createdTime: o.placedAt,
    lastUpdatedTime: o.updatedAt,
    salesChannel: { channelName: 'AMAZON', marketplaceId: UK },
    buyer: { buyerName: o.buyer, buyerEmail: `${o.buyer}@marketplace.amazon.co.uk` },
    recipient: {
      deliveryAddress: {
        name: o.buyer,
        addressLine1: 'PIIMARK-1 Mock Street',
        city: 'Testville',
        postalCode: 'TE1 1ST',
        countryCode: 'GB',
        phone: 'PIIMARK-07000000000',
      },
    },
    proceeds: { grandTotal: gbp(total) },
    fulfillment: {
      fulfillmentStatus: fba ? 'SHIPPED' : 'UNSHIPPED',
      fulfilledBy: fba ? 'AMAZON' : 'MERCHANT',
      shipByWindow: { latestDateTime: '2026-11-22T23:59:59.000Z' },
    },
    orderItems: [
      {
        orderItemId: `${o.id}-1`,
        quantityOrdered: o.quantity,
        product: { asin: `B0${o.sku}`, title: 'Mock item', sellerSku: o.sku },
        proceeds: {
          proceedsTotal: gbp(total),
          breakdowns: [
            { type: 'ITEM', subtotal: gbp(o.lineTotal) },
            { type: 'SHIPPING', subtotal: gbp(o.shipping) },
          ],
        },
      },
    ],
    ...(fba
      ? { packages: [{ shipTime: o.updatedAt, packageStatus: { status: 'IN_TRANSIT' } }] }
      : {}),
  };
}

/** The merchant listings report (GET_MERCHANT_LISTINGS_ALL_DATA), tab-separated. */
function listingsReport(): Buffer {
  const header = [
    'item-name',
    'listing-id',
    'seller-sku',
    'quantity',
    'asin1',
    'fulfillment-channel',
  ];
  const rows = MOCK_LISTINGS.map((l) =>
    [
      l.title,
      l.id,
      l.sku,
      // Amazon leaves the quantity of a listing it fulfils blank in this report.
      l.fba ? '' : String(l.quantity),
      `B0${l.id}`,
      l.fba ? 'AMAZON_EU' : 'DEFAULT',
    ].join('\t'),
  );
  return gzipSync([header.join('\t'), ...rows, ''].join('\n'));
}

export function amazonRoutes(app: MockApp, scenarios: ScenarioStore): void {
  lwaToken(app, scenarios, 'amazon');

  app.get('/amazon/sellers/v1/marketplaceParticipations', (request, reply) => {
    const account = spApiAccount(scenarios, request, reply, '0.016');
    if (account === undefined) return reply;
    const uk = !scenarios.on('amazon', account, 'no_uk_marketplace');
    return {
      payload: [
        {
          marketplace: { id: uk ? UK : 'A1PA6795UKMFR9', countryCode: uk ? 'GB' : 'DE' },
          participation: { isParticipating: true, hasSuspendedListings: false },
        },
      ],
    };
  });

  app.get<{
    Querystring: {
      lastUpdatedAfter?: string;
      paginationToken?: string;
      maxResultsPerPage?: string;
    };
  }>('/amazon/orders/2026-01-01/orders', (request, reply) => {
    if (spApiAccount(scenarios, request, reply, '0.0056') === undefined) return reply;
    const after = request.query.lastUpdatedAfter;
    const all = [
      ...MOCK_ORDERS.map((o) => searchOrder(o, false)),
      searchOrder(MOCK_FBA_ORDER, true),
    ].filter((o) => after === undefined || o.lastUpdatedTime >= after);
    const size = Math.min(100, Number(request.query.maxResultsPerPage ?? '100') || 100);
    const from = Number(request.query.paginationToken ?? '0') || 0;
    const orders = all.slice(from, from + size);
    const next = from + size < all.length ? String(from + size) : undefined;
    return { orders, ...(next === undefined ? {} : { pagination: { nextToken: next } }) };
  });

  // CAT-5: searchListingsItems. The first call reads one item to prove the token is the seller's.
  app.get<{ Params: { sellerId: string } }>(
    '/amazon/listings/2021-08-01/items/:sellerId',
    (request, reply) => {
      const account = spApiAccount(scenarios, request, reply, '5');
      if (account === undefined) return reply;
      if (scenarios.on('amazon', account, 'seller_mismatch')) {
        return reply.code(403).send({
          errors: [{ code: 'Unauthorized', message: 'Access to requested resource is denied.' }],
        });
      }
      return {
        numberOfResults: MOCK_LISTINGS.length,
        items: MOCK_LISTINGS.map((l) => ({
          sku: l.sku,
          summaries: [{ marketplaceId: UK, asin: `B0${l.id}`, itemName: l.title }],
          fulfillmentAvailability: [
            { fulfillmentChannelCode: l.fba ? 'AMAZON_EU' : 'DEFAULT', quantity: l.quantity },
          ],
        })),
      };
    },
  );

  app.patch<{ Params: { sellerId: string; sku: string } }>(
    '/amazon/listings/2021-08-01/items/:sellerId/:sku',
    (request, reply) => {
      if (spApiAccount(scenarios, request, reply, '5') === undefined) return reply;
      return {
        sku: request.params.sku,
        status: 'ACCEPTED',
        submissionId: 'mock-submission',
        issues: [],
      };
    },
  );

  // Reports: each one is still being built the first time it is asked about, then DONE.
  const reports = new Map<string, { account: string; asked: number }>();
  let made = 0;
  app.post('/amazon/reports/2021-06-30/reports', (request, reply) => {
    const account = spApiAccount(scenarios, request, reply, '0.0167');
    if (account === undefined) return reply;
    made += 1;
    const reportId = `MOCK-REPORT-${String(made)}`;
    reports.set(reportId, { account, asked: 0 });
    return reply.code(202).send({ reportId });
  });
  app.get<{ Params: { id: string } }>(
    '/amazon/reports/2021-06-30/reports/:id',
    (request, reply) => {
      const account = spApiAccount(scenarios, request, reply, '2');
      if (account === undefined) return reply;
      const report = reports.get(request.params.id);
      if (report?.account !== account) {
        return reply.code(404).send({ errors: [{ code: 'NotFound', message: 'Not found' }] });
      }
      report.asked += 1;
      const base = { reportId: request.params.id, reportType: 'GET_MERCHANT_LISTINGS_ALL_DATA' };
      if (scenarios.on('amazon', account, 'report_fatal')) {
        return { ...base, processingStatus: 'FATAL', reportDocumentId: `DOC-${request.params.id}` };
      }
      if (report.asked === 1) return { ...base, processingStatus: 'IN_PROGRESS' };
      return { ...base, processingStatus: 'DONE', reportDocumentId: `DOC-${request.params.id}` };
    },
  );
  app.get<{ Params: { id: string } }>(
    '/amazon/reports/2021-06-30/documents/:id',
    (request, reply) => {
      if (spApiAccount(scenarios, request, reply, '0.0167') === undefined) return reply;
      const host = request.headers.host ?? '127.0.0.1';
      return {
        reportDocumentId: request.params.id,
        url: `http://${host}/amazon/_documents/${encodeURIComponent(request.params.id)}`,
        compressionAlgorithm: 'GZIP',
      };
    },
  );
  // Amazon's presigned document host: the link is the permission, and an access token is refused.
  app.get('/amazon/_documents/:id', (request, reply) => {
    if (request.headers['x-amz-access-token'] !== undefined) {
      return reply.code(400).send('<Error><Code>InvalidArgument</Code></Error>');
    }
    return reply
      .header('content-type', 'text/tab-separated-values; charset=UTF-8')
      .send(listingsReport());
  });
}

export function adsRoutes(app: MockApp, scenarios: ScenarioStore): void {
  lwaToken(app, scenarios, 'amazon_ads');
  const account = (authorization: string | undefined, reply: FastifyReply) => {
    const found = accountOf('amazon_ads', authorization?.replace(/^Bearer /, ''));
    if (found === undefined || scenarios.on('amazon_ads', found, 'revoked')) {
      void reply.code(401).send({ code: 'UNAUTHORIZED', details: 'Not authorized' });
      return undefined;
    }
    if (scenarios.take('amazon_ads', found, 'rate_limit_storm')) {
      void reply.code(429).header('retry-after', '1').send({ code: 'THROTTLED' });
      return undefined;
    }
    return found;
  };
  app.get('/amazon_ads/v2/profiles', (request, reply) => {
    if (account(request.headers.authorization, reply) === undefined) return reply;
    return [
      {
        profileId: 1234567890,
        countryCode: 'UK',
        currencyCode: 'GBP',
        accountInfo: { type: 'seller' },
      },
    ];
  });
  app.put<{ Body: { campaigns?: { campaignId?: string }[] } }>(
    '/amazon_ads/sp/campaigns',
    (request, reply) => {
      if (account(request.headers.authorization, reply) === undefined) return reply;
      const success = (request.body.campaigns ?? []).map((c, index) => ({
        campaignId: c.campaignId ?? '',
        index,
      }));
      return { campaigns: { success, error: [] } };
    },
  );
}
