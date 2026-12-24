import { describe, expect, it } from 'vitest';
import { nextReminder, snoozedUntil, type ReminderRecurrence } from './reminders.ts';
import { formatLondonDateTime, londonInstant } from './time.ts';

/** The next `count` times after the first, each completed right at its own time. */
function series(recurrence: ReminderRecurrence, day: string, time: string, count: number) {
  const out: string[] = [];
  let at = londonInstant(day, time);
  for (let i = 0; i < count; i += 1) {
    const next = nextReminder(recurrence, day, time, at);
    if (next === undefined) break;
    out.push(formatLondonDateTime(next.at));
    at = next.at;
  }
  return out;
}

describe('when a reminder is due (T-1401, ADR-114 7)', () => {
  it('[TOOL-1] a daily one stays at its time on the London clock when the clocks change', () => {
    // Summer time starts on 28/03/2027 and ends on 31/10/2027.
    expect(series('daily', '2027-03-26', '09:00', 3)).toEqual([
      '27/03/2027 09:00',
      '28/03/2027 09:00',
      '29/03/2027 09:00',
    ]);
    expect(series('daily', '2027-10-29', '09:00', 3)).toEqual([
      '30/10/2027 09:00',
      '31/10/2027 09:00',
      '01/11/2027 09:00',
    ]);
    expect(londonInstant('2027-03-27', '09:00').toISOString()).toBe('2027-03-27T09:00:00.000Z');
    expect(londonInstant('2027-03-28', '09:00').toISOString()).toBe('2027-03-28T08:00:00.000Z');
  });

  it('[TOOL-1] a time the clocks jump over becomes the hour after, and one that comes twice is due once', () => {
    expect(series('daily', '2027-03-27', '01:30', 2)).toEqual([
      '28/03/2027 02:30',
      '29/03/2027 01:30',
    ]);
    expect(londonInstant('2027-10-31', '01:30').toISOString()).toBe('2027-10-31T00:30:00.000Z');
    expect(series('daily', '2027-10-30', '01:30', 2)).toEqual([
      '31/10/2027 01:30',
      '01/11/2027 01:30',
    ]);
    // Completed in the second 01:30: the next one is tomorrow's, not this morning's again.
    const second = new Date('2027-10-31T01:30:00Z');
    expect(nextReminder('daily', '2027-10-30', '01:30', second)?.day).toBe('2027-11-01');
  });

  it('[TOOL-1] a monthly one on the 31st falls on the last day of a short month, then on the 31st', () => {
    expect(series('monthly', '2027-12-31', '08:00', 4)).toEqual([
      '31/01/2028 08:00',
      '29/02/2028 08:00',
      '31/03/2028 08:00',
      '30/04/2028 08:00',
    ]);
  });

  it('[TOOL-1] a yearly one on 29 February falls on the 28th until the next leap year', () => {
    expect(series('yearly', '2028-02-29', '08:00', 4)).toEqual([
      '28/02/2029 08:00',
      '28/02/2030 08:00',
      '28/02/2031 08:00',
      '29/02/2032 08:00',
    ]);
  });

  it('[TOOL-1] missed times are passed over, and the weekday stays', () => {
    const after = new Date('2027-05-20T12:00:00Z');
    expect(nextReminder('weekly', '2027-01-04', '10:00', after)?.day).toBe('2027-05-24');
    expect(nextReminder('daily', '2027-01-04', '10:00', after)?.day).toBe('2027-05-21');
    // Later the same day still counts.
    expect(nextReminder('daily', '2027-01-04', '18:00', after)?.day).toBe('2027-05-20');
    expect(nextReminder('none', '2027-01-04', '10:00', after)).toBeUndefined();
  });

  it('[TOOL-1] a snooze is an hour, or tomorrow or next week at its own time', () => {
    const until = (s: Parameters<typeof snoozedUntil>[0], from: string) =>
      formatLondonDateTime(snoozedUntil(s, '09:00', new Date(from)));
    expect(until('hour', '2027-06-01T10:20:00Z')).toBe('01/06/2027 12:20');
    expect(until('tomorrow', '2027-06-01T10:20:00Z')).toBe('02/06/2027 09:00');
    expect(until('next_week', '2027-06-01T10:20:00Z')).toBe('08/06/2027 09:00');
    // Over the night the clocks change, and just after midnight in London.
    expect(until('tomorrow', '2027-03-27T12:00:00Z')).toBe('28/03/2027 09:00');
    expect(until('tomorrow', '2027-06-01T23:30:00Z')).toBe('03/06/2027 09:00');
  });
});
