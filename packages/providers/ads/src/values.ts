/* Reading and writing single values without losing a digit or a penny (invariant 12). */
import { z } from 'zod';

const DECIMAL = /^(\d{1,20})(?:\.(\d{1,40}))?(?:e([+-]?\d{1,3}))?$/i;

/**
 * Pounds as decimal text to pence, moving the point in the text and never through a float. More
 * than two decimals rounds half-up. Undefined for anything else, a minus sign included.
 */
export function penceFromDecimal(text: string): number | undefined {
  const m = DECIMAL.exec(text);
  if (m === null) return undefined;
  const [, whole = '', fraction = '', exponent = '0'] = m;
  const point = whole.length + Number(exponent) + 2;
  if (point < 0) return 0;
  const digits = (whole + fraction).padEnd(point, '0');
  const up = (digits[point] ?? '0') >= '5' ? 1n : 0n;
  const pence = BigInt(digits.slice(0, point) || '0') + up;
  return pence <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(pence) : undefined;
}

/** An amount in pounds, 0 or more, as pence. A JSON number is read by its shortest text. */
export const Pence = z.union([z.number(), z.string()]).transform((value, ctx) => {
  const pence = penceFromDecimal(String(value));
  if (pence !== undefined) return pence;
  ctx.addIssue({ code: 'custom', message: 'money amount' });
  return z.NEVER;
});

/**
 * Pence as the pounds of a request: the point is put into the text, so the JSON says 0.29 and
 * never a long tail of digits.
 */
export function poundsFromPence(pence: number): number {
  if (!Number.isSafeInteger(pence) || pence < 0) throw new Error('Not an amount in whole pence');
  const digits = String(pence).padStart(3, '0');
  return Number(`${digits.slice(0, -2)}.${digits.slice(-2)}`);
}

/** An ID of Amazon's, always text. A bare number is turned into text before the JSON is read. */
export const AmazonId = z.string().regex(/^[^\s\u0000]{1,200}$/);

/** `"profileId": 123` and `"campaign.id": 123`: a key that ends in Id or .id with a bare number. */
const BARE_ID = /"([A-Za-z]+(?:Id|\.id))"(\s*:\s*)(\d+)(?=\s*[,}])/g;

/**
 * Puts quotes round IDs sent as bare numbers. They have up to 19 digits and a JavaScript number
 * holds 15 safely. It cannot touch a text value: quotes inside one are escaped.
 */
export function quoteIds(json: string): string {
  return json.replace(BARE_ID, '"$1"$2"$3"');
}

const londonDay = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'Europe/London',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
});

/** A timestamp as its London day, YYYY-MM-DD (invariant 13). */
export const LondonDay = z.iso.datetime({ offset: true }).transform((value) => {
  const [day = '', month = '', year = ''] = londonDay.format(new Date(value)).split('/');
  return `${year}-${month}-${day}`;
});

/** When a London day, YYYY-MM-DD, starts: at midnight UTC, or an hour before it in summer time. */
export function startOfLondonDay(day: string): string {
  if (!z.iso.date().safeParse(day).success) throw new Error('A day is written YYYY-MM-DD');
  const midnight = `${day}T00:00:00Z`;
  const hourBefore = new Date(Date.parse(midnight) - 3_600_000).toISOString().replace('.000Z', 'Z');
  return LondonDay.parse(hourBefore) === day ? hourBefore : midnight;
}

/** How many items one call takes. Another number is a mistake of ours, so nothing is sent. */
export function checkCount(items: readonly unknown[], most: number): void {
  if (items.length < 1 || items.length > most) {
    throw new Error(
      `Amazon Ads takes 1 to ${String(most)} items a call, not ${String(items.length)}`,
    );
  }
}
