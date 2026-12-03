/**
 * eBay as a ChannelAdapter (INT-1), the M07 reference adapter: user tokens from the refresh token,
 * the Fulfillment API's "updated since" order read (INT-8) and the Inventory API's stock write.
 * Every answer goes through a versioned parser (INT-5). Buyer fields leave this file only in an
 * order's `buyer` block, which the M10 ingest hands to pii-vault and never stores in db-main.
 */
import { Secret } from '@omnibridge/crypto';
import {
  AuthFailed,
  cleanId,
  defineParser,
  freeText,
  parseEach,
  ProviderRejected,
  RateLimited,
  readJson,
  GbpAmount,
  GbpDiscount,
  GbpSignedAmount,
  type AccessToken,
  type BuyerDetails,
  type ChannelAdapter,
  type ChannelOrder,
  type ChannelOrderState,
  type ListingInfo,
  type OrderSource,
  type Page,
  type SetAside,
  type ProviderHttp,
  type StockLevel,
  type SyncStream,
  type TokenGrant,
  type WriteResult,
} from '@omnibridge/provider-kit';
import { z } from 'zod';

/**
 * EBAY-4: the user scopes consent asks for; a refresh asks for the same. Names checked against
 * eBay's official OpenAPI files (the Message API's is commerce.message). Trading API calls use the
 * same user token.
 */
export const EBAY_USER_SCOPES = [
  'https://api.ebay.com/oauth/api_scope/sell.inventory',
  'https://api.ebay.com/oauth/api_scope/sell.fulfillment',
  'https://api.ebay.com/oauth/api_scope/sell.finances',
  'https://api.ebay.com/oauth/api_scope/sell.analytics.readonly',
  'https://api.ebay.com/oauth/api_scope/sell.account.readonly',
  'https://api.ebay.com/oauth/api_scope/commerce.identity.readonly',
  'https://api.ebay.com/oauth/api_scope/commerce.notification.subscription',
  'https://api.ebay.com/oauth/api_scope/commerce.message',
] as const;

/** eBay API names as the governor and usage rows count them (EBAY-8). */
export const EBAY_APIS = {
  identity: 'identity.user_token',
  appToken: 'identity.app_token',
  orders: 'sell.fulfillment',
  inventory: 'sell.inventory',
  trading: 'trading',
  analytics: 'developer.analytics',
} as const;

/** EBAY-8: one rate of one API resource, as eBay's Developer Analytics API reports it. */
export interface EbayRate {
  apiContext: string;
  apiName: string;
  resource: string;
  limit: number;
  remaining: number;
  resetAt: Date;
  timeWindowS: number;
}

/** Developer Analytics v1_beta: getRateLimits and getUserRateLimits, as eBay's spec. */
const RateLimitsV1 = defineParser(
  'ebay',
  'rate_limits',
  1,
  z.object({
    rateLimits: z
      .array(
        z.object({
          apiContext: z.string().max(100),
          apiName: z.string().max(100),
          resources: z
            .array(
              z.object({
                name: z.string().max(200),
                rates: z
                  .array(
                    z.object({
                      limit: z.number().int().min(0),
                      remaining: z.number().int().min(0),
                      reset: z.iso.datetime({ offset: true }),
                      timeWindow: z.number().int().min(0),
                    }),
                  )
                  .default([]),
              }),
            )
            .default([]),
        }),
      )
      .default([]),
  }),
);

function rates(body: unknown): EbayRate[] {
  return RateLimitsV1.parse(body).rateLimits.flatMap((l) =>
    l.resources.flatMap((r) =>
      r.rates.map((x) => ({
        apiContext: l.apiContext,
        apiName: l.apiName,
        resource: r.name,
        limit: x.limit,
        remaining: x.remaining,
        resetAt: new Date(x.reset),
        timeWindowS: x.timeWindow,
      })),
    ),
  );
}

const TokenV1 = defineParser(
  'ebay',
  'user_token',
  1,
  z.object({
    access_token: z.string().min(1),
    expires_in: z.number().int().positive(),
    refresh_token: z.string().min(1).optional(),
    refresh_token_expires_in: z.number().int().positive().optional(),
  }),
);

/** Free text a buyer typed: NUL removed, cut to the vault's 4,000 characters (S5-20261124-07). */
const Text = freeText(4000).optional();
const When = z.iso.datetime({ offset: true });
/** IDs and SKUs: db-main keeps at most 200 characters, so a longer one sets the order aside. */
const Id = cleanId(200);
/** db-main keys a buyer by `<account id>:<order id>` in 200 characters (F-M10-end-14). */
const ORDER_ID_MAX = 163;
/** ISO 3166 alpha-2, upper-cased (db-main checks ^[A-Z]{2}$). */
const Country = z
  .string()
  .regex(/^[A-Za-z]{2}$/)
  .transform((c) => c.toUpperCase());

/**
 * The Fulfillment API's getOrders page (M10: money, dates, refunds and the ship-to block). Version 3
 * reads each order on its own, so one that cannot be stored is set aside and never fails its page
 * (F-M10-end-14, -17, S5-20261124-07). Provisional until T-1501 checks it against eBay's spec.
 */
export const EbayOrdersV1 = defineParser(
  'ebay',
  'orders',
  3,
  z.object({
    next: z.string().optional(),
    offset: z.number().int().min(0),
    limit: z.number().int().min(1),
    orders: z.array(z.unknown()),
  }),
);

/** One order of a getOrders page. */
const EbayOrderV1 = defineParser(
  'ebay',
  'order',
  3,
  z.object({
    orderId: cleanId(ORDER_ID_MAX),
    creationDate: When,
    lastModifiedDate: When,
    orderFulfillmentStatus: z.string().min(1),
    orderPaymentStatus: z.string().min(1),
    cancelStatus: z.object({ cancelState: z.string().optional() }).optional(),
    buyer: z.object({ username: Text }).optional(),
    pricingSummary: z.object({
      deliveryCost: GbpAmount.optional(),
      priceDiscount: GbpDiscount.optional(),
      deliveryDiscount: GbpDiscount.optional(),
      adjustment: GbpSignedAmount.optional(),
      total: GbpAmount,
    }),
    paymentSummary: z
      .object({
        payments: z.array(z.object({ paymentDate: When.optional() })).optional(),
        refunds: z
          .array(
            z.object({
              refundId: Id,
              refundDate: When,
              refundStatus: z.string().optional(),
              amount: GbpAmount,
            }),
          )
          .optional(),
      })
      .optional(),
    fulfillmentStartInstructions: z
      .array(
        z.object({
          shippingStep: z
            .object({
              shipTo: z
                .object({
                  fullName: Text,
                  email: Text,
                  primaryPhone: z.object({ phoneNumber: Text }).optional(),
                  contactAddress: z
                    .object({
                      addressLine1: Text,
                      addressLine2: Text,
                      city: Text,
                      stateOrProvince: Text,
                      postalCode: Text,
                      countryCode: Country.optional(),
                    })
                    .optional(),
                })
                .optional(),
            })
            .optional(),
        }),
      )
      .optional(),
    lineItems: z
      .array(
        z.object({
          lineItemId: Id,
          sku: Id.optional(),
          title: freeText(500).optional(),
          quantity: z.number().int().min(1),
          lineItemCost: GbpAmount,
          lineItemFulfillmentInstructions: z.object({ shipByDate: When.optional() }).optional(),
        }),
      )
      .min(1),
  }),
);

type EbayOrder = ReturnType<typeof EbayOrderV1.parse>;

/** eBay payment statuses that mean the buyer's payment was captured. */
const PAID_STATUSES: readonly string[] = ['PAID', 'PARTIALLY_REFUNDED', 'FULLY_REFUNDED'];

/** eBay cancel states that are a request nobody has decided yet (F-M10-end-12; T-1501 checks them). */
const OPEN_CANCEL_STATES: readonly string[] = ['CANCEL_REQUESTED', 'IN_PROGRESS', 'CANCEL_PENDING'];

/** FA-10: eBay's fulfilment, payment and cancel states onto the channel lifecycle. */
function ebayState(o: EbayOrder): ChannelOrderState {
  if (o.cancelStatus?.cancelState === 'CANCELED') return 'cancelled';
  if (o.orderFulfillmentStatus === 'FULFILLED') return 'dispatched';
  // Refunded in full before anything shipped: nothing will ship. The refund rows carry the VAT.
  if (o.orderPaymentStatus === 'FULLY_REFUNDED') return 'cancelled';
  if (o.orderPaymentStatus === 'PENDING' || o.orderPaymentStatus === 'FAILED') {
    return 'pending_payment';
  }
  return 'awaiting_dispatch';
}

/** The ship-to block and username, for pii-vault only (ORD-4). Blank values are left out. */
function ebayBuyer(o: EbayOrder): BuyerDetails | null {
  const to = o.fulfillmentStartInstructions?.[0]?.shippingStep?.shipTo;
  const a = to?.contactAddress;
  const entries = Object.entries({
    name: to?.fullName,
    email: to?.email,
    phone: to?.primaryPhone?.phoneNumber,
    address_line1: a?.addressLine1,
    address_line2: a?.addressLine2,
    city: a?.city,
    county: a?.stateOrProvince,
    postcode: a?.postalCode,
    country: a?.countryCode,
    channel_username: o.buyer?.username,
  }).filter((e): e is [string, string] => e[1] !== undefined && e[1].trim() !== '');
  return entries.length === 0 ? null : Object.fromEntries(entries);
}

/**
 * One getOrders page: its orders as whole channel orders (the buyer block is PII), and the ones set
 * aside. A page the parser cannot read at all throws, with its parser notice (INT-5).
 */
export function parseEbayOrderPage(body: unknown): {
  orders: ChannelOrder[];
  setAside: SetAside[];
  next: string | undefined;
} {
  const page = EbayOrdersV1.parse(body);
  const { items, setAside } = parseEach(EbayOrderV1, page.orders, {
    id: { field: 'orderId', max: ORDER_ID_MAX },
    linesField: 'lineItems',
  });
  return {
    orders: items.map(ebayOrder),
    setAside,
    next: page.next === undefined ? undefined : String(page.offset + page.limit),
  };
}

/** The orders of one getOrders page that can be stored. */
export function parseEbayOrders(body: unknown): ChannelOrder[] {
  return parseEbayOrderPage(body).orders;
}

/**
 * eBay's order-level amounts onto ours: a delivery discount comes off the delivery charge (any
 * excess off the goods); a negative adjustment is a discount, a positive one is more to pay and is
 * split like shipping (VAT-3). Provisional until T-1501 checks eBay's rule; until then `total`
 * says whether the pence add up.
 */
function ebayAmounts(p: EbayOrder['pricingSummary']) {
  const adjustment = p.adjustment ?? 0;
  const delivery = (p.deliveryCost ?? 0) - (p.deliveryDiscount ?? 0);
  return {
    discountPence: (p.priceDiscount ?? 0) + Math.max(0, -delivery) + Math.max(0, -adjustment),
    shippingPence: Math.max(0, delivery) + Math.max(0, adjustment),
    totalPence: p.total,
  };
}

function ebayOrder(o: EbayOrder): ChannelOrder {
  const state = ebayState(o);
  const paid = o.paymentSummary?.payments?.find((p) => p.paymentDate !== undefined)?.paymentDate;
  const shipBy = o.lineItems
    .map((l) => l.lineItemFulfillmentInstructions?.shipByDate)
    .filter((d): d is string => d !== undefined)
    .sort()[0];
  return {
    externalId: o.orderId,
    updatedAt: new Date(o.lastModifiedDate),
    status: [o.orderFulfillmentStatus, o.orderPaymentStatus, o.cancelStatus?.cancelState]
      .filter((v) => v !== undefined && v !== 'NONE_REQUESTED')
      .join('/'),
    state,
    placedAt: new Date(o.creationDate),
    // VAT-6: only a captured payment counts; with no payment date, eBay's payment status decides.
    paidAt:
      paid !== undefined
        ? new Date(paid)
        : PAID_STATUSES.includes(o.orderPaymentStatus)
          ? new Date(o.creationDate)
          : null,
    shipBy: shipBy === undefined ? null : new Date(shipBy),
    // getOrders has no dispatch time, and the last edit is not one: ingest works out a stand-in
    // (effectiveDispatch). M12 records its own dispatch time for labels it makes.
    dispatchedAt: null,
    deliveredAt: null,
    cancelledAt: state === 'cancelled' ? new Date(o.lastModifiedDate) : null,
    ...ebayAmounts(o.pricingSummary),
    shipToCountry:
      o.fulfillmentStartInstructions?.[0]?.shippingStep?.shipTo?.contactAddress?.countryCode ??
      null,
    fba: false,
    cancelRequested: OPEN_CANCEL_STATES.includes(o.cancelStatus?.cancelState ?? ''),
    lines: o.lineItems.map((l) => ({
      lineId: l.lineItemId,
      sku: l.sku ?? null,
      quantity: l.quantity,
      title: l.title ?? null,
      linePricePence: l.lineItemCost,
    })),
    refunds: (o.paymentSummary?.refunds ?? [])
      .filter((r) => r.refundStatus === undefined || r.refundStatus === 'REFUNDED')
      .map((r) => ({
        refundId: r.refundId,
        refundedAt: new Date(r.refundDate),
        amountPence: r.amount,
        lines: null,
      })),
    buyer: ebayBuyer(o),
  };
}

/** CAT-5: the Inventory API's items (SKU, title, quantity); M15 checks it against eBay's spec. */
export const EbayInventoryItemsV1 = defineParser(
  'ebay',
  'inventory_items',
  1,
  z.object({
    next: z.string().optional(),
    offset: z.number().int().min(0).optional(),
    limit: z.number().int().min(1).optional(),
    inventoryItems: z
      .array(
        z.object({
          sku: z.string().min(1),
          product: z.object({ title: z.string().optional() }).optional(),
          availability: z
            .object({
              shipToLocationAvailability: z
                .object({ quantity: z.number().int().min(0).optional() })
                .optional(),
            })
            .optional(),
        }),
      )
      .default([]),
  }),
);

/** ADR-090 (2): getShippingFulfillments, as eBay's spec (the tracking number of each). */
const FulfilmentsV1 = defineParser(
  'ebay',
  'shipping_fulfillments',
  1,
  z.object({
    fulfillments: z
      .array(
        z.object({
          fulfillmentId: z.string().optional(),
          shipmentTrackingNumber: z.string().optional(),
        }),
      )
      .default([]),
  }),
);

const BulkUpdateV1 = defineParser(
  'ebay',
  'bulk_update',
  1,
  z.object({
    responses: z.array(
      z.object({
        statusCode: z.number().int(),
        sku: z.string(),
        errors: z.array(z.object({ errorId: z.number().int() })).optional(),
      }),
    ),
  }),
);

export interface EbayAdapterOptions {
  http: ProviderHttp;
  clientId: Secret;
  clientSecret: Secret;
  /** The RuName eBay sends the browser back to (the OAuth redirect_uri). */
  ruName?: string;
  pageSize?: number;
  now?: () => Date;
}

/** eBay's daily call limit is spent (HTTP 429): nothing more of this API today (EBAY-8). */
async function ebayJson(res: Response): Promise<unknown> {
  if (res.status === 429) {
    await res.body?.cancel();
    throw new RateLimited('ebay', { daily: true });
  }
  return readJson('ebay', res);
}

/** TRK-1, SHP-8: one shipping fulfilment: the line items it carries and its tracking number. */
export interface EbayShippingFulfilment {
  orderId: string;
  lineItems: readonly { lineItemId: string; quantity: number }[];
  trackingNumber: string;
  carrier: 'evri' | 'dpd';
  shippedAt: string;
}

/**
 * eBay's shipping carrier codes for the carriers OmniBridge buys labels from (ADR-090 3): the
 * Trading XSD's ShippingCarrierCodeType (v1489) lists Evri under its old name, Hermes. eBay's live
 * list (GeteBayDetails, ShippingCarrierDetails) is checked once more at the M22 go-live.
 */
export const EBAY_CARRIER_CODES: Readonly<Record<'evri' | 'dpd', string>> = {
  evri: 'Hermes',
  dpd: 'DPD',
};

/** eBay's spec: bulkUpdatePriceQuantity takes up to 25 inventory items per call. */
export const EBAY_BULK_MAX = 25;

export function createEbayAdapter(options: EbayAdapterOptions): Omit<
  ChannelAdapter,
  'ordersUpdatedSince'
> &
  OrderSource & {
    exchangeCode(code: string): Promise<TokenGrant>;
    /** TRK-1: the Fulfillment API's createShippingFulfillment; answers eBay's fulfilment id. */
    createShippingFulfilment(
      access: AccessToken,
      fulfilment: EbayShippingFulfilment,
    ): Promise<{ fulfilmentId: string | null }>;
    /** EBAY-8: an application token (client credentials), for the app's own limits. */
    appToken(): Promise<AccessToken>;
    /** EBAY-8: getRateLimits with an application token. */
    rateLimits(app: AccessToken): Promise<EbayRate[]>;
    /** EBAY-8: getUserRateLimits with the seller's token. */
    userRateLimits(access: AccessToken): Promise<EbayRate[]>;
    /** ADR-090 (2): getShippingFulfillments, the tracking numbers eBay holds for an order. */
    shippingFulfilments(
      access: AccessToken,
      orderId: string,
    ): Promise<{ fulfilmentId: string | null; trackingNumber: string | null }[]>;
  } {
  const now = options.now ?? (() => new Date());
  const base = options.http.base('ebay', 'api');
  const basic = () =>
    `Basic ${Buffer.from(`${options.clientId.reveal()}:${options.clientSecret.reveal()}`).toString('base64')}`;

  async function token(body: URLSearchParams): Promise<ReturnType<typeof TokenV1.parse>> {
    const res = await options.http.request('ebay', {
      url: new URL('identity/v1/oauth2/token', base),
      method: 'POST',
      headers: { authorization: basic(), 'content-type': 'application/x-www-form-urlencoded' },
      body: body.toString(),
    });
    if (res.status === 400) {
      const err = (await res.json().catch(() => ({}))) as { error?: unknown };
      // invalid_grant: the refresh token or code will never work again (EBAY-5).
      if (err.error === 'invalid_grant') throw new AuthFailed('ebay', true);
      throw new ProviderRejected('ebay', 'http_400');
    }
    return TokenV1.parse(await ebayJson(res));
  }

  const bearer = (t: AccessToken) => ({ authorization: `Bearer ${t.token.reveal()}` });
  const expiry = (seconds: number) => new Date(now().getTime() + seconds * 1000);

  return {
    provider: 'ebay',

    async authenticate(credential) {
      const t = await token(
        new URLSearchParams({
          grant_type: 'refresh_token',
          refresh_token: credential.reveal(),
          scope: EBAY_USER_SCOPES.join(' '),
        }),
      );
      return { token: new Secret(t.access_token), expiresAt: expiry(t.expires_in) };
    },

    async exchangeCode(code) {
      const t = await token(
        new URLSearchParams({
          grant_type: 'authorization_code',
          code,
          redirect_uri: options.ruName ?? '',
        }),
      );
      if (t.refresh_token === undefined) throw new AuthFailed('ebay', true);
      return {
        token: new Secret(t.access_token),
        expiresAt: expiry(t.expires_in),
        refreshToken: new Secret(t.refresh_token),
        refreshTokenExpiresAt:
          t.refresh_token_expires_in === undefined ? null : expiry(t.refresh_token_expires_in),
      };
    },

    async ordersUpdatedSince(access, since, page): Promise<Page<ChannelOrder>> {
      const url = new URL('sell/fulfillment/v1/order', base);
      url.searchParams.set('filter', `lastmodifieddate:[${since.toISOString()}..]`);
      url.searchParams.set('limit', String(options.pageSize ?? 200));
      url.searchParams.set('offset', page ?? '0');
      const res = await options.http.request('ebay', { url, headers: bearer(access) });
      const { orders, setAside, next } = parseEbayOrderPage(await ebayJson(res));
      return { items: orders, next, setAside };
    },

    async listListings(access, page): Promise<Page<ListingInfo>> {
      const limit = options.pageSize ?? 200;
      // eBay's spec: getInventoryItems' offset is the page number (0 first), not a record count.
      const pageNo = Number(page ?? '0');
      const url = new URL('sell/inventory/v1/inventory_item', base);
      url.searchParams.set('limit', String(limit));
      url.searchParams.set('offset', String(pageNo));
      const res = await options.http.request('ebay', { url, headers: bearer(access) });
      const body = EbayInventoryItemsV1.parse(await ebayJson(res));
      return {
        // An Inventory API item is keyed by its SKU; its offer's listing ID arrives with M15.
        items: body.inventoryItems.map((i) => ({
          externalSku: i.sku,
          externalId: i.sku,
          title: i.product?.title ?? null,
          fulfilment: null,
          inventoryApi: true,
          quantity: i.availability?.shipToLocationAvailability?.quantity ?? null,
        })),
        next: body.next === undefined ? undefined : String(pageNo + 1),
      };
    },

    async createShippingFulfilment(access, f) {
      const url = new URL(
        `sell/fulfillment/v1/order/${encodeURIComponent(f.orderId)}/shipping_fulfillment`,
        base,
      );
      const res = await options.http.request('ebay', {
        url,
        method: 'POST',
        headers: { ...bearer(access), 'content-type': 'application/json' },
        body: JSON.stringify({
          lineItems: f.lineItems.map((l) => ({ lineItemId: l.lineItemId, quantity: l.quantity })),
          shippedDate: f.shippedAt,
          shippingCarrierCode: EBAY_CARRIER_CODES[f.carrier],
          trackingNumber: f.trackingNumber,
        }),
      });
      await ebayJson(res);
      // 201 Created: the new fulfilment's id is the last part of its Location.
      const location = res.headers.get('location');
      const id = location === null ? null : (location.split('/').pop() ?? null);
      return { fulfilmentId: id !== null && /^[\w-]{1,100}$/.test(id) ? id : null };
    },

    async appToken() {
      const t = await token(
        new URLSearchParams({
          grant_type: 'client_credentials',
          scope: 'https://api.ebay.com/oauth/api_scope',
        }),
      );
      return { token: new Secret(t.access_token), expiresAt: expiry(t.expires_in) };
    },

    async rateLimits(app) {
      const url = new URL('developer/analytics/v1_beta/rate_limit/', base);
      return rates(
        await ebayJson(await options.http.request('ebay', { url, headers: bearer(app) })),
      );
    },

    async userRateLimits(access) {
      const url = new URL('developer/analytics/v1_beta/user_rate_limit/', base);
      return rates(
        await ebayJson(await options.http.request('ebay', { url, headers: bearer(access) })),
      );
    },

    async shippingFulfilments(access, orderId) {
      const url = new URL(
        `sell/fulfillment/v1/order/${encodeURIComponent(orderId)}/shipping_fulfillment`,
        base,
      );
      const res = await options.http.request('ebay', { url, headers: bearer(access) });
      return FulfilmentsV1.parse(await ebayJson(res)).fulfillments.map((f) => ({
        fulfilmentId: f.fulfillmentId ?? null,
        trackingNumber: f.shipmentTrackingNumber ?? null,
      }));
    },

    async pushStock(access, levels: readonly StockLevel[]): Promise<WriteResult> {
      // One call per write, counted before it is sent (RL-2): a write never holds more than eBay
      // takes in one call.
      if (levels.length > EBAY_BULK_MAX) {
        throw new RangeError(`eBay takes at most ${String(EBAY_BULK_MAX)} items per stock write`);
      }
      const res = await options.http.request('ebay', {
        url: new URL('sell/inventory/v1/bulk_update_price_quantity', base),
        method: 'POST',
        headers: { ...bearer(access), 'content-type': 'application/json' },
        body: JSON.stringify({
          requests: levels.map((l) => ({
            sku: l.sku,
            shipToLocationAvailability: { quantity: l.quantity },
          })),
        }),
      });
      const body = BulkUpdateV1.parse(await ebayJson(res));
      return {
        accepted: body.responses.filter((r) => r.statusCode === 200).map((r) => r.sku),
        refused: body.responses
          .filter((r) => r.statusCode !== 200)
          .map((r) => ({
            sku: r.sku,
            code: `ebay.${String(r.errors?.[0]?.errorId ?? r.statusCode)}`,
          })),
      };
    },
  };
}

/**
 * The `ebay.orders` stream (INT-8): job → governor → parser → vault-first prepare → sink (M10).
 * The first poll of an account reads 90 days back (FA-16 backfill depth; FC-1 wants 90 days).
 */
export function ebayOrderStream(
  adapter: Pick<ChannelAdapter, 'authenticate'> & OrderSource,
  ingest: Pick<SyncStream<ChannelOrder>, 'sink' | 'prepare'>,
): SyncStream<ChannelOrder> {
  return {
    stream: 'ebay.orders',
    provider: 'ebay',
    api: EBAY_APIS.orders,
    authApi: EBAY_APIS.identity,
    lookbackMs: ORDER_BACKFILL_MS,
    authenticate: (credential) => adapter.authenticate(credential),
    fetchPage: (token, since, page) => adapter.ordersUpdatedSince(token, since, page),
    ...(ingest.prepare === undefined ? {} : { prepare: ingest.prepare }),
    sink: ingest.sink,
  };
}

/** FA-16: how far back the first order poll of a new account reads. */
export const ORDER_BACKFILL_MS = 90 * 86_400_000;
