import { createHash } from 'node:crypto';
import { EBAY_SDK_SAMPLE } from '@omnibridge/provider-ebay/testing';
import { ebayMessageRoutes, MOCK_SELLER } from './ebay-messages.ts';
import { ebayFinanceRoutes } from './finances.ts';
import { ebayFeedbackMock, ebayStandardsMock } from './ebay-service.ts';
import {
  accessToken,
  accountOf,
  form,
  MOCK_LISTINGS,
  MOCK_ORDERS,
  mockOrderTotal,
  type MockApp,
  type ScenarioStore,
} from './scenarios.ts';

/** An eBay amount: a decimal string and its currency (always GBP here). */
const gbp = (value: string) => ({ value, currency: 'GBP' });

/*
 * eBay, from the official REST docs (developer.ebay.com):
 * - OAuth token: identity/v1/oauth2/token, grants client_credentials, authorization_code and
 *   refresh_token; errors are { error, error_description } (invalid_grant for a revoked token).
 * - Sell Fulfillment v1 getOrders: GET sell/fulfillment/v1/order?filter=lastmodifieddate:[from..]
 *   with limit and offset; { href, total, limit, offset, next?, orders[] }.
 * - Sell Inventory v1 bulkUpdatePriceQuantity: POST sell/inventory/v1/bulk_update_price_quantity,
 *   { requests: [{ sku, shipToLocationAvailability: { quantity } }] } -> { responses[] }.
 * - Commerce Identity v1 getUser: GET commerce/identity/v1/user/ on apiz; { userId, username, … }.
 * - Commerce Notification v1 getPublicKey (T-0602), served with eBay's SDK sample key.
 * - Rate limits: HTTP 429 with errorId 2001 when a daily call limit is spent.
 */
const APP_TOKEN = 'mock-ebay-application-token';
/**
 * eBay's carrier codes for the UK carriers, from the Trading XSD's ShippingCarrierCodeType (version
 * 1489); eBay's live list is GeteBayDetails' ShippingCarrierDetails.
 */
const EBAY_CARRIERS: readonly string[] = ['Hermes', 'DPD', 'RoyalMail', 'Yodel'];
const PAGE = 2;

export function ebayRoutes(app: MockApp, scenarios: ScenarioStore): void {
  /** Shipping fulfilments made (TRK-1): each gets its own id, kept per order. */
  let fulfilments = 0;
  const stored = new Map<string, Record<string, unknown>[]>();
  app.post('/ebay/identity/v1/oauth2/token', (request, reply) => {
    if (!(request.headers.authorization ?? '').startsWith('Basic ')) {
      return reply.code(401).send({ error: 'invalid_client' });
    }
    const body = form(request.body);
    const grant = body.get('grant_type');
    if (grant === 'client_credentials') {
      return { access_token: APP_TOKEN, expires_in: 7200, token_type: 'Bearer' };
    }
    const account = grant === 'refresh_token' ? body.get('refresh_token') : body.get('code');
    if (account === null || (grant !== 'refresh_token' && grant !== 'authorization_code')) {
      return reply.code(400).send({ error: 'unsupported_grant_type' });
    }
    if (
      grant === 'refresh_token' &&
      (scenarios.take('ebay', account, 'invalid_grant') || scenarios.on('ebay', account, 'revoked'))
    ) {
      return reply.code(400).send({
        error: 'invalid_grant',
        error_description: 'the provided authorization refresh token is invalid',
      });
    }
    return {
      access_token: accessToken('ebay', account),
      expires_in: 7200,
      token_type: 'User Access Token',
      ...(grant === 'authorization_code'
        ? { refresh_token: account, refresh_token_expires_in: 47_304_000 }
        : {}),
    };
  });

  /** The account of a user call, or a reply already sent for a refused one. */
  const callAccount = (
    authorization: string | undefined,
    reply: { code: (n: number) => { send: (b: unknown) => unknown } },
  ): string | undefined => {
    const account = accountOf('ebay', authorization?.replace(/^Bearer /, ''));
    if (account === undefined || scenarios.on('ebay', account, 'revoked')) {
      reply.code(401).send({
        errors: [
          { errorId: 1001, domain: 'OAuth', category: 'REQUEST', message: 'Invalid access token' },
        ],
      });
      return undefined;
    }
    if (scenarios.take('ebay', account, 'ebay_cap_exhausted')) {
      reply.code(429).send({
        errors: [
          { errorId: 2001, domain: 'ACCESS', category: 'REQUEST', message: 'Too many requests' },
        ],
      });
      return undefined;
    }
    if (scenarios.take('ebay', account, 'rate_limit_storm')) {
      reply.code(429).send({
        errors: [
          { errorId: 2001, domain: 'ACCESS', category: 'REQUEST', message: 'Too many requests' },
        ],
      });
      return undefined;
    }
    return account;
  };
  // The shop is the refresh token up to its `#`, so `shop#1` and `shop#2` are two sign-ins of one.
  app.get('/ebay/commerce/identity/v1/user/', (request, reply) => {
    const account = callAccount(request.headers.authorization, reply);
    if (account === undefined) return reply;
    const userId = createHash('sha256')
      .update(account.split('#')[0] ?? '')
      .digest('base64url')
      .slice(0, 12);
    return {
      ...(scenarios.take('ebay', account, 'report_changed_format') ? { id: userId } : { userId }),
      username: MOCK_SELLER,
      accountType: 'BUSINESS',
      registrationMarketplaceId: 'EBAY_GB',
      status: 'CONFIRMED',
    };
  });
  ebayMessageRoutes(app, scenarios, callAccount);
  ebayStandardsMock(app, scenarios, callAccount);
  ebayFinanceRoutes(app, APP_TOKEN, callAccount);

  app.get<{ Querystring: { filter?: string; limit?: string; offset?: string } }>(
    '/ebay/sell/fulfillment/v1/order',
    (request, reply) => {
      if (callAccount(request.headers.authorization, reply) === undefined) return reply;
      const from = /lastmodifieddate:\[([^\].]+\.\d{3}Z)\.\./.exec(request.query.filter ?? '')?.[1];
      const offset = Number(request.query.offset ?? '0');
      const limit = Math.min(Number(request.query.limit ?? String(PAGE)), PAGE);
      const all = MOCK_ORDERS.filter((o) => from === undefined || o.updatedAt >= from);
      const page = all.slice(offset, offset + limit);
      return {
        href: 'mock',
        total: all.length,
        limit,
        offset,
        ...(offset + limit < all.length ? { next: `mock?offset=${String(offset + limit)}` } : {}),
        orders: page.map((o) => ({
          orderId: o.id,
          legacyOrderId: o.id,
          creationDate: o.placedAt,
          lastModifiedDate: o.updatedAt,
          orderFulfillmentStatus: 'NOT_STARTED',
          orderPaymentStatus: 'PAID',
          cancelStatus: { cancelState: 'NONE_REQUESTED' },
          buyer: { username: o.buyer },
          pricingSummary: {
            priceSubtotal: gbp(o.lineTotal),
            deliveryCost: gbp(o.shipping),
            total: gbp(mockOrderTotal(o)),
          },
          paymentSummary: { payments: [{ paymentDate: o.placedAt }], refunds: [] },
          fulfillmentStartInstructions: [
            {
              shippingStep: {
                shippingServiceCode: 'UK_RoyalMailSecondClassStandard',
                shipTo: {
                  fullName: 'PIIMARK-Buyer Name',
                  email: `${o.buyer}@example.test`,
                  primaryPhone: { phoneNumber: '07700900123' },
                  contactAddress: {
                    addressLine1: 'PIIMARK-1 Mock Street',
                    city: 'Testville',
                    postalCode: 'TE1 1ST',
                    countryCode: 'GB',
                  },
                },
              },
            },
          ],
          lineItems: [
            {
              lineItemId: `${o.id}-1`,
              sku: o.sku,
              quantity: o.quantity,
              title: 'Mock item',
              lineItemCost: gbp(o.lineTotal),
            },
          ],
        })),
      };
    },
  );

  // CAT-5: the Inventory API's items (no FBA on eBay).
  app.get<{ Querystring: { limit?: string; offset?: string } }>(
    '/ebay/sell/inventory/v1/inventory_item',
    (request, reply) => {
      if (callAccount(request.headers.authorization, reply) === undefined) return reply;
      const all = MOCK_LISTINGS.filter((l) => !l.fba);
      // eBay's spec: `offset` here is the page number (0 is the first page), not a record count.
      const pageNo = Number(request.query.offset ?? '0');
      const limit = Math.min(Number(request.query.limit ?? String(PAGE)), PAGE);
      const page = all.slice(pageNo * limit, (pageNo + 1) * limit);
      return {
        total: all.length,
        size: page.length,
        limit,
        offset: pageNo,
        ...((pageNo + 1) * limit < all.length
          ? { next: `mock?limit=${String(limit)}&offset=${String(pageNo + 1)}` }
          : {}),
        inventoryItems: page.map((l) => ({
          sku: l.sku,
          locale: 'en_GB',
          product: { title: l.title },
          availability: { shipToLocationAvailability: { quantity: l.quantity } },
        })),
      };
    },
  );

  app.post<{ Body: { requests?: { sku?: string }[] } }>(
    '/ebay/sell/inventory/v1/bulk_update_price_quantity',
    (request, reply) => {
      if (callAccount(request.headers.authorization, reply) === undefined) return reply;
      // eBay's spec: up to 25 inventory items per call.
      if ((request.body.requests ?? []).length > 25) {
        return reply.code(400).send({ errors: [{ errorId: 25001, message: 'Too many requests' }] });
      }
      return {
        responses: (request.body.requests ?? []).map((r) => ({
          statusCode: 200,
          sku: r.sku ?? '',
        })),
      };
    },
  );

  // T-1202 (TRK-1): createShippingFulfillment. 201 with the new fulfilment's Location.
  app.post<{
    Params: { orderId: string };
    Body: {
      lineItems?: unknown[];
      trackingNumber?: string;
      shippingCarrierCode?: string;
      shippedDate?: string;
    };
  }>('/ebay/sell/fulfillment/v1/order/:orderId/shipping_fulfillment', (request, reply) => {
    const account = callAccount(request.headers.authorization, reply);
    if (account === undefined) return reply;
    const b = request.body;
    if (
      !Array.isArray(b.lineItems) ||
      typeof b.trackingNumber !== 'string' ||
      (b.shippingCarrierCode !== undefined && !EBAY_CARRIERS.includes(b.shippingCarrierCode))
    ) {
      return reply.code(400).send({ errors: [{ errorId: 32100, message: 'Invalid request' }] });
    }
    const id = `MOCK-FUL-${String((fulfilments += 1)).padStart(6, '0')}`;
    const held = stored.get(request.params.orderId) ?? [];
    held.push({
      fulfillmentId: id,
      shipmentTrackingNumber: b.trackingNumber,
      shippingCarrierCode: b.shippingCarrierCode,
      shippedDate: b.shippedDate,
      lineItems: b.lineItems,
    });
    stored.set(request.params.orderId, held);
    // eBay stored it, but the answer never arrives (ADR-090 2).
    if (scenarios.take('ebay', account, 'lost_answer')) return reply.code(502).send({});
    return reply
      .code(201)
      .header(
        'location',
        `${request.protocol}://${request.hostname}/ebay/sell/fulfillment/v1/order/${request.params.orderId}/shipping_fulfillment/${id}`,
      )
      .send();
  });

  // ADR-090 (2): getShippingFulfillments, { fulfillments[], total }, as eBay's spec.
  app.get<{ Params: { orderId: string } }>(
    '/ebay/sell/fulfillment/v1/order/:orderId/shipping_fulfillment',
    (request, reply) => {
      if (callAccount(request.headers.authorization, reply) === undefined) return reply;
      const held = stored.get(request.params.orderId) ?? [];
      return { fulfillments: held, total: held.length };
    },
  );

  // EBAY-6, EBAY-7: the Trading API, from the Trading XSD (v1489): one URL, the call named in
  // X-EBAY-API-CALL-NAME, the seller's OAuth token in X-EBAY-API-IAF-TOKEN, XML both ways.
  // GetMyeBaySelling's ActiveList pages every active listing (Inventory API ones included, with
  // the item ID that is their listing ID); ReviseInventoryStatus takes one to four items.
  const tradingItems = [
    ...MOCK_LISTINGS.filter((l) => !l.fba).map((l) => ({
      itemId: l.id,
      sku: l.sku,
      title: l.title,
      quantity: l.quantity,
      variations: [] as { sku: string; quantity: number }[],
    })),
    {
      itemId: '110000000201',
      sku: 'MOCK-LEGACY-1',
      title: 'Mock legacy tray',
      quantity: 3,
      variations: [],
    },
    {
      itemId: '110000000202',
      sku: '',
      title: 'Mock apron',
      quantity: 6,
      variations: [
        { sku: 'MOCK-VAR-S', quantity: 2 },
        { sku: 'MOCK-VAR-M', quantity: 4 },
      ],
    },
  ];
  const xmlText = (body: string, tag: string) => {
    const start = body.indexOf(`<${tag}>`);
    if (start < 0) return undefined;
    const end = body.indexOf(`</${tag}>`, start);
    return end < 0 ? undefined : body.slice(start + tag.length + 2, end);
  };
  /** Escapes a value for an element's text. */
  const esc = (v: string) =>
    v.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  /** One element: a leaf's value is escaped; children are elements already built here. */
  const leaf = (name: string, value: string) =>
    ['<', name, '>', esc(value), '</', name, '>'].join('');
  const node = (name: string, ...children: string[]) =>
    ['<', name, '>', ...children, '</', name, '>'].join('');
  const tradingReply = (call: string, ...inner: string[]) =>
    [
      '<?xml version="1.0" encoding="UTF-8"?>',
      ['<', esc(call), 'Response xmlns="urn:ebay:apis:eBLBaseComponents">'].join(''),
      leaf('Timestamp', new Date().toISOString()),
      ...inner,
      leaf('Version', '1489'),
      ['</', esc(call), 'Response>'].join(''),
    ].join('');
  const tradingError = (call: string, code: string, message: string) =>
    tradingReply(
      call,
      leaf('Ack', 'Failure'),
      node(
        'Errors',
        leaf('ShortMessage', message),
        leaf('ErrorCode', code),
        leaf('SeverityCode', 'Error'),
      ),
    );
  const feedback = ebayFeedbackMock(app, scenarios, {
    text: xmlText,
    leaf,
    node,
    reply: tradingReply,
    error: tradingError,
  });
  app.post<{ Body: string }>('/ebay/ws/api.dll', (request, reply) => {
    const call = String(request.headers['x-ebay-api-call-name'] ?? '');
    void reply.type('text/xml');
    const account = accountOf('ebay', String(request.headers['x-ebay-api-iaf-token'] ?? ''));
    if (account === undefined || scenarios.on('ebay', account, 'revoked')) {
      return tradingError(call, '21916984', 'Invalid IAF token.');
    }
    const body = typeof request.body === 'string' ? request.body : '';
    if (/<!DOCTYPE/i.test(body) || request.headers['x-ebay-api-siteid'] !== '3') {
      return reply.code(400).send(tradingError(call, '10012', 'Invalid value'));
    }
    if (call === 'GetMyeBaySelling') {
      const per = Math.min(Number(xmlText(body, 'EntriesPerPage') ?? '200'), PAGE);
      const pageNo = Number(xmlText(body, 'PageNumber') ?? '1');
      const pages = Math.ceil(tradingItems.length / per);
      const sold = node('SellingStatus', leaf('QuantitySold', '0'));
      const items = tradingItems
        .slice((pageNo - 1) * per, pageNo * per)
        .map((i) =>
          node(
            'Item',
            leaf('ItemID', i.itemId),
            i.sku === '' ? '' : leaf('SKU', i.sku),
            leaf('Title', i.title),
            leaf('Quantity', String(i.quantity)),
            leaf('QuantityAvailable', String(i.quantity)),
            sold,
            i.variations.length === 0
              ? ''
              : node(
                  'Variations',
                  ...i.variations.map((v) =>
                    node(
                      'Variation',
                      leaf('SKU', v.sku),
                      leaf('Quantity', String(v.quantity)),
                      sold,
                    ),
                  ),
                ),
          ),
        );
      return tradingReply(
        call,
        leaf('Ack', 'Success'),
        node(
          'ActiveList',
          node('ItemArray', ...items),
          node(
            'PaginationResult',
            leaf('TotalNumberOfPages', String(pages)),
            leaf('TotalNumberOfEntries', String(tradingItems.length)),
          ),
        ),
      );
    }
    if (call === 'ReviseInventoryStatus') {
      const statuses = [...body.matchAll(/<InventoryStatus>([\s\S]*?)<\/InventoryStatus>/g)].map(
        (m) => m[1] ?? '',
      );
      if (statuses.length < 1 || statuses.length > 4) {
        return tradingError(call, '21916596', 'Too many InventoryStatus containers');
      }
      const known = new Set(tradingItems.map((i) => i.itemId));
      const done = statuses.filter((x) => known.has(xmlText(x, 'ItemID') ?? ''));
      const errors = statuses
        .filter((x) => !known.has(xmlText(x, 'ItemID') ?? ''))
        .map(() =>
          node(
            'Errors',
            leaf('ShortMessage', 'Item not found'),
            leaf('ErrorCode', '21916750'),
            leaf('SeverityCode', 'Error'),
          ),
        );
      return tradingReply(
        call,
        leaf('Ack', errors.length === 0 ? 'Success' : 'Warning'),
        ...errors,
        ...done.map((x) =>
          node(
            'InventoryStatus',
            leaf('SKU', xmlText(x, 'SKU') ?? ''),
            leaf('ItemID', xmlText(x, 'ItemID') ?? ''),
            leaf('Quantity', xmlText(x, 'Quantity') ?? '0'),
          ),
        ),
      );
    }
    // T-1502: the seller's own account (no UserID): the username that tells our messages apart.
    if (call === 'GetUser') {
      return tradingReply(
        call,
        leaf('Ack', 'Success'),
        node('User', leaf('UserID', MOCK_SELLER), leaf('FeedbackScore', '120')),
      );
    }
    const answer = feedback(account, call, body);
    if (answer !== undefined) return reply.code(answer.code ?? 200).send(answer.xml);
    return reply.code(400).send(tradingError(call, '2', 'Unsupported API call'));
  });

  // EBAY-8: Developer Analytics v1_beta getRateLimits (application token) and getUserRateLimits
  // (user token): { rateLimits: [{ apiContext, apiName, apiVersion, resources: [{ name, rates:
  // [{ count, limit, remaining, reset, timeWindow }] }] }] }, as eBay's spec.
  const rate = (limit: number, count: number, timeWindow = 86_400) => ({
    count,
    limit,
    remaining: Math.max(0, limit - count),
    reset: new Date(Date.now() + 3_600_000).toISOString(),
    timeWindow,
  });
  app.get('/ebay/developer/analytics/v1_beta/rate_limit/', (request, reply) => {
    if (request.headers.authorization !== `Bearer ${APP_TOKEN}`) {
      return reply.code(401).send({ errors: [{ errorId: 1001, message: 'Invalid access token' }] });
    }
    return {
      rateLimits: [
        {
          apiContext: 'sell',
          apiName: 'inventory',
          apiVersion: 'v1',
          resources: [{ name: 'sell.inventory', rates: [rate(2_000_000, 120)] }],
        },
        // The same resource under a second API version: eBay keys its figures by version too.
        {
          apiContext: 'sell',
          apiName: 'inventory',
          apiVersion: 'v2',
          resources: [{ name: 'sell.inventory', rates: [rate(1_500_000, 3)] }],
        },
        {
          apiContext: 'sell',
          apiName: 'fulfillment',
          apiVersion: 'v1',
          resources: [
            { name: 'sell.fulfillment', rates: [rate(100_000, 40)] },
            { name: 'sell.fulfillment.order', rates: [rate(80_000, 12), rate(5_000, 2, 3600)] },
          ],
        },
        {
          apiContext: 'tradingapi',
          apiName: 'tradingapi',
          apiVersion: 'v1',
          // eBay lists every Trading call as a resource; OmniBridge calls two of them, and a
          // call it never makes may have a low limit (F-M15-end-03).
          resources: [
            { name: 'ReviseInventoryStatus', rates: [rate(5_000, 3)] },
            { name: 'GetMyeBaySelling', rates: [rate(5_000, 1)] },
            { name: 'AddFixedPriceItem', rates: [rate(100, 0)] },
          ],
        },
      ],
    };
  });
  app.get('/ebay/developer/analytics/v1_beta/user_rate_limit/', (request, reply) => {
    if (callAccount(request.headers.authorization, reply) === undefined) return reply;
    return {
      rateLimits: [
        {
          apiContext: 'tradingapi',
          apiName: 'tradingapi',
          apiVersion: 'v1',
          resources: [{ name: 'ReviseInventoryStatus', rates: [rate(5_000, 7)] }],
        },
      ],
    };
  });

  // T-0602: the Notification API public key the account deletion endpoint fetches to check
  // X-EBAY-SIGNATURE. The key is eBay's own SDK sample, so eBay's sample signature verifies.
  app.get<{ Params: { kid: string } }>(
    '/ebay/commerce/notification/v1/public_key/:kid',
    (request, reply) => {
      if (request.headers.authorization !== `Bearer ${APP_TOKEN}`) {
        return reply.code(401).send({ errors: [{ message: 'Invalid access token' }] });
      }
      if (request.params.kid !== EBAY_SDK_SAMPLE.kid) {
        return reply.code(404).send({ errors: [{ message: 'Public key not found' }] });
      }
      return { algorithm: 'ECDSA', digest: 'SHA1', key: EBAY_SDK_SAMPLE.key };
    },
  );
}
