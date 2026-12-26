import { describe, expect, it } from 'vitest';
import { parseAmazonPayouts, parseAmazonTransactions } from './index.ts';

const gbp = (currencyAmount: number) => ({ currencyCode: 'GBP', currencyAmount });
const part = (breakdownType: string, amount: number, ...breakdowns: unknown[]) => ({
  breakdownType,
  breakdownAmount: gbp(amount),
  ...(breakdowns.length === 0 ? {} : { breakdowns }),
});
const shipment = {
  transactionId: 'A-1',
  transactionType: 'Shipment',
  transactionStatus: 'RELEASED',
  description: 'PIIMARK-description',
  postedDate: '2026-12-01T10:00:00.000Z',
  totalAmount: gbp(16.47),
  relatedIdentifiers: [
    { relatedIdentifierName: 'ORDER_ID', relatedIdentifierValue: '202-1' },
    { relatedIdentifierName: 'FINANCIAL_EVENT_GROUP_ID', relatedIdentifierValue: 'G-1' },
  ],
  breakdowns: [
    part('Sales', 20, part('ProductCharges', 20)),
    part(
      'Expenses',
      -3.53,
      part('AmazonFees', -3.53, part('Commission', -3.06), part('FBAPerUnitFulfillmentFee', -0.4)),
    ),
  ],
};
const read = (...transactions: unknown[]) => parseAmazonTransactions({ payload: { transactions } });
const partsOf = (...t: unknown[]) => read(...t).items.flatMap((x) => x.parts);
const rows = (...t: unknown[]) => partsOf(...t).map((e) => [e.line, e.amount, e.vat]);

describe('Amazon finances (FEE-1, FEE-4, ADR-112)', () => {
  it('[FEE-1][FEE-4] a shipment is its sale and each fee Amazon names, to the penny', () => {
    expect(rows(shipment)).toEqual([
      ['fee:Commission', -306, null],
      ['fee:FBAPerUnitFulfillmentFee', -40, null],
      // 7p of the fees has no name of its own: listed, and nobody decided its VAT.
      ['fee:AmazonFees', -7, null],
      ['sale:Shipment', 2000, null],
    ]);
    expect(read(shipment).items[0]).toMatchObject({
      transactionRef: 'A-1',
      orderRef: '202-1',
      payoutRef: 'G-1',
    });
    expect(JSON.stringify(read(shipment))).not.toContain('PIIMARK');
  });

  it('[FEE-2] a fee whose VAT Amazon gives keeps it', () => {
    const t = {
      ...shipment,
      totalAmount: gbp(-12),
      transactionType: 'ServiceFee',
      breakdowns: [
        part('Fees', -12, part('Subscription', -12, part('Base', -10), part('Tax', -2))),
      ],
    };
    expect(rows(t)).toEqual([['fee:Subscription', -1200, -200]]);
  });

  it('[FEE-1] a charge without a breakdown is one fee; a refund and a reserve say what they are', () => {
    const plain = (transactionType: string, amount: number) => ({
      ...shipment,
      transactionType,
      totalAmount: gbp(amount),
      breakdowns: null,
    });
    expect(rows(plain('StorageFee', -1.1))).toEqual([['fee:StorageFee', -110, null]]);
    expect(rows(plain('Refund', -20))).toEqual([['refund:Refund', -2000, null]]);
    expect(rows(plain('ReserveCredit', 5))).toEqual([['reserve:ReserveCredit', 500, null]]);
    expect(rows(plain('Adjustment', 5))).toEqual([['other:Adjustment', 500, null]]);
  });

  it('[FEE-1] money Amazon still holds back, and the payout itself, are no rows', () => {
    expect(rows({ ...shipment, transactionStatus: 'DEFERRED' })).toEqual([]);
    expect(rows({ ...shipment, transactionStatus: 'DEFERRED_RELEASED' })).toHaveLength(4);
    expect(rows({ ...shipment, transactionType: 'Transfer', breakdowns: [] })).toEqual([]);
  });

  it('[FEE-1] a transaction that is nothing any more is still said, without rows; an unread or a held one is not', () => {
    const zero = { ...shipment, totalAmount: gbp(0), breakdowns: [] };
    expect(read(zero).items).toEqual([
      {
        transactionRef: 'A-1',
        orderRef: '202-1',
        payoutRef: 'G-1',
        postedAt: new Date('2026-12-01T10:00:00.000Z'),
        parts: [],
      },
    ]);
    expect(read({ ...zero, transactionStatus: 'DEFERRED' }).items).toEqual([]);
    expect(read({ ...zero, transactionType: 'Transfer' }).items).toEqual([]);
    expect(
      read({ ...zero, totalAmount: { currencyCode: 'EUR', currencyAmount: 0 } }).items,
    ).toEqual([]);
  });

  it('[FIN-1][INT-5] an amount is read by its text; another currency or a third decimal is counted', () => {
    const at = (totalAmount: unknown) =>
      read({ ...shipment, transactionType: 'Adjustment', breakdowns: null, totalAmount });
    // 1.1 * 100 and 0.29 * 100 are not whole numbers in floating point.
    for (const [n, pence] of [
      [1.1, 110],
      [0.29, 29],
      [-1234567.89, -123456789],
    ] as const)
      expect(at(gbp(n)).items[0]?.parts[0]?.amount).toBe(pence);
    expect(at(gbp(1.005)).setAside).toEqual([{ externalId: 'A-1', reason: 'unreadable' }]);
    expect(at({ currencyCode: 'EUR', currencyAmount: 1 }).setAside).toEqual([
      { externalId: 'A-1', reason: 'not_gbp' },
    ]);
  });

  it('[FIN-4][SEC-5][INT-5] an ID with white space or an @ is set aside and counted, never kept', () => {
    const related = (relatedIdentifierName: string, relatedIdentifierValue: string) => ({
      ...shipment,
      relatedIdentifiers: [{ relatedIdentifierName, relatedIdentifierValue }],
    });
    const { items, setAside } = read(
      { ...shipment, transactionId: 'Jane Example' },
      related('ORDER_ID', 'jane@example.test'),
      related('FINANCIAL_EVENT_GROUP_ID', 'G 1'),
    );
    expect(items).toEqual([]);
    expect(setAside.map((s) => s.reason)).toEqual(Array(3).fill('unreadable'));
    // An ID that is not stored is not looked at.
    expect(read(related('SHIPMENT_NOTE', 'two words')).setAside).toEqual([]);
    const group = { FinancialEventGroupId: 'G 1', ProcessingStatus: 'Closed' };
    expect(
      parseAmazonPayouts({ payload: { FinancialEventGroupList: [group] } }).setAside,
    ).toHaveLength(1);
  });

  it('[FEE-1] an empty page can have a next one', () => {
    expect(parseAmazonTransactions({ payload: { nextToken: 'n', transactions: [] } })).toEqual({
      items: [],
      next: 'n',
      setAside: [],
    });
  });

  it('[FEE-4][FIN-4] a payout keeps its state, period and amounts, never the bank account', () => {
    const group = {
      FinancialEventGroupId: 'G-1',
      ProcessingStatus: 'Closed',
      FundTransferStatus: 'Succeeded',
      OriginalTotal: { CurrencyCode: 'GBP', CurrencyAmount: 100.5 },
      BeginningBalance: { CurrencyCode: 'GBP', CurrencyAmount: 2.25 },
      FundTransferDate: '2026-12-10T10:00:00.000Z',
      TraceId: 'PIIMARK-trace',
      AccountTail: 'PIIMARK-1234',
      FinancialEventGroupStart: '2026-11-26T10:00:00.000Z',
      FinancialEventGroupEnd: '2026-12-10T09:00:00.000Z',
    };
    const page = (g: object) =>
      parseAmazonPayouts({ payload: { FinancialEventGroupList: [{ ...group, ...g }] } }).items[0];
    expect(page({})).toEqual({
      payoutRef: 'G-1',
      state: 'paid',
      net: 10050,
      opening: 225,
      periodFrom: new Date(group.FinancialEventGroupStart),
      periodTo: new Date(group.FinancialEventGroupEnd),
      paidAt: new Date(group.FundTransferDate),
    });
    expect(page({ ProcessingStatus: 'Open' })).toMatchObject({ state: 'open', paidAt: null });
    expect(page({ FundTransferStatus: 'Failed' })).toMatchObject({ state: 'failed' });
    expect(page({ FundTransferStatus: undefined })).toMatchObject({ state: 'on_its_way' });
  });
});
