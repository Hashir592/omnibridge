/**
 * eBay as a ChannelAdapter (INT-1), the M07 reference adapter: user tokens from the refresh token,
 * the Fulfillment API's "updated since" order read (INT-8) and the Inventory API's stock write.
 * Every answer goes through a versioned parser (INT-5). Buyer fields leave this file only in an
 * order's `buyer` block, which the M10 ingest hands to pii-vault and never stores in db-main.
 */
import type { DeliveryLevel } from '@omnibridge/core';
import { Secret } from '@omnibridge/crypto';
import {
  AuthFailed,
  cleanId,
  defineParser,
  deliveryServiceOf,
  freeText,
  parseEach,
  ProviderParserError,
  ProviderRejected,
  ProviderUnavailable,
  RateLimited,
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
import { bearer, ebayJson } from './call.ts';
import { ebayFeedback, type EbayFeedbackApi } from './feedback.ts';
import { ebayFinances, type EbayFinancesApi } from './finances.ts';
import { ebaySellerId, type EbaySellerIdApi } from './seller-id.ts';
import { ebaySigningKeys, type EbaySigningKeyApi } from './signing.ts';
import { ebayStandards, type EbayStandardsApi } from './standards.ts';
import { ebayMessages, type EbayMessagesApi } from './messages.ts';
import { checkDocument, elements, escapeXml, text, XmlRefused } from './xml.ts';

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
  user: 'commerce.identity',
  orders: 'sell.fulfillment',
  inventory: 'sell.inventory',
  trading: 'trading',
  analytics: 'developer.analytics',
  messages: 'commerce.message',
  standards: 'sell.analytics',
  finances: 'sell.finances',
  signingKey: 'developer.key_management',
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
              shippingServiceCode: z.unknown().optional(),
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

/**
 * ORD-9: eBay's UK service codes (its ShippingServiceCodeType list) in our words, by the days each one
 * takes. A code that does not name a speed (`UK_OtherCourier`, a collection, a service from abroad)
 * has none, and nor does one that is not on the list.
 */
const SERVICE_LEVELS: ReadonlyMap<string, DeliveryLevel> = new Map([
  ['UK_RoyalMailSpecialDeliveryNextDay', 'next_day'],
  ['UK_RoyalMailSpecialDelivery9am', 'next_day'],
  ['UK_Parcelforce24', 'next_day'],
  ['UK_OtherCourier24', 'next_day'],
  // eBay's code for Royal Mail Tracked 24, which takes one to two days: no next-day promise.
  ['UK_RoyalMailNextDay', 'standard'],
  ['UK_RoyalMailFirstClassStandard', 'standard'],
  ['UK_RoyalMailFirstClassRecorded', 'standard'],
  ['UK_Parcelforce48', 'standard'],
  ['UK_OtherCourier48', 'standard'],
  // Royal Mail Tracked 48.
  ['UK_RoyalMailTracked', 'economy'],
  ['UK_RoyalMailSecondClassStandard', 'economy'],
  ['UK_RoyalMailSecondClassRecorded', 'economy'],
  ['UK_myHermesDoorToDoorService', 'economy'],
  ['UK_OtherCourier3Days', 'economy'],
  ['UK_OtherCourier5Days', 'economy'],
]);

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
    deliveryService: deliveryServiceOf(
      o.fulfillmentStartInstructions?.[0]?.shippingStep?.shippingServiceCode,
      SERVICE_LEVELS,
    ),
    // getOrders has no dispatch time, and the last edit is not one: ingest works out a stand-in
    // (effectiveDispatch). M12 records its own dispatch time for labels it makes.
    dispatchedAt: null,
    deliveredAt: null,
    cancelledAt: state === 'cancelled' ? new Date(o.lastModifiedDate) : null,
    ...ebayAmounts(o.pricingSummary),
    shipToCountry:
      o.fulfillmentStartInstructions?.[0]?.shippingStep?.shipTo?.contactAddress?.countryCode ??
      null,
    fba: null,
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
          shippedDate: z.iso.datetime({ offset: true }).optional(),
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

/** The Trading XSD: ReviseInventoryStatus takes one to four items per call. */
export const EBAY_TRADING_REVISE_MAX = 4;

/** The Trading schema version the requests and the mock follow (ebaySvc.xsd v1489). */
const TRADING_LEVEL = '1489';
/** eBay UK. */
const TRADING_SITE = '3';
/** Trading errors that mean the token no longer works (EBAY-5). */
const TRADING_AUTH_ERRORS = new Set(['931', '932', '16110', '17470', '21916984', '21917053']);
/** Trading's call usage limit is spent for the day (EBAY-8). */
const TRADING_LIMIT_ERRORS = new Set(['518']);

/** EBAY-7: one stock level of a listing Trading manages: its item ID and, for a variation, SKU. */
export interface TradingStockLevel {
  readonly sku: string;
  readonly itemId: string;
  readonly quantity: number;
  /** One variation of a multi-variation listing: named by item ID and SKU (Trading XSD). */
  readonly variation?: boolean;
}

const Qty = z.coerce.number().int().min(0);
/** GetMyeBaySelling's ActiveList, as the Trading XSD: what discovery needs of each item. */
const TradingSellingV1 = defineParser(
  'ebay',
  'trading_selling',
  1,
  z.object({
    pages: z.coerce.number().int().min(0),
    items: z.array(
      z.object({
        itemId: z.string().regex(/^[\w-]{1,40}$/),
        sku: z.string().max(200).optional(),
        title: z.string().optional(),
        quantity: Qty.optional(),
        available: Qty.optional(),
        sold: Qty.optional(),
        variations: z.array(
          z.object({ sku: z.string().max(200).optional(), quantity: Qty, sold: Qty.optional() }),
        ),
      }),
    ),
  }),
);
const TradingUserV1 = defineParser(
  'ebay',
  'trading_user',
  1,
  z.object({ userId: z.string().min(1).max(100) }),
);
const TradingReviseV1 = defineParser(
  'ebay',
  'trading_revise',
  1,
  z.object({
    done: z.array(z.object({ itemId: z.string().optional(), sku: z.string().optional() })),
    errors: z.array(z.string()),
  }),
);

export function createEbayAdapter(options: EbayAdapterOptions): Omit<
  ChannelAdapter,
  'ordersUpdatedSince'
> &
  OrderSource &
  EbayMessagesApi &
  EbayFeedbackApi &
  EbaySellerIdApi &
  EbayStandardsApi &
  EbayFinancesApi &
  EbaySigningKeyApi & {
    /** CS-1: the seller's own eBay username (Trading GetUser); the seller can change it. */
    ownUsername(access: AccessToken): Promise<string>;
    exchangeCode(code: string): Promise<TokenGrant>;
    /** TRK-1: the Fulfillment API's createShippingFulfillment; answers eBay's fulfilment id. */
    createShippingFulfilment(
      access: AccessToken,
      fulfilment: EbayShippingFulfilment,
    ): Promise<{ fulfilmentId: string | null }>;
    /** EBAY-7: the API a discovery page is counted under. */
    listingsApi(page: string | undefined): string;
    /** EBAY-7: a legacy listing's stock through Trading's ReviseInventoryStatus (1 to 4 items). */
    pushTradingStock(
      access: AccessToken,
      levels: readonly TradingStockLevel[],
    ): Promise<WriteResult>;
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
    ): Promise<
      { fulfilmentId: string | null; trackingNumber: string | null; shippedAt: Date | null }[]
    >;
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

  /** One Trading API call (EBAY-6): XML both ways, the seller's OAuth token in the IAF header. */
  async function trading(access: AccessToken, call: string, inner: string): Promise<string> {
    const res = await options.http.request('ebay', {
      url: new URL('ws/api.dll', base),
      method: 'POST',
      headers: {
        'content-type': 'text/xml',
        'x-ebay-api-call-name': call,
        'x-ebay-api-siteid': TRADING_SITE,
        'x-ebay-api-compatibility-level': TRADING_LEVEL,
        'x-ebay-api-iaf-token': access.token.reveal(),
      },
      body: `<?xml version="1.0" encoding="utf-8"?><${call}Request xmlns="urn:ebay:apis:eBLBaseComponents">${inner}</${call}Request>`,
    });
    if (res.status === 429) {
      await res.body?.cancel();
      throw new RateLimited('ebay', { daily: true });
    }
    if (res.status >= 500) {
      await res.body?.cancel();
      throw new ProviderUnavailable('ebay', res.status);
    }
    let xml: string;
    try {
      xml = checkDocument(await res.text(), `${call}Response`);
    } catch (err) {
      if (err instanceof XmlRefused) throw new ProviderParserError('ebay', 'trading_xml', 1, call);
      throw err;
    }
    // Errors are read by code only: the messages are eBay's text, never kept (INT-5).
    const codes = elements(xml, 'Errors').flatMap((e) =>
      text(e, 'SeverityCode') === 'Warning' ? [] : [text(e, 'ErrorCode') ?? ''],
    );
    if (text(xml, 'Ack') === 'Failure' || (!res.ok && codes.length > 0)) {
      if (codes.some((c) => TRADING_AUTH_ERRORS.has(c))) throw new AuthFailed('ebay', false);
      if (codes.some((c) => TRADING_LIMIT_ERRORS.has(c))) {
        throw new RateLimited('ebay', { daily: true });
      }
      if (call !== 'ReviseInventoryStatus' || !res.ok) {
        throw new ProviderRejected('ebay', `trading.${codes[0] ?? String(res.status)}`);
      }
    }
    if (!res.ok) throw new ProviderRejected('ebay', `http_${String(res.status)}`);
    return xml;
  }

  /** EBAY-7: one page of GetMyeBaySelling's active listings, variations as listings of their own. */
  async function tradingPage(access: AccessToken, pageNo: number): Promise<Page<ListingInfo>> {
    const per = Math.min(options.pageSize ?? 200, 200);
    const xml = await trading(
      access,
      'GetMyeBaySelling',
      `<ActiveList><Include>true</Include><Pagination><EntriesPerPage>${String(per)}</EntriesPerPage><PageNumber>${String(pageNo)}</PageNumber></Pagination></ActiveList><HideVariations>false</HideVariations>`,
    );
    const active = elements(xml, 'ActiveList')[0] ?? '';
    const body = TradingSellingV1.parse({
      pages: text(active, 'TotalNumberOfPages') ?? '0',
      items: elements(elements(active, 'ItemArray')[0] ?? '', 'Item').map((item) => {
        const own = item.replace(/<Variations>[\s\S]*<\/Variations>/, '');
        const status = elements(own, 'SellingStatus')[0] ?? '';
        return {
          itemId: text(own, 'ItemID'),
          sku: text(own, 'SKU'),
          title: text(own, 'Title'),
          quantity: text(own, 'Quantity'),
          available: text(own, 'QuantityAvailable'),
          sold: text(status, 'QuantitySold'),
          variations: elements(item, 'Variation').map((v) => ({
            sku: text(v, 'SKU'),
            quantity: text(v, 'Quantity'),
            sold: text(elements(v, 'SellingStatus')[0] ?? '', 'QuantitySold'),
          })),
        };
      }),
    });
    const items: ListingInfo[] = body.items.flatMap((i): ListingInfo[] => {
      const base = {
        externalId: i.itemId,
        title: i.title ?? null,
        fulfilment: null,
        inventoryApi: null,
        listedByTrading: true as const,
      };
      if (i.variations.length > 0) {
        return i.variations.flatMap((v) =>
          v.sku === undefined || v.sku === ''
            ? []
            : [
                {
                  ...base,
                  externalSku: v.sku,
                  quantity: Math.max(0, v.quantity - (v.sold ?? 0)),
                  variation: true,
                },
              ],
        );
      }
      const quantity =
        i.available ?? (i.quantity === undefined ? null : Math.max(0, i.quantity - (i.sold ?? 0)));
      // A listing with no SKU is known by its item ID until the seller gives it one.
      return [{ ...base, externalSku: i.sku ?? i.itemId, quantity, variation: false }];
    });
    return { items, next: pageNo < body.pages ? `trd:${String(pageNo + 1)}` : undefined };
  }
  const expiry = (seconds: number) => new Date(now().getTime() + seconds * 1000);

  return {
    provider: 'ebay',
    ...ebayMessages(options.http, base, options.pageSize),
    ...ebayFeedback(trading, options.pageSize),
    ...ebaySellerId(options.http),
    ...ebayStandards(options.http, base),
    ...ebayFinances(options.http, {
      now,
      ...(options.pageSize === undefined ? {} : { pageSize: options.pageSize }),
    }),
    ...ebaySigningKeys(options.http),

    async ownUsername(access) {
      const user = elements(await trading(access, 'GetUser', ''), 'User')[0] ?? '';
      return TradingUserV1.parse({ userId: text(user, 'UserID') }).userId;
    },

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

    /** EBAY-7: the API a discovery page is counted under: Trading's pages are Trading calls. */
    listingsApi(page) {
      return page?.startsWith('trd:') === true ? EBAY_APIS.trading : EBAY_APIS.inventory;
    },

    async listListings(access, page): Promise<Page<ListingInfo>> {
      // EBAY-7: the Inventory API's items first, then every active listing through Trading.
      if (page?.startsWith('trd:') === true) return tradingPage(access, Number(page.slice(4)));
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
        next: body.next === undefined ? 'trd:1' : String(pageNo + 1),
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

    async pushTradingStock(access, levels) {
      // One call per write, counted before it is sent (RL-2).
      if (levels.length < 1 || levels.length > EBAY_TRADING_REVISE_MAX) {
        throw new RangeError(
          `Trading takes 1 to ${String(EBAY_TRADING_REVISE_MAX)} items per stock write`,
        );
      }
      const xml = await trading(
        access,
        'ReviseInventoryStatus',
        levels
          .map(
            (l) =>
              `<InventoryStatus><ItemID>${escapeXml(l.itemId)}</ItemID>${
                l.variation === true ? `<SKU>${escapeXml(l.sku)}</SKU>` : ''
              }<Quantity>${String(l.quantity)}</Quantity></InventoryStatus>`,
          )
          .join(''),
      );
      const body = TradingReviseV1.parse({
        done: elements(xml, 'InventoryStatus').map((s) => ({
          itemId: text(s, 'ItemID'),
          sku: text(s, 'SKU'),
        })),
        errors: elements(xml, 'Errors').flatMap((e) =>
          text(e, 'SeverityCode') === 'Warning' ? [] : [text(e, 'ErrorCode') ?? ''],
        ),
      });
      // A single listing is answered by its item ID, a variation by item ID and SKU.
      const isDone = (l: TradingStockLevel) =>
        body.done.some((d) => d.itemId === l.itemId && (l.variation !== true || d.sku === l.sku));
      return {
        accepted: levels.filter(isDone).map((l) => l.sku),
        refused: levels
          .filter((l) => !isDone(l))
          .map((l) => ({ sku: l.sku, code: `ebay.trading.${body.errors[0] ?? 'refused'}` })),
      };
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
        shippedAt: f.shippedDate === undefined ? null : new Date(f.shippedDate),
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
