import { describe, expect, it } from 'vitest';
import { parseAmazonOrderPage } from './orders.ts';

const gbp = (amount: string) => ({ amount, currencyCode: 'GBP' });
const address = {
  name: 'PIIMARK-Ada Buyer',
  companyName: 'PIIMARK-Ada Ltd',
  addressLine1: 'PIIMARK-1 Marker Lane',
  addressLine2: 'Flat 2',
  city: 'Testville',
  stateOrRegion: 'Testshire',
  postalCode: 'TE1 1ST',
  countryCode: 'GB',
  phone: 'PIIMARK-07000',
};
const item = (over: object = {}) => ({
  orderItemId: 'I1',
  quantityOrdered: 2,
  product: { asin: 'B0TEST', title: 'Bowl', sellerSku: 'SKU-1' },
  proceeds: {
    proceedsTotal: gbp('22.00'),
    breakdowns: [
      { type: 'ITEM', subtotal: gbp('20.00') },
      { type: 'SHIPPING', subtotal: gbp('3.00') },
      { type: 'DISCOUNT', subtotal: gbp('-1.00') },
      {
        type: 'TAX',
        subtotal: gbp('3.67'),
        detailedBreakdowns: [
          { subtype: 'ITEM', value: gbp('3.17') },
          { subtype: 'SHIPPING', value: gbp('0.50') },
        ],
      },
    ],
  },
  ...over,
});
const order = (over: object = {}) => ({
  orderId: '026-0000000-0000001',
  createdTime: '2026-12-17T09:00:00Z',
  lastUpdatedTime: '2026-12-17T10:00:00Z',
  salesChannel: { channelName: 'AMAZON', marketplaceId: 'A1F83G8C2ARO7P' },
  buyer: { buyerName: 'PIIMARK-Ada', buyerEmail: 'PIIMARK-x@marketplace.amazon.co.uk' },
  recipient: {
    deliveryAddress: address,
    deliveryPreference: { dropOffLocation: 'Porch', addressInstruction: 'PIIMARK-blue door' },
  },
  proceeds: { grandTotal: gbp('22.00') },
  fulfillment: {
    fulfillmentStatus: 'UNSHIPPED',
    fulfilledBy: 'MERCHANT',
    shipByWindow: { latestDateTime: '2026-12-18T23:59:59Z' },
  },
  orderItems: [item()],
  ...over,
});
const one = (over: object = {}) => {
  const { orders, setAside } = parseAmazonOrderPage({ orders: [order(over)] });
  expect(setAside).toEqual([]);
  const [o] = orders;
  if (o === undefined) throw new Error('no order');
  return o;
};
const ship = (fulfillmentStatus: string, fulfilledBy?: string) => ({
  fulfillment: { fulfillmentStatus, ...(fulfilledBy === undefined ? {} : { fulfilledBy }) },
});

describe('Amazon orders v2026-01-01 (T-1801)', () => {
  it('[ORD-4][FIN-1] a merchant order: pence, dates, lines, and the buyer in its own block only', () => {
    const o = one();
    expect(o).toMatchObject({
      externalId: '026-0000000-0000001',
      updatedAt: new Date('2026-12-17T10:00:00Z'),
      placedAt: new Date('2026-12-17T09:00:00Z'),
      paidAt: new Date('2026-12-17T09:00:00Z'),
      shipBy: new Date('2026-12-18T23:59:59Z'),
      state: 'awaiting_dispatch',
      status: 'UNSHIPPED/MERCHANT',
      fba: false,
      shippingPence: 300,
      discountPence: 100,
      totalPence: 2200,
      shipToCountry: 'GB',
      lines: [{ lineId: 'I1', sku: 'SKU-1', quantity: 2, title: 'Bowl', linePricePence: 2000 }],
    });
    expect(o.buyer).toEqual({
      name: 'PIIMARK-Ada Buyer',
      email: 'PIIMARK-x@marketplace.amazon.co.uk',
      phone: 'PIIMARK-07000',
      address_line1: 'PIIMARK-Ada Ltd',
      address_line2: 'PIIMARK-1 Marker Lane',
      address_line3: 'Flat 2',
      city: 'Testville',
      county: 'Testshire',
      postcode: 'TE1 1ST',
      country: 'GB',
      delivery_instructions: 'Porch. PIIMARK-blue door',
    });
    expect(JSON.stringify({ ...o, buyer: null })).not.toContain('PIIMARK');
  });

  it('[ORD-9][SHP-9] the delivery service the buyer paid for: Amazon’s own code, and our level when it is known', () => {
    const service = (fulfillmentServiceLevel?: unknown) =>
      one({
        fulfillment: { ...ship('UNSHIPPED', 'MERCHANT').fulfillment, fulfillmentServiceLevel },
      }).deliveryService;
    expect(
      [
        'FREE_ECONOMY',
        'STANDARD',
        'EXPEDITED',
        'NEXT_DAY',
        'SAME_DAY',
        'SCHEDULED',
        // ADR-123: two days is quicker than Amazon's standard and slower than its next day.
        'SECOND_DAY',
        // Faster than standard, but which of ours is not ours to say.
        'PRIORITY',
        'SOMETHING_NEW',
      ].map((code) => service(code)),
    ).toEqual([
      { code: 'FREE_ECONOMY', level: 'economy' },
      { code: 'STANDARD', level: 'standard' },
      { code: 'EXPEDITED', level: 'expedited' },
      { code: 'NEXT_DAY', level: 'next_day' },
      { code: 'SAME_DAY', level: 'same_day' },
      { code: 'SCHEDULED', level: 'scheduled' },
      { code: 'SECOND_DAY', level: 'expedited' },
      { code: 'PRIORITY', level: null },
      { code: 'SOMETHING_NEW', level: null },
    ]);
    // No service, or one that is no code: the order is kept without it.
    expect([undefined, null, '', '  ', 7, 'X'.repeat(101)].map(service)).toEqual(
      Array.from({ length: 6 }, () => null),
    );
  });

  it('[CS-5] the delivery window Amazon promised, when it gives one', () => {
    const [from, to] = ['2026-12-19T00:00:00Z', '2026-12-21T23:59:59Z'];
    const window = (deliverByWindow: object) =>
      one({ fulfillment: { ...ship('SHIPPED', 'MERCHANT').fulfillment, deliverByWindow } });
    expect(window({ earliestDateTime: from, latestDateTime: to }).deliverWindow).toEqual({
      from: new Date(from),
      to: new Date(to),
    });
    expect(window({ latestDateTime: to }).deliverWindow).toEqual({
      from: new Date(to),
      to: new Date(to),
    });
    expect(one()).not.toHaveProperty('deliverWindow');
  });

  it('[INV-9][ORD-4] an FBA order gives no buyer, and one that does not say who ships it gives none either', () => {
    const fba = one(ship('UNSHIPPED', 'AMAZON'));
    expect([fba.fba, fba.buyer]).toEqual([true, null]);
    const unsaid = one(ship('UNSHIPPED'));
    expect([unsaid.fba, unsaid.buyer]).toEqual([null, null]);
    expect(JSON.stringify([fba, unsaid])).not.toContain('PIIMARK');
  });

  it('[ORD-3] each status Amazon gives, and what it means for payment and dispatch', () => {
    const states = [
      'PENDING_AVAILABILITY',
      'PENDING',
      'UNSHIPPED',
      'PARTIALLY_SHIPPED',
      'SHIPPED',
      'CANCELLED',
      'UNFULFILLABLE',
    ].map((s) => {
      const o = one(ship(s, 'MERCHANT'));
      return [s, o.state, o.paidAt !== null, o.cancelledAt !== null];
    });
    expect(states).toEqual([
      ['PENDING_AVAILABILITY', 'pending_payment', false, false],
      ['PENDING', 'pending_payment', false, false],
      ['UNSHIPPED', 'awaiting_dispatch', true, false],
      ['PARTIALLY_SHIPPED', 'awaiting_dispatch', true, false],
      ['SHIPPED', 'dispatched', true, false],
      ['CANCELLED', 'cancelled', false, true],
      ['UNFULFILLABLE', 'cancelled', false, true],
    ]);
    const shipped = {
      ...ship('SHIPPED', 'MERCHANT'),
      packages: [
        {
          packageReferenceId: '1',
          shipTime: '2026-12-18T08:00:00Z',
          packageStatus: { status: 'DELIVERED' },
        },
      ],
    };
    expect(one(shipped)).toMatchObject({
      state: 'delivered',
      dispatchedAt: new Date('2026-12-18T08:00:00Z'),
      deliveredAt: null,
    });
  });

  it('[ORD-3][INV-3] a pending order has no prices yet and is still taken; a cancelled one with its quantities at 0 still cancels', () => {
    const pending = one({
      ...ship('PENDING', 'MERCHANT'),
      proceeds: undefined,
      orderItems: [item({ proceeds: undefined })],
    });
    expect(pending.lines).toMatchObject([{ quantity: 2, linePricePence: 0 }]);
    expect(pending.totalPence).toBeNull();
    const cancelled = one({
      ...ship('CANCELLED', 'MERCHANT'),
      orderItems: [item({ quantityOrdered: 0, proceeds: undefined })],
    });
    expect(cancelled.state).toBe('cancelled');
    expect(cancelled.lines).toHaveLength(1);
  });

  it('[VAT-2][FIN-1] amounts are VAT-inclusive whichever way Amazon states them: its own total decides', () => {
    // The total is goods + delivery - discount + tax: the amounts came without VAT.
    const net = one({
      proceeds: { grandTotal: gbp('25.67') },
      orderItems: [
        item({
          proceeds: {
            ...item().proceeds,
            proceedsTotal: gbp('25.67'),
          },
        }),
      ],
    });
    expect(net).toMatchObject({ shippingPence: 350, discountPence: 100, totalPence: 2567 });
    expect(net.lines[0]?.linePricePence).toBe(2317);
  });

  it('[ORD-4] a buyer’s cancel request shows until it is decided', () => {
    const asked = { cancellationRequest: { requester: 'BUYER' } };
    expect(one({ orderItems: [item({ cancellation: asked })] }).cancelRequested).toBe(true);
    const done = { ...asked, cancellationExecution: { cancelledBy: 'MERCHANT' } };
    expect(one({ orderItems: [item({ cancellation: done })] }).cancelRequested).toBe(false);
  });

  it('[INT-5][TEN-6] one bad order is set aside with its reason, and the rest of the page is kept', () => {
    const page = parseAmazonOrderPage({
      orders: [
        order(),
        order({ orderId: 'EUR-1', proceeds: { grandTotal: { amount: '1', currencyCode: 'EUR' } } }),
        order({ orderId: 'EMPTY-1', orderItems: [] }),
        order({ orderId: 'ODD-1', fulfillment: { fulfillmentStatus: 'TELEPORTED' } }),
        // A parcel Amazon sends for another shop is not an Amazon sale.
        order({ orderId: 'MCF-1', salesChannel: { channelName: 'NON_AMAZON' } }),
      ],
      pagination: { nextToken: 'next-1' },
    });
    expect(page.orders.map((o) => o.externalId)).toEqual(['026-0000000-0000001']);
    expect(page.setAside).toEqual([
      { externalId: 'EUR-1', reason: 'not_gbp' },
      { externalId: 'EMPTY-1', reason: 'no_lines' },
      { externalId: 'ODD-1', reason: 'unreadable' },
    ]);
    expect(page.next).toBe('next-1');
  });
});
