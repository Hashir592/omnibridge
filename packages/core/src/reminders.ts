import { addDays, firstOccurrenceOnOrAfter, occurrenceDate } from './recurrence.ts';
import { londonDate, londonInstant } from './time.ts';

/**
 * When a reminder is due (TOOL-1, ADR-114 7). It keeps the day and the time it was given, on the
 * London clock: a daily one at 09:00 stays at 09:00 when the clocks change, and a monthly one on
 * the 31st falls on the last day of a shorter month, then on the 31st again.
 */
export const REMINDER_RECURRENCES = ['none', 'daily', 'weekly', 'monthly', 'yearly'] as const;
export type ReminderRecurrence = (typeof REMINDER_RECURRENCES)[number];

export const REMINDER_SNOOZES = ['hour', 'tomorrow', 'next_week'] as const;
export type ReminderSnooze = (typeof REMINDER_SNOOZES)[number];

const HOUR_MS = 3_600_000;

/**
 * The first time after `after`, or undefined when it does not repeat. Missed times in between are
 * passed over, so they never pile up.
 */
export function nextReminder(
  recurrence: ReminderRecurrence,
  startDay: string,
  time: string,
  after: Date,
): { day: string; at: Date } | undefined {
  if (recurrence === 'none') return undefined;
  for (let n = firstOccurrenceOnOrAfter(recurrence, startDay, londonDate(after)); ; n += 1) {
    const day = occurrenceDate(recurrence, startDay, n);
    const at = londonInstant(day, time);
    if (at > after) return { day, at };
  }
}

/**
 * An hour after `from`, or 1 or 7 days after its day at the reminder's own time. `from` is now, or
 * the due time while that is still to come, so a snooze never brings a reminder forward.
 */
export function snoozedUntil(snooze: ReminderSnooze, time: string, from: Date): Date {
  if (snooze === 'hour') return new Date(from.getTime() + HOUR_MS);
  return londonInstant(addDays(londonDate(from), snooze === 'tomorrow' ? 1 : 7), time);
}
