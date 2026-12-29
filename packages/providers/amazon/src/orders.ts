import type { DeliveryLevel } from '@omnibridge/core';
import {
  cleanId,
  defineParser,
  deliveryServiceOf,
  freeText,
  GbpCodeAmount,
  parseEach,
  type BuyerDetails,
  type ChannelAdapter,
  type ChannelOrder,
  type ChannelOrderState,
  type OrderSource,
  type SetAside,
  type SyncStream,
} from '@omnibridge/provider-kit';
import { z } from 'zod';
import { AMAZON_APIS } from './apis.ts';

/*
 * Amazon orders, from the Orders API v2026-01-01 model (searchOrders). Buyer details leave the
 * parser only in `buyer`, for pii-vault, and only for an order that says the merchant ships it
 * (INV-9, ADR-104 3).
 */

/** db-main keys a buyer by `<account>:<id>` in 200 characters. */
const ORDER_ID_MAX = 163;
const Text = freeText(4000).optional();
const When = z.iso.datetime({ offset: true });

const Breakdown = z.object({
  type: z.string(),
  subtotal: GbpCodeAmount,
  detailedBreakdowns: z
    .array(z.object({ subtype: z.string().optional(), value: GbpCodeAmount.optional() }))
    .optional(),
});

const AmazonItem = z.object({
  orderItemId: cleanId(200),
  quantityOrdered: z.number().int().min(0),
  product: z.object({
    title: freeText(500).optional(),
    sellerSku: cleanId(200).optional(),
    price: z.object({ unitPrice: GbpCodeAmount.optional() }).optional(),
  }),
  proceeds: z
    .object({
      proceedsTotal: GbpCodeAmount.optional(),
      breakdowns: z.array(Breakdown).optional(),
    })
    .optional(),
  cancellation: z
    .object({
      cancellationRequest: z.object({ requester: z.string().optional() }).optional(),
      cancellationExecution: z.object({ cancelledBy: z.string().optional() }).optional(),
    })
    .optional(),
});
type AmazonItem = z.output<typeof AmazonItem>;

const AmazonOrderV1 = defineParser(
  'amazon',
  'order',
  1,
  z.object({
    orderId: cleanId(ORDER_ID_MAX),
    createdTime: When,
    lastUpdatedTime: When,
    buyer: z.object({ buyerName: Text, buyerEmail: Text }).optional(),
    recipient: z
      .object({
        deliveryAddress: z
          .object({
            name: Text,
            companyName: Text,
            addressLine1: Text,
            addressLine2: Text,
            addressLine3: Text,
            city: Text,
            districtOrCounty: Text,
            stateOrRegion: Text,
            postalCode: Text,
            countryCode: z.string().length(2).optional(),
            phone: Text,
          })
          .optional(),
        deliveryPreference: z
          .object({ dropOffLocation: Text, addressInstruction: Text })
          .optional(),
      })
      .optional(),
    proceeds: z.object({ grandTotal: GbpCodeAmount.optional() }).optional(),
    fulfillment: z.object({
      fulfillmentStatus: z.enum([
        'PENDING_AVAILABILITY',
        'PENDING',
        'UNSHIPPED',
        'PARTIALLY_SHIPPED',
        'SHIPPED',
        'CANCELLED',
        'UNFULFILLABLE',
      ]),
      // Not always there: an order that does not say is never taken to be the merchant's.
      fulfilledBy: z.string().optional(),
      fulfillmentServiceLevel: z.unknown().optional(),
      shipByWindow: z.object({ latestDateTime: When.optional() }).optional(),
      deliverByWindow: z
        .object({ earliestDateTime: When.optional(), latestDateTime: When.optional() })
        .optional(),
    }),
    orderItems: z.array(AmazonItem).min(1),
    packages: z
      .array(
        z.object({
          shipTime: When.optional(),
          packageStatus: z.object({ status: z.string() }).optional(),
        }),
      )
      .optional(),
  }),
);
type AmazonOrder = ReturnType<typeof AmazonOrderV1.parse>;

/**
 * ORD-9: Amazon's service levels (Orders API v2026-01-01) in our words. SECOND_DAY is quicker than
 * Amazon's standard and slower than its next day (ADR-123). PRIORITY has none: Amazon does not say
 * which of ours it is.
 */
const SERVICE_LEVELS: ReadonlyMap<string, DeliveryLevel> = new Map([
  ['FREE_ECONOMY', 'economy'],
  ['STANDARD', 'standard'],
  ['EXPEDITED', 'expedited'],
  ['SECOND_DAY', 'expedited'],
  ['NEXT_DAY', 'next_day'],
  ['SAME_DAY', 'same_day'],
  ['SCHEDULED', 'scheduled'],
]);

const AmazonOrdersV1 = defineParser(
  'amazon',
  'orders',
  2,
  z.object({
    orders: z.array(z.unknown()),
    pagination: z.object({ nextToken: z.string().optional() }).optional(),
  }),
);

/** A parcel Amazon sends for a sale made elsewhere: that sale arrives from its own channel. */
const soldElsewhere = (raw: unknown): boolean =>
  z.object({ salesChannel: z.object({ channelName: z.literal('NON_AMAZON') }) }).safeParse(raw)
    .success;

/** One searchOrders page: a bad order is set aside, the rest is kept (F-M10-end-14). */
export function parseAmazonOrderPage(body: unknown): {
  orders: ChannelOrder[];
  setAside: SetAside[];
  next: string | undefined;
} {
  const page = AmazonOrdersV1.parse(body);
  const sales = page.orders.filter((raw) => !soldElsewhere(raw));
  const { items, setAside } = parseEach(AmazonOrderV1, sales, {
    id: { field: 'orderId', max: ORDER_ID_MAX },
    linesField: 'orderItems',
  });
  return { orders: items.map(amazonOrder), setAside, next: page.pagination?.nextToken };
}

const STATES: Readonly<Record<AmazonOrder['fulfillment']['fulfillmentStatus'], ChannelOrderState>> =
  {
    PENDING_AVAILABILITY: 'pending_payment',
    PENDING: 'pending_payment',
    UNSHIPPED: 'awaiting_dispatch',
    PARTIALLY_SHIPPED: 'awaiting_dispatch',
    SHIPPED: 'dispatched',
    CANCELLED: 'cancelled',
    UNFULFILLABLE: 'cancelled',
  };

/**
 * One item's money, VAT included (VAT-2). Amazon's model does not say whether ITEM and SHIPPING
 * hold the VAT it lists under TAX, so the item's own total decides: when it is only reached by
 * adding the tax, the amounts came without it and the tax goes back where it belongs.
 */
function itemMoney(i: AmazonItem) {
  const parts = i.proceeds?.breakdowns ?? [];
  const sum = (type: string) =>
    parts.filter((p) => p.type === type).reduce((a, p) => a + p.subtotal, 0);
  const taxParts = parts.filter((p) => p.type === 'TAX').flatMap((p) => p.detailedBreakdowns ?? []);
  const taxOf = (subtype: string) =>
    taxParts.filter((d) => d.subtype === subtype).reduce((a, d) => a + (d.value ?? 0), 0);
  const tax = sum('TAX');
  const extras = ['SHIPPING', 'GIFT_WRAP', 'COD_FEE', 'OTHER'] as const;
  // A discount comes with or without its minus sign: only its size counts.
  const discount = Math.abs(sum('DISCOUNT'));
  const goods = parts.some((p) => p.type === 'ITEM')
    ? sum('ITEM')
    : (i.product.price?.unitPrice ?? 0) * i.quantityOrdered;
  const more = extras.reduce((a, type) => a + sum(type), 0);
  const withoutVat = tax > 0 && i.proceeds?.proceedsTotal === goods + more - discount + tax;
  if (!withoutVat) return { goods, more, discount };
  return {
    goods: goods + taxOf('ITEM'),
    more: more + extras.reduce((a, type) => a + taxOf(type), 0),
    discount: discount + Math.abs(taxOf('DISCOUNT')),
  };
}

function amazonOrder(o: AmazonOrder): ChannelOrder {
  const f = o.fulfillment;
  const packages = o.packages ?? [];
  const delivered =
    packages.length > 0 && packages.every((p) => p.packageStatus?.status === 'DELIVERED');
  const base = STATES[f.fulfillmentStatus];
  const state = base === 'dispatched' && delivered ? 'delivered' : base;
  const shipped = packages
    .map((p) => p.shipTime)
    .filter((t): t is string => t !== undefined)
    .map((t) => new Date(t).getTime());
  const left = state === 'dispatched' || state === 'delivered';
  const updatedAt = new Date(o.lastUpdatedTime);
  const placedAt = new Date(o.createdTime);
  // Amazon may give one end only: the window is then that moment.
  const { earliestDateTime: earliest, latestDateTime: latest } = f.deliverByWindow ?? {};
  const deliverFrom = earliest ?? latest;
  const deliverTo = latest ?? earliest;
  const fba = f.fulfilledBy === 'AMAZON' ? true : f.fulfilledBy === 'MERCHANT' ? false : null;
  // A unit taken off a live order is gone from it. A cancelled order keeps its lines: Amazon sets
  // their quantities to 0, and the order still has to be found and cancelled.
  const kept = o.orderItems.filter((i) => i.quantityOrdered > 0);
  const items = kept.length > 0 ? kept : o.orderItems;
  const money = items.map(itemMoney);
  const total = (pick: (m: ReturnType<typeof itemMoney>) => number) =>
    money.reduce((a, m) => a + pick(m), 0);
  return {
    externalId: o.orderId,
    updatedAt,
    status: [f.fulfillmentStatus, f.fulfilledBy].filter((v) => v !== undefined).join('/'),
    state,
    placedAt,
    // Amazon gives no payment time: it holds an order as pending until the payment is verified.
    paidAt: state === 'pending_payment' || state === 'cancelled' ? null : placedAt,
    shipBy:
      f.shipByWindow?.latestDateTime === undefined ? null : new Date(f.shipByWindow.latestDateTime),
    deliveryService: deliveryServiceOf(f.fulfillmentServiceLevel, SERVICE_LEVELS),
    ...(deliverFrom === undefined || deliverTo === undefined
      ? {}
      : { deliverWindow: { from: new Date(deliverFrom), to: new Date(deliverTo) } }),
    dispatchedAt: left && shipped.length > 0 ? new Date(Math.max(...shipped)) : null,
    deliveredAt: null,
    cancelledAt: state === 'cancelled' ? updatedAt : null,
    discountPence: total((m) => m.discount),
    shippingPence: Math.max(
      0,
      total((m) => m.more),
    ),
    totalPence: state === 'pending_payment' ? null : (o.proceeds?.grandTotal ?? null),
    shipToCountry: o.recipient?.deliveryAddress?.countryCode ?? null,
    fba,
    cancelRequested:
      state === 'awaiting_dispatch' &&
      items.some(
        (i) =>
          i.cancellation?.cancellationRequest !== undefined &&
          i.cancellation.cancellationExecution === undefined,
      ),
    lines: items.map((i, n) => ({
      lineId: i.orderItemId,
      sku: i.product.sellerSku ?? null,
      quantity: Math.max(1, i.quantityOrdered),
      title: i.product.title ?? null,
      linePricePence: Math.max(0, money[n]?.goods ?? 0),
    })),
    // Refunds come with Amazon's finance reads (M17).
    refunds: [],
    // INV-9, DP-5: nobody's details are kept for a parcel the seller does not send.
    buyer: fba === false ? amazonBuyer(o) : null,
  };
}

function amazonBuyer(o: AmazonOrder): BuyerDetails | null {
  const a = o.recipient?.deliveryAddress;
  const wish = o.recipient?.deliveryPreference;
  if (a === undefined && o.buyer === undefined) return null;
  const given = [a?.companyName, a?.addressLine1, a?.addressLine2, a?.addressLine3].filter(
    (l): l is string => l !== undefined && l.trim() !== '',
  );
  // The vault holds three lines: a fourth joins the third.
  const lines = given.length > 3 ? [...given.slice(0, 2), given.slice(2).join(', ')] : given;
  const instructions = [wish?.dropOffLocation, wish?.addressInstruction]
    .filter((v): v is string => v !== undefined && v.trim() !== '')
    .join('. ');
  const fields = {
    name: a?.name ?? o.buyer?.buyerName,
    email: o.buyer?.buyerEmail,
    phone: a?.phone,
    address_line1: lines[0],
    address_line2: lines[1],
    address_line3: lines[2],
    city: a?.city,
    county: a?.districtOrCounty ?? a?.stateOrRegion,
    postcode: a?.postalCode,
    country: a?.countryCode,
    delivery_instructions: instructions === '' ? undefined : instructions,
  };
  return Object.fromEntries(Object.entries(fields).filter(([, v]) => v !== undefined));
}

/** FA-16: how far back the first order poll of a new account reads. */
const ORDER_BACKFILL_MS = 90 * 86_400_000;

/** The `amazon.orders` stream (INT-8): governor, parser, vault-first prepare, sink (M10). */
export function amazonOrderStream(
  adapter: Pick<ChannelAdapter, 'authenticate'> & OrderSource,
  ingest: Pick<SyncStream<ChannelOrder>, 'sink' | 'prepare'>,
): SyncStream<ChannelOrder> {
  return {
    stream: 'amazon.orders',
    provider: 'amazon',
    api: AMAZON_APIS.orders,
    authApi: AMAZON_APIS.lwa,
    lookbackMs: ORDER_BACKFILL_MS,
    authenticate: (credential) => adapter.authenticate(credential),
    fetchPage: (token, since, page) => adapter.ordersUpdatedSince(token, since, page),
    ...(ingest.prepare === undefined ? {} : { prepare: ingest.prepare }),
    sink: ingest.sink,
  };
}
