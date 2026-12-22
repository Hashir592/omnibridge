import { ProviderParserError } from '@omnibridge/provider-kit';
import { describe, expect, it } from 'vitest';
import { parseReturnsReport } from './returns-report.ts';

const COLUMNS = [
  'Order ID',
  'Return request date',
  'Return request status',
  'Amazon RMA ID',
  'Currency code',
  'Tracking ID',
  'A-to-Z Claim',
  'Merchant SKU',
  'Item Name',
  'Return Reason',
  'Refunded Amount',
];
const row = (over: Record<string, string> = {}) => {
  const cells: Record<string, string> = {
    'Order ID': '026-0000001-0000001',
    'Return request date': '09-Dec-2026',
    'Return request status': 'Approved',
    'Amazon RMA ID': 'RMA-1',
    'Currency code': 'GBP',
    'Tracking ID': 'PIIMARK-tracking',
    'A-to-Z Claim': 'N',
    'Merchant SKU': 'SKU-1',
    'Item Name': 'PIIMARK-item',
    'Return Reason': 'CR-UNWANTED_ITEM',
    'Refunded Amount': '',
    ...over,
  };
  return COLUMNS.map((c) => cells[c] ?? '').join('\t');
};
const file = (...rows: string[]) => [COLUMNS.join('\t'), ...rows, ''].join('\r\n');

describe('the returns report (ORD-7)', () => {
  it('[ORD-7][FIN-1] one return per order and return number: its SKUs together, pence added, any claim counts', () => {
    const rows = parseReturnsReport(
      file(
        row({ 'Refunded Amount': '12.5' }),
        row({ 'Merchant SKU': 'SKU-2', 'Refunded Amount': '0.49', 'A-to-Z Claim': 'Y' }),
        row({ 'Merchant SKU': 'SKU-2' }),
        row({ 'Amazon RMA ID': 'RMA-2', 'Return Reason': '' }),
      ),
    );
    const one = {
      orderId: '026-0000001-0000001',
      requestedOn: '2026-12-09',
      status: 'Approved',
    };
    expect(rows).toEqual([
      {
        ...one,
        rma: 'RMA-1',
        reason: 'CR-UNWANTED_ITEM',
        skus: ['SKU-1', 'SKU-2'],
        refundedPence: 1299,
        aToZ: true,
      },
      { ...one, rma: 'RMA-2', reason: null, skus: ['SKU-1'], refundedPence: 0, aToZ: false },
    ]);
    expect(JSON.stringify(rows)).not.toContain('PIIMARK');
  });

  it('[HLT-4][TEN-6] a value it does not know fails the parser by its column, never its value', () => {
    const fails = (over: Record<string, string>) => {
      try {
        parseReturnsReport(file(row(over)));
      } catch (err) {
        if (err instanceof ProviderParserError) return err.path;
      }
      return undefined;
    };
    expect(fails({ 'Order ID': 'PIIMARK' })).toBe('order id');
    expect(fails({ 'Return request date': '31-Feb-2026' })).toBe('return request date');
    expect(fails({ 'Return request status': '' })).toBe('return request status');
    expect(fails({ 'A-to-Z Claim': 'maybe' })).toBe('a-to-z claim');
    expect(fails({ 'Refunded Amount': '-1.00' })).toBe('refunded amount');
    expect(fails({ 'Refunded Amount': '1.00', 'Currency code': 'EUR' })).toBe('currency code');
    expect(() => parseReturnsReport('Order ID\tSomething\n')).toThrow(/return request date/);
  });
});
