import { penceFromAmount } from '@omnibridge/provider-kit';
import { ORDER_ID, readTable, reportDay } from './report-table.ts';

/*
 * The report GET_FLAT_FILE_RETURNS_DATA_BY_RETURN_DATE (ORD-7): tab-separated text, a row per
 * returned item. [Verify in testing]: Amazon publishes the column names and no sample. Item names,
 * labels and tracking numbers are in the file and are never read.
 */

const PARSER = { name: 'returns', version: 1 } as const;
const COLUMNS = [
  'order id',
  'return request date',
  'return request status',
  'amazon rma id',
  'currency code',
  'a-to-z claim',
  'merchant sku',
  'return reason',
  'refunded amount',
] as const;

export interface AmazonReturnRow {
  orderId: string;
  /** Amazon's return number; empty when it gave none. */
  rma: string;
  /** The day the buyer asked, YYYY-MM-DD. */
  requestedOn: string;
  status: string;
  /** Amazon's reason code. */
  reason: string | null;
  skus: string[];
  /** What was refunded with the return, in pence; 0 for nothing. */
  refundedPence: number;
  aToZ: boolean;
}

/** One per order and return number: a return of several items is several rows of the report. */
export function parseReturnsReport(text: string): AmazonReturnRow[] {
  const { rows, fail } = readTable(PARSER, COLUMNS, text);
  const flag = new Map([
    ['y', true],
    ['yes', true],
    ['true', true],
    ['n', false],
    ['no', false],
    ['false', false],
    ['', false],
  ]);
  const byReturn = new Map<string, AmazonReturnRow>();
  for (const cell of rows) {
    const orderId = cell('order id');
    if (!ORDER_ID.test(orderId)) throw fail('order id');
    const requestedOn = reportDay(cell('return request date'));
    if (requestedOn === undefined) throw fail('return request date');
    const status = cell('return request status').slice(0, 100);
    if (status === '') throw fail('return request status');
    const aToZ = flag.get(cell('a-to-z claim').toLowerCase());
    if (aToZ === undefined) throw fail('a-to-z claim');
    const amount = cell('refunded amount');
    let refundedPence = 0;
    if (amount !== '') {
      try {
        refundedPence = penceFromAmount(amount);
      } catch {
        throw fail('refunded amount');
      }
      // GBP only (TEN-6).
      if (refundedPence > 0 && cell('currency code') !== 'GBP') throw fail('currency code');
    }
    const rma = cell('amazon rma id').slice(0, 100);
    const sku = cell('merchant sku').slice(0, 200);
    const key = `${orderId} ${rma}`;
    const one = byReturn.get(key) ?? {
      orderId,
      rma,
      requestedOn,
      status,
      reason: cell('return reason').slice(0, 200) || null,
      skus: [],
      refundedPence: 0,
      aToZ: false,
    };
    byReturn.set(key, {
      ...one,
      skus: sku === '' || one.skus.includes(sku) ? one.skus : [...one.skus, sku],
      refundedPence: one.refundedPence + refundedPence,
      aToZ: one.aToZ || aToZ,
    });
  }
  return [...byReturn.values()];
}
