import { ORDER_ID, readTable, reportDay } from './report-table.ts';

/*
 * The report GET_SELLER_FEEDBACK_DATA (CS-4, HLT-6): tab-separated text with one header row.
 * [Verify in testing]: Amazon publishes no schema for it; the columns and the UK's day-first dates
 * are from its documentation. The rater's email is in the file and is never read (HLT-6).
 */

const PARSER = { name: 'seller_feedback', version: 1 } as const;
const COLUMNS = ['date', 'rating', 'comments', 'order id'] as const;
const MAX_COMMENT = 2_000;

export interface AmazonFeedbackRow {
  /** The day it was left, YYYY-MM-DD. */
  leftOn: string;
  stars: number;
  comment: string | null;
  orderId: string;
}

/** A buyer may type a way to reach them; db-main never holds one (invariant 6). */
const withoutContacts = (text: string) =>
  text
    .replace(/[^\s@]+@[^\s@]+\.[^\s@]+/g, '[removed]')
    .replace(/\+?\d(?:[\s()-]*\d){9,14}/g, '[removed]');

export function parseFeedbackReport(text: string): AmazonFeedbackRow[] {
  const { rows, fail } = readTable(PARSER, COLUMNS, text);
  return rows.map((cell) => {
    const leftOn = reportDay(cell('date'));
    if (leftOn === undefined) throw fail('date');
    if (!/^[1-5]$/.test(cell('rating'))) throw fail('rating');
    if (!ORDER_ID.test(cell('order id'))) throw fail('order id');
    return {
      leftOn,
      stars: Number(cell('rating')),
      comment: withoutContacts(cell('comments')).slice(0, MAX_COMMENT) || null,
      orderId: cell('order id'),
    };
  });
}
