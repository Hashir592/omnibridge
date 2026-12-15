export const RECURRING_FREQUENCIES = ['daily', 'weekly', 'monthly', 'quarterly', 'yearly'] as const;
export type RecurringFrequency = (typeof RECURRING_FREQUENCIES)[number];

export const addDays: (day: string, days: number) => string = () => {
  throw new Error('T-1601: not built');
};

export const occurrenceDate: (f: RecurringFrequency, anchor: string, n: number) => string = () => {
  throw new Error('T-1601: not built');
};

export const firstOccurrenceOnOrAfter: (
  f: RecurringFrequency,
  anchor: string,
  day: string,
) => number = () => {
  throw new Error('T-1601: not built');
};
