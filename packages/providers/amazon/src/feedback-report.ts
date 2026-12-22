import { ProviderParserError } from '@omnibridge/provider-kit';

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

const fail = (path: string) => new ProviderParserError('amazon', PARSER.name, PARSER.version, path);

/** `20/12/26`, `20/12/2026` or `2026-12-20`; undefined for a day that does not exist. */
function isoDay(text: string): string | undefined {
  const uk = /^(\d{1,2})\/(\d{1,2})\/(\d{2}|\d{4})$/.exec(text);
  const iso = uk
    ? `${(uk[3] ?? '').padStart(4, '20')}-${(uk[2] ?? '').padStart(2, '0')}-${(uk[1] ?? '').padStart(2, '0')}`
    : text;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(iso)) return undefined;
  const at = new Date(`${iso}T00:00:00.000Z`);
  return !Number.isNaN(at.getTime()) && at.toISOString().startsWith(iso) ? iso : undefined;
}

/** A buyer may type a way to reach them; db-main never holds one (invariant 6). */
const withoutContacts = (text: string) =>
  text
    .replace(/[^\s@]+@[^\s@]+\.[^\s@]+/g, '[removed]')
    .replace(/\+?\d(?:[\s()-]*\d){9,14}/g, '[removed]');

export function parseFeedbackReport(text: string): AmazonFeedbackRow[] {
  const [header = '', ...lines] = text.replace(/^\uFEFF/, '').split(/\r?\n/);
  const names = header.split('\t').map((name) => name.trim().toLowerCase());
  const at = new Map(names.map((name, i) => [name, i] as const));
  for (const column of COLUMNS) if (!at.has(column)) throw fail(column);

  return lines
    .filter((line) => line.trim() !== '')
    .map((line) => {
      const cells = line.split('\t');
      const cell = (name: (typeof COLUMNS)[number]) =>
        (cells[at.get(name) ?? -1] ?? '').replaceAll('\u0000', '').trim();
      const leftOn = isoDay(cell('date'));
      if (leftOn === undefined) throw fail('date');
      if (!/^[1-5]$/.test(cell('rating'))) throw fail('rating');
      if (!/^\d{3}-\d{7}-\d{7}$/.test(cell('order id'))) throw fail('order id');
      return {
        leftOn,
        stars: Number(cell('rating')),
        comment: withoutContacts(cell('comments')).slice(0, MAX_COMMENT) || null,
        orderId: cell('order id'),
      };
    });
}
