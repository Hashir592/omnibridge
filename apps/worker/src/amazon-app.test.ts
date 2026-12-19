import { describe, expect, it } from 'vitest';
import { watchAmazonApp } from './amazon-app.ts';

const DAY = 86_400_000;
const SET = new Date('2026-06-01T09:00:00.000Z');

/** The Amazon app's own limits, for platform admins (T-1801). */
describe('Amazon app watch (AMZ-2, AMZ-10)', () => {
  const run = async (input: { setAt?: Date; days: number; used: number }) => {
    const calls: string[] = [];
    const result = await watchAmazonApp({
      secrets: { setAt: () => Promise.resolve(input.setAt) },
      count: { authorisationsUsed: () => Promise.resolve(input.used) },
      notifier: {
        raisePlatform: (_ctx, r) => {
          calls.push(`raise ${r.type} ${r.record.kind}:${r.record.id}`);
          return Promise.resolve({
            id: '1',
            version: 1,
            created: true,
            escalated: false,
            reopened: false,
          });
        },
        resolvePlatform: (_ctx, type, record) => {
          calls.push(`resolve ${type} ${record.kind}:${record.id}`);
          return Promise.resolve(false);
        },
      },
      now: new Date(SET.getTime() + input.days * DAY),
    });
    return { calls, result };
  };

  it('[AMZ-10] the LWA secret is reminded on days 150, 165 and 173, each its own notice; a new secret clears them', async () => {
    expect((await run({ setAt: SET, days: 149.9, used: 0 })).result.reminders).toBe(0);
    const day150 = await run({ setAt: SET, days: 150, used: 0 });
    expect(day150.calls.slice(0, 3)).toEqual([
      'raise platform.amazon_secret_rotation amazon_lwa_secret:150',
      'resolve platform.amazon_secret_rotation amazon_lwa_secret:165',
      'resolve platform.amazon_secret_rotation amazon_lwa_secret:173',
    ]);
    expect((await run({ setAt: SET, days: 166, used: 0 })).result.reminders).toBe(2);
    expect((await run({ setAt: SET, days: 173, used: 0 })).calls.slice(0, 3)).toEqual([
      'raise platform.amazon_secret_rotation amazon_lwa_secret:150',
      'raise platform.amazon_secret_rotation amazon_lwa_secret:165',
      'raise platform.amazon_secret_rotation amazon_lwa_secret:173',
    ]);
    // No secret set, or one set today (promoted): nothing is due, every reminder resolves.
    for (const setAt of [undefined, new Date(SET.getTime() + 173 * DAY)]) {
      const none = await run(
        setAt === undefined ? { days: 173, used: 0 } : { setAt, days: 173, used: 0 },
      );
      expect(none.result.reminders).toBe(0);
      expect(none.calls.filter((c) => c.startsWith('raise'))).toEqual([]);
    }
  });

  it('[AMZ-2] authorisations warn platform admins at 20 of 25, and clear below 20', async () => {
    expect((await run({ days: 0, used: 19 })).calls.at(-1)).toBe(
      'resolve platform.amazon_auth_limit amazon_app:20',
    );
    for (const used of [20, 25]) {
      expect((await run({ days: 0, used })).calls.at(-1)).toBe(
        'raise platform.amazon_auth_limit amazon_app:20',
      );
    }
  });
});
