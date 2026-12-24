import { addDays } from './recurrence.ts';

/*
 * The VAT periods of a company (VQ-1). A period is whole months, except the first one of a new
 * cycle, which starts the day after the last filed period. Days are London days as `YYYY-MM-DD`,
 * both ends included.
 */

export const VAT_CYCLES = ['stagger_1', 'stagger_2', 'stagger_3', 'monthly'] as const;
export type VatCycle = (typeof VAT_CYCLES)[number];

export interface DayRange {
  from: string;
  to: string;
}

export interface VatCycleHistory {
  /** The cycles before the current one, each up to and with `until`, oldest first. */
  past: readonly { until: string; cycle: VatCycle }[];
  current: VatCycle;
}

const iso = (year: number, month: number, day: number): string =>
  new Date(Date.UTC(year, month, day)).toISOString().slice(0, 10);
const parts = (day: string): [year: number, month: number] => [
  Number(day.slice(0, 4)),
  Number(day.slice(5, 7)) - 1,
];

/** The last day of the month `months` after the one of `day`. */
export function monthEnd(day: string, months = 0): string {
  const [year, month] = parts(day);
  return iso(year, month + months + 1, 0);
}

export function monthStart(day: string, months = 0): string {
  const [year, month] = parts(day);
  return iso(year, month + months, 1);
}

/** Months to go until the quarter of `day` ends: stagger 1 ends in Mar, 2 in Jan, 3 in Feb. */
const LAST_MONTH = { stagger_1: 2, stagger_2: 0, stagger_3: 1 } as const;

function natural(cycle: VatCycle, day: string): DayRange {
  if (cycle === 'monthly') return { from: monthStart(day), to: monthEnd(day) };
  const [, month] = parts(day);
  const toGo = (LAST_MONTH[cycle] - (month % 3) + 3) % 3;
  return { from: monthStart(day, toGo - 2), to: monthEnd(day, toGo) };
}

/** The period a day is in. */
export function vatPeriodOf(history: VatCycleHistory, day: string): DayRange {
  let start = '';
  for (const { until, cycle } of history.past) {
    if (day <= until) return within(natural(cycle, day), start, until);
    start = addDays(until, 1);
  }
  return within(natural(history.current, day), start, '9999-12-31');
}

const within = (p: DayRange, start: string, until: string): DayRange => ({
  from: p.from < start ? start : p.from,
  to: p.to > until ? until : p.to,
});

/** Every period from the one `first` is in to the one `last` is in. */
export function vatPeriods(history: VatCycleHistory, first: string, last: string): DayRange[] {
  const out: DayRange[] = [];
  for (let day = first; day <= last;) {
    const period = vatPeriodOf(history, day);
    out.push(period);
    day = addDays(period.to, 1);
  }
  return out;
}

/** When the return and the payment are due: 1 month and 7 days after the period ends. */
export function vatDueOn(to: string): string {
  return addDays(monthEnd(to, 1), 7);
}

/** PL-1: the range to compare with: as many whole months before, or as many days. */
export function rangeBefore({ from, to }: DayRange): DayRange {
  const end = addDays(from, -1);
  if (from === monthStart(from) && to === monthEnd(to)) {
    const [y1, m1] = parts(from);
    const [y2, m2] = parts(to);
    return { from: monthStart(from, -((y2 - y1) * 12 + m2 - m1 + 1)), to: end };
  }
  const days = Math.round((Date.parse(to) - Date.parse(from)) / 86_400_000);
  return { from: addDays(end, -days), to: end };
}
