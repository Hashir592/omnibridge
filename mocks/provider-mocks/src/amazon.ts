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
  type Scenario,
} from './scenarios.ts';
import { amazonFinanceRoutes } from './finances.ts';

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
 * - Orders v0 confirmShipment: POST orders/v0/orders/{orderId}/shipmentConfirmation
 *   { marketplaceId, packageDetail: { packageReferenceId, carrierCode, trackingNumber, shipDate,
 *   orderItems: [{ orderItemId, quantity }] } } answers 204. Orders 2026-01-01 getOrder:
 *   GET orders/2026-01-01/orders/{orderId}?includedData=PACKAGES { order: { orderId, packages[] } }.
 *   lost_answer: the confirmation is kept and the answer is a 502, as a lost answer would be.
 * - Solicitations v1: GET solicitations/v1/orders/{orderId} { _links: { actions: [{ href, name }] } };
 *   POST .../solicitations/productReviewAndSellerFeedback answers 201 {}. lost_answer: the request
 *   is taken and the answer is a 502.
 * - Feeds 2021-06-30: POST documents { contentType } answers 201 { feedDocumentId, url }; the
 *   contents go by PUT to that presigned link; POST feeds { feedType, marketplaceIds,
 *   inputFeedDocumentId } answers 202 { feedId }; GET feeds/{id} { processingStatus,
 *   resultFeedDocumentId? }; GET documents/{id} { url, compressionAlgorithm? }.
 * - JSON_LISTINGS_FEED and its processing report (version 2.0): messages { messageId, sku,
 *   operationType, productType, patches }; the report's issues { messageId, code, severity }.
 * - Amazon Ads (amazon_ads): the same LWA grants; GET v2/profiles; PUT sp/campaigns (v3).
 *
 * A SKU starting MOCK-BAD is refused, by a patch and in a feed, as Amazon refuses a SKU it does not
 * hold for the seller.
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

/** GET_V2_SELLER_PERFORMANCE_REPORT, in the shape of Amazon's published schema. */
function healthReport(atRisk: boolean): Buffer {
  const range = (daysAgo: number, until: number) => {
    const day = (n: number) =>
      new Date(Date.now() - n * 86_400_000).toISOString().replace(/T.*/, 'T00:00Z');
    return { reportingDateRange: { reportingDateFrom: day(daysAgo), reportingDateTo: day(until) } };
  };
  const violations = { ...range(180, 1), defectsCount: 0, status: 'GOOD', targetValue: 0 };
  const defects = (orderCount: number, count: number) => ({
    ...range(77, 17),
    orderCount,
    orderWithDefects: { count, status: 'GOOD' },
    rate: count / orderCount,
  });
  const late = atRisk ? 23 : 6;
  return gzipSync(
    JSON.stringify({
      accountStatuses: [{ marketplaceId: UK, status: atRisk ? 'AT_RISK' : 'NORMAL' }],
      performanceMetrics: [
        {
          marketplaceId: UK,
          lateShipmentRate: {
            ...range(31, 1),
            orderCount: 500,
            lateShipmentCount: late,
            rate: late / 500,
            targetValue: 0.04,
          },
          orderDefectRate: { mfn: defects(480, 2), afn: defects(320, 1) },
          validTrackingRate: { ...range(31, 1), shipmentCount: 490, rate: 0.9857 },
          preFulfillmentCancellationRate: { ...range(8, 1), orderCount: 120, rate: 0.0083 },
          accountHealthRating: { ahrStatus: atRisk ? 'WARNED' : 'GREAT', ...range(180, 1) },
          listingPolicyViolations: violations,
          productAuthenticityCustomerComplaints: violations,
          productConditionCustomerComplaints: violations,
          productSafetyCustomerComplaints: violations,
          receivedIntellectualPropertyComplaints: violations,
          restrictedProductPolicyViolations: violations,
          suspectedIntellectualPropertyViolations: violations,
          foodAndProductSafetyIssues: violations,
          otherPolicyViolations: violations,
        },
      ],
    }),
  );
}

/** GET_SELLER_FEEDBACK_DATA: 1 to 3 stars only, as Amazon documents it. */
function feedbackReport(): Buffer {
  const day = (n: number) => {
    const [y = '', m = '', d = ''] = new Date(Date.now() - n * 86_400_000)
      .toISOString()
      .slice(0, 10)
      .split('-');
    return `${d}/${m}/${y.slice(2)}`;
  };
  const row = (daysAgo: number, stars: number, comment: string, order: number) =>
    [
      day(daysAgo),
      String(stars),
      comment,
      '',
      `026-0000000-${String(order).padStart(7, '0')}`,
      'PIIMARK-rater@example.test',
    ].join('\t');
  return gzipSync(
    [
      ['Date', 'Rating', 'Comments', 'Your Response', 'Order ID', 'Rater Email'].join('\t'),
      row(2, 3, 'Arrived a day late', 1),
      row(40, 1, 'Wrong colour, write to PIIMARK-me@example.test', 2),
      row(200, 2, '', 3),
      '',
    ].join('\n'),
  );
}

/** GET_FLAT_FILE_RETURNS_DATA_BY_RETURN_DATE: one with an A-to-z claim when `claimed`. */
function returnsReport(claimed: boolean): Buffer {
  const names = [
    'Jan',
    'Feb',
    'Mar',
    'Apr',
    'May',
    'Jun',
    'Jul',
    'Aug',
    'Sep',
    'Oct',
    'Nov',
    'Dec',
  ];
  const day = (n: number) => {
    const at = new Date(Date.now() - n * 86_400_000);
    const d = String(at.getUTCDate()).padStart(2, '0');
    return `${d}-${names[at.getUTCMonth()] ?? ''}-${String(at.getUTCFullYear())}`;
  };
  const columns = [
    'Order ID',
    'Order date',
    'Return request date',
    'Return request status',
    'Amazon RMA ID',
    'Currency code',
    'Tracking ID',
    'A-to-Z Claim',
    'Merchant SKU',
    'Item Name',
    'Return quantity',
    'Return Reason',
    'Resolution',
    'Refunded Amount',
  ];
  const row = (order: number, ago: number, status: string, claim: string, amount: string) =>
    [
      `026-0000000-${String(order).padStart(7, '0')}`,
      day(ago + 9),
      day(ago),
      status,
      `MOCK-RMA-${String(order)}`,
      'GBP',
      'PIIMARK-tracking',
      claim,
      'MOCK-SKU-1',
      'Mock item',
      '1',
      'CR-UNWANTED_ITEM',
      'StandardRefund',
      amount,
    ].join('\t');
  return gzipSync(
    [
      columns.join('\t'),
      row(1, 3, 'Approved', claimed ? 'Y' : 'N', ''),
      row(2, 30, 'Completed', 'N', '12.00'),
      '',
    ].join('\n'),
  );
}

const refusedSku = (sku: string) => sku.startsWith('MOCK-BAD');

/** The processing report of a JSON_LISTINGS_FEED: an error for each message it refused. */
function feedResult(feedId: string, feed: { messages?: { messageId?: number; sku?: string }[] }) {
  const messages = feed.messages ?? [];
  const issues = messages
    .filter((m) => refusedSku(m.sku ?? ''))
    .map((m) => ({
      messageId: m.messageId,
      code: '4000001',
      severity: 'ERROR',
      message: 'SKU not found',
    }));
  return gzipSync(
    JSON.stringify({
      header: { sellerId: 'A1MOCKSELLER01', version: '2.0', feedId },
      issues,
      summary: {
        errors: issues.length,
        warnings: 0,
        messagesProcessed: messages.length,
        messagesAccepted: messages.length - issues.length,
        messagesInvalid: issues.length,
      },
    }),
  );
}

export function amazonRoutes(app: MockApp, scenarios: ScenarioStore): void {
  lwaToken(app, scenarios, 'amazon');
  amazonFinanceRoutes(app, (request, reply, rate) => spApiAccount(scenarios, request, reply, rate));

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

  // TRK-1: shipment confirmations kept per seller and order, as getOrder's packages.
  const shipped = new Map<string, { packageReferenceId: string; trackingNumber: string }[]>();
  app.post<{
    Params: { orderId: string };
    Body: {
      marketplaceId?: string;
      packageDetail?: {
        packageReferenceId?: string;
        carrierCode?: string;
        trackingNumber?: string;
        shipDate?: string;
        orderItems?: { orderItemId?: string; quantity?: number }[];
      };
    };
  }>('/amazon/orders/v0/orders/:orderId/shipmentConfirmation', (request, reply) => {
    const account = spApiAccount(scenarios, request, reply, '2');
    if (account === undefined) return reply;
    const p = request.body.packageDetail;
    if (
      request.body.marketplaceId !== UK ||
      p?.trackingNumber === undefined ||
      p.packageReferenceId === undefined ||
      !/^[1-9][0-9]*$/.test(p.packageReferenceId) ||
      p.carrierCode === undefined ||
      p.shipDate === undefined ||
      (p.orderItems ?? []).length === 0
    ) {
      return reply.code(400).send({ errors: [{ code: 'InvalidInput', message: 'Invalid' }] });
    }
    const key = `${account}:${request.params.orderId}`;
    shipped.set(key, [
      ...(shipped.get(key) ?? []),
      { packageReferenceId: p.packageReferenceId, trackingNumber: p.trackingNumber },
    ]);
    if (scenarios.take('amazon', account, 'lost_answer')) {
      return reply.code(502).send({ errors: [{ code: 'InternalFailure', message: 'Lost' }] });
    }
    return reply.code(204).send();
  });
  app.get<{ Params: { orderId: string } }>(
    '/amazon/orders/2026-01-01/orders/:orderId',
    (request, reply) => {
      const account = spApiAccount(scenarios, request, reply, '0.5');
      if (account === undefined) return reply;
      const packages = shipped.get(`${account}:${request.params.orderId}`) ?? [];
      return {
        order: {
          orderId: request.params.orderId,
          packages: packages.map((p) => ({
            ...p,
            carrier: 'Evri',
            packageStatus: { status: 'SHIPPED' },
          })),
        },
      };
    },
  );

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
      if (refusedSku(request.params.sku)) {
        return {
          sku: request.params.sku,
          status: 'INVALID',
          submissionId: 'mock-submission',
          issues: [{ code: '4000001', message: 'SKU not found', severity: 'ERROR' }],
        };
      }
      return {
        sku: request.params.sku,
        status: 'ACCEPTED',
        submissionId: 'mock-submission',
        issues: [],
      };
    },
  );

  // Reports: each one is still being built the first time it is asked about, then DONE.
  const reports = new Map<string, { account: string; asked: number; type: string }>();
  let made = 0;
  app.post<{ Body: { reportType?: string } }>(
    '/amazon/reports/2021-06-30/reports',
    (request, reply) => {
      const account = spApiAccount(scenarios, request, reply, '0.0167');
      if (account === undefined) return reply;
      made += 1;
      const reportId = `MOCK-REPORT-${String(made)}`;
      reports.set(reportId, { account, asked: 0, type: request.body.reportType ?? '' });
      return reply.code(202).send({ reportId });
    },
  );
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
      const base = { reportId: request.params.id, reportType: report.type };
      if (scenarios.on('amazon', account, 'report_cancelled')) {
        return { ...base, processingStatus: 'CANCELLED' };
      }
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
  // CS-5: an order may be asked about once; Amazon then no longer offers it.
  const asked = new Set<string>();
  app.get<{ Params: { orderId: string } }>(
    '/amazon/solicitations/v1/orders/:orderId',
    (request, reply) => {
      const account = spApiAccount(scenarios, request, reply, '1');
      if (account === undefined) return reply;
      if (scenarios.on('amazon', account, 'solicitations_refused')) {
        return reply.code(403).send({ errors: [{ code: 'Unauthorized', message: 'Denied' }] });
      }
      const { orderId } = request.params;
      const self = `/solicitations/v1/orders/${orderId}`;
      const open =
        !asked.has(`${account}:${orderId}`) &&
        !scenarios.on('amazon', account, 'review_not_eligible');
      const name = 'productReviewAndSellerFeedback';
      const actions = open ? [{ href: `${self}/solicitations/${name}`, name }] : [];
      return { _links: { self: { href: self }, actions }, _embedded: { actions: [] } };
    },
  );
  app.post<{ Params: { orderId: string } }>(
    '/amazon/solicitations/v1/orders/:orderId/solicitations/productReviewAndSellerFeedback',
    (request, reply) => {
      const account = spApiAccount(scenarios, request, reply, '1');
      if (account === undefined) return reply;
      if (scenarios.take('amazon', account, 'review_rejected')) {
        return reply.code(400).send({ errors: [{ code: 'InvalidInput', message: 'Invalid' }] });
      }
      asked.add(`${account}:${request.params.orderId}`);
      if (scenarios.take('amazon', account, 'lost_answer')) {
        return reply.code(502).send({ errors: [{ code: 'InternalFailure', message: 'Lost' }] });
      }
      return reply.code(201).send({});
    },
  );

  // Feeds: a document is uploaded to its presigned link, then a feed is made from it. Each feed is
  // still being processed the first time it is asked about, then DONE with its processing report.
  const uploads = new Map<string, { account: string; body: unknown }>();
  const feeds = new Map<string, { account: string; asked: number; body: unknown }>();
  let documents = 0;
  app.post('/amazon/feeds/2021-06-30/documents', (request, reply) => {
    const account = spApiAccount(scenarios, request, reply, '0.5');
    if (account === undefined) return reply;
    documents += 1;
    const id = `MOCK-FEED-DOC-${String(documents)}`;
    uploads.set(id, { account, body: undefined });
    const host = request.headers.host ?? '127.0.0.1';
    return reply.code(201).send({
      feedDocumentId: id,
      url: `http://${host}/amazon/_uploads/${encodeURIComponent(id)}`,
    });
  });
  app.put<{ Params: { id: string } }>('/amazon/_uploads/:id', (request, reply) => {
    const upload = uploads.get(request.params.id);
    if (request.headers['x-amz-access-token'] !== undefined || upload === undefined) {
      return reply.code(400).send('<Error><Code>InvalidArgument</Code></Error>');
    }
    upload.body = request.body;
    return reply.code(200).send('');
  });
  app.post<{ Body: { feedType?: string; inputFeedDocumentId?: string } }>(
    '/amazon/feeds/2021-06-30/feeds',
    (request, reply) => {
      const account = spApiAccount(scenarios, request, reply, '0.0083');
      if (account === undefined) return reply;
      const upload = uploads.get(request.body.inputFeedDocumentId ?? '');
      if (
        upload?.account !== account ||
        upload.body === undefined ||
        request.body.feedType !== 'JSON_LISTINGS_FEED'
      ) {
        return reply.code(400).send({ errors: [{ code: 'InvalidInput', message: 'Invalid' }] });
      }
      const feedId = `MOCK-FEED-${String(feeds.size + 1)}`;
      feeds.set(feedId, { account, asked: 0, body: upload.body });
      return reply.code(202).send({ feedId });
    },
  );
  app.get<{ Params: { id: string } }>('/amazon/feeds/2021-06-30/feeds/:id', (request, reply) => {
    const account = spApiAccount(scenarios, request, reply, '2');
    if (account === undefined) return reply;
    const feed = feeds.get(request.params.id);
    if (feed?.account !== account) {
      return reply.code(404).send({ errors: [{ code: 'NotFound', message: 'Not found' }] });
    }
    feed.asked += 1;
    const base = { feedId: request.params.id, feedType: 'JSON_LISTINGS_FEED' };
    if (scenarios.on('amazon', account, 'feed_fatal'))
      return { ...base, processingStatus: 'FATAL' };
    if (feed.asked === 1) return { ...base, processingStatus: 'IN_PROGRESS' };
    return {
      ...base,
      processingStatus: 'DONE',
      resultFeedDocumentId: `RESULT-${request.params.id}`,
    };
  });
  app.get<{ Params: { id: string } }>(
    '/amazon/feeds/2021-06-30/documents/:id',
    (request, reply) => {
      if (spApiAccount(scenarios, request, reply, '0.0222') === undefined) return reply;
      const host = request.headers.host ?? '127.0.0.1';
      return {
        feedDocumentId: request.params.id,
        url: `http://${host}/amazon/_feed_results/${encodeURIComponent(request.params.id)}`,
        compressionAlgorithm: 'GZIP',
      };
    },
  );
  app.get<{ Params: { id: string } }>('/amazon/_feed_results/:id', (request, reply) => {
    const feedId = request.params.id.replace(/^RESULT-/, '');
    const feed = feeds.get(feedId);
    if (request.headers['x-amz-access-token'] !== undefined || feed === undefined) {
      return reply.code(400).send('<Error><Code>InvalidArgument</Code></Error>');
    }
    return reply
      .header('content-type', 'application/json')
      .send(feedResult(feedId, feed.body as { messages?: { messageId?: number; sku?: string }[] }));
  });

  // Amazon's presigned document host: the link is the permission, and an access token is refused.
  app.get<{ Params: { id: string } }>('/amazon/_documents/:id', (request, reply) => {
    if (request.headers['x-amz-access-token'] !== undefined) {
      return reply.code(400).send('<Error><Code>InvalidArgument</Code></Error>');
    }
    const report = reports.get(request.params.id.replace(/^DOC-/, ''));
    const on = (scenario: Scenario) =>
      report !== undefined && scenarios.on('amazon', report.account, scenario);
    if (report?.type !== 'GET_MERCHANT_LISTINGS_ALL_DATA' && on('report_changed_format')) {
      return reply.header('content-type', 'text/plain').send(gzipSync('PIIMARK-new\tformat\n1\t2'));
    }
    if (report?.type === 'GET_V2_SELLER_PERFORMANCE_REPORT') {
      return reply
        .header('content-type', 'application/json')
        .send(healthReport(on('health_at_risk')));
    }
    return reply
      .header('content-type', 'text/tab-separated-values; charset=UTF-8')
      .send(
        report?.type === 'GET_SELLER_FEEDBACK_DATA'
          ? feedbackReport()
          : report?.type === 'GET_FLAT_FILE_RETURNS_DATA_BY_RETURN_DATE'
            ? returnsReport(on('atoz_claim'))
            : listingsReport(),
      );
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
