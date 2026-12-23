import { describe, expect, it } from 'vitest';
import { messageTextExpiry } from './message-text.ts';

const DAY = 86_400_000;
const at = (iso: string) => new Date(iso);

describe('when a message’s text goes (PRD 7.3, CS-2, DP-5)', () => {
  it('[CS-2] 30 days after the last message, while that is within 90 days of its own', () => {
    const last = at('2026-03-01T10:15:00Z');
    expect(messageTextExpiry(last, last)).toEqual(at('2026-03-31T10:15:00Z'));
    expect(messageTextExpiry(at('2026-01-10T09:00:00Z'), last)).toEqual(at('2026-03-31T10:15:00Z'));
  });

  it('[CS-2][DP-5] never later than 90 days after it was written, with an hour to spare for the run', () => {
    const last = at('2026-12-01T00:00:00Z');
    for (const time of ['00:00:00', '00:30:00', '02:00:00', '12:00:00', '23:59:59']) {
      const written = at(`2026-09-10T${time}Z`);
      const kept = messageTextExpiry(written, last).getTime() - written.getTime();
      expect(kept).toBeLessThanOrEqual(90 * DAY - 2 * 3_600_000);
      expect(kept).toBeGreaterThan(88 * DAY);
    }
  });
});
