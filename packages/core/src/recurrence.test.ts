import { describe, expect, it } from 'vitest';
import { addDays, firstOccurrenceOnOrAfter, occurrenceDate, pastRetention } from './recurrence.ts';

describe('recurring dates (REC-1, REC-3)', () => {
  it('[REC-1] daily, weekly, monthly, quarterly and yearly from the start date', () => {
    expect(occurrenceDate('daily', '2026-12-30', 3)).toBe('2027-01-02');
    expect(occurrenceDate('weekly', '2026-12-09', 2)).toBe('2026-12-23');
    expect(occurrenceDate('monthly', '2026-11-15', 2)).toBe('2027-01-15');
    expect(occurrenceDate('quarterly', '2026-01-31', 1)).toBe('2026-04-30');
    expect(occurrenceDate('yearly', '2026-03-01', 1)).toBe('2027-03-01');
    expect(occurrenceDate('monthly', '2026-11-15', 0)).toBe('2026-11-15');
  });

  it('[REC-1] a monthly entry on the 31st falls on the last day of shorter months and never drifts', () => {
    const dates = [0, 1, 2, 3].map((n) => occurrenceDate('monthly', '2027-01-31', n));
    expect(dates).toEqual(['2027-01-31', '2027-02-28', '2027-03-31', '2027-04-30']);
    expect(occurrenceDate('monthly', '2028-01-31', 1)).toBe('2028-02-29');
    expect(occurrenceDate('yearly', '2028-02-29', 1)).toBe('2029-02-28');
    expect(occurrenceDate('yearly', '2028-02-29', 4)).toBe('2032-02-29');
  });

  it('[REC-3] resuming starts at the first date on or after today; missed dates are skipped', () => {
    expect(firstOccurrenceOnOrAfter('monthly', '2026-01-10', '2026-12-09')).toBe(11);
    expect(occurrenceDate('monthly', '2026-01-10', 11)).toBe('2026-12-10');
    expect(firstOccurrenceOnOrAfter('monthly', '2026-01-10', '2026-12-10')).toBe(11);
    expect(firstOccurrenceOnOrAfter('daily', '2026-12-01', '2026-11-01')).toBe(0);
    expect(firstOccurrenceOnOrAfter('weekly', '2026-12-01', '2026-12-09')).toBe(2);
  });

  it('[REC-1] day arithmetic crosses months, years and leap days', () => {
    expect(addDays('2026-12-31', 1)).toBe('2027-01-01');
    expect(addDays('2028-02-28', 1)).toBe('2028-02-29');
    expect(addDays('2026-03-01', -1)).toBe('2026-02-28');
  });

  it('[EXP-6] six years end on the same day of the year, as the database counts them', () => {
    expect(pastRetention('2020-12-16', '2026-12-15')).toBe(false);
    expect(pastRetention('2020-12-15', '2026-12-15')).toBe(true);
    expect(pastRetention('2020-02-29', '2026-02-27')).toBe(false);
    expect(pastRetention('2020-02-29', '2026-02-28')).toBe(true);
  });

  it('[REC-1] refuses a date that is not a real day and a negative index', () => {
    expect(() => occurrenceDate('monthly', '2026-02-30', 0)).toThrow(RangeError);
    expect(() => occurrenceDate('monthly', '2026-02-01', -1)).toThrow(RangeError);
  });
});
