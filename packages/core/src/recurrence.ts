/**
 * The dates of a recurring expense (REC-1). Dates are London calendar days as `YYYY-MM-DD`. Every
 * date is worked out from the start day, so a monthly entry on the 31st falls on the last day of a
 * shorter month and returns to the 31st after it.
 */
export const RECURRING_FREQUENCIES = ['daily', 'weekly', 'monthly', 'quarterly', 'yearly'] as const;
export type RecurringFrequency = (typeof RECURRING_FREQUENCIES)[number];

const DAY_MS = 86_400_000;
const STEP_DAYS = { daily: 1, weekly: 7 } as const;
const STEP_MONTHS = { monthly: 1, quarterly: 3, yearly: 12 } as const;

function parse(day: string): Date {
  const date = new Date(`${day}T00:00:00Z`);
  if (Number.isNaN(date.getTime()) || date.toISOString().slice(0, 10) !== day) {
    throw new RangeError('not a calendar day');
  }
  return date;
}

export function addDays(day: string, days: number): string {
  return new Date(parse(day).getTime() + days * DAY_MS).toISOString().slice(0, 10);
}

/** The nth date, counting the start day as 0. */
export function occurrenceDate(frequency: RecurringFrequency, startDay: string, n: number): string {
  if (!Number.isInteger(n) || n < 0) throw new RangeError('the index is a whole number from 0');
  if (frequency === 'daily' || frequency === 'weekly') {
    return addDays(startDay, n * STEP_DAYS[frequency]);
  }
  const start = parse(startDay);
  const month = start.getUTCMonth() + n * STEP_MONTHS[frequency];
  const lastDay = new Date(Date.UTC(start.getUTCFullYear(), month + 1, 0)).getUTCDate();
  return new Date(Date.UTC(start.getUTCFullYear(), month, Math.min(start.getUTCDate(), lastDay)))
    .toISOString()
    .slice(0, 10);
}

/**
 * PRD 7.3: whether a record kept for `months` from `day` is already due for deletion on `today`.
 * The same calendar sum as the database's `day + interval`.
 */
export function pastRetention(day: string, today: string, months = 72): boolean {
  return occurrenceDate('monthly', day, months) <= today;
}

/** The index of the first date on or after `day`: where a resumed template starts again (REC-3). */
export function firstOccurrenceOnOrAfter(
  frequency: RecurringFrequency,
  startDay: string,
  day: string,
): number {
  const start = parse(startDay);
  const target = parse(day);
  if (target <= start) return 0;
  // A safe lower bound, then at most two steps forward.
  let n: number;
  if (frequency === 'daily' || frequency === 'weekly') {
    n = Math.floor((target.getTime() - start.getTime()) / DAY_MS / STEP_DAYS[frequency]);
  } else {
    const months =
      (target.getUTCFullYear() - start.getUTCFullYear()) * 12 +
      target.getUTCMonth() -
      start.getUTCMonth();
    n = Math.floor(months / STEP_MONTHS[frequency]);
  }
  while (occurrenceDate(frequency, startDay, n) < day) n += 1;
  return n;
}
