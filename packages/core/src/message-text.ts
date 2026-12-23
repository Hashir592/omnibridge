const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;

/** The text of a conversation goes this long after something was last written in it (PRD 7.3). */
export const MESSAGE_TEXT_DAYS = 30;
/** And never later than this after it was written, however long the conversation goes on (ADR-110). */
export const MESSAGE_TEXT_MAX_DAYS = 90;

/**
 * When a message's text goes. The 90 days end at the start of a day (UTC) and two hours early: the
 * hourly expiry run then has it before they are over, and a long thread has few different dates.
 */
export function messageTextExpiry(writtenAt: Date, lastMessageAt: Date): Date {
  const most = writtenAt.getTime() + MESSAGE_TEXT_MAX_DAYS * DAY_MS - 2 * HOUR_MS;
  return new Date(
    Math.min(
      lastMessageAt.getTime() + MESSAGE_TEXT_DAYS * DAY_MS,
      Math.floor(most / DAY_MS) * DAY_MS,
    ),
  );
}
