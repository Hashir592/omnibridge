import { describe, expect, it } from 'vitest';
import { tokenWatchHandler } from './connections.ts';

const WS = '00000000-0000-4000-8000-000000000001';
const CO = '00000000-0000-4000-8000-0000000000cc';
const A = '00000000-0000-4000-8000-0000000000a1';
const B = '00000000-0000-4000-8000-0000000000b2';
const NOW = new Date('2026-12-03T09:00:00.000Z');
const DAY = 86_400_000;

describe('connections.token_watch (EBAY-5)', () => {
  it('[EBAY-5] a refresh token expiring within 30 days warns the admins once per account; a later one clears it', async () => {
    const notices: string[] = [];
    const handler = tokenWatchHandler({
      connections: {
        refreshExpiries: () =>
          Promise.resolve([
            {
              id: A,
              provider: 'ebay',
              companyId: CO,
              expiresAt: new Date(NOW.getTime() + 30 * DAY),
            },
            {
              id: B,
              provider: 'ebay',
              companyId: CO,
              expiresAt: new Date(NOW.getTime() + 31 * DAY),
            },
          ]),
      },
      notifier: {
        raise: (_ctx, input) => {
          notices.push(`raise ${input.type} ${input.record.id} ${input.companyId ?? ''}`);
          return Promise.resolve({
            id: 'n',
            version: 1,
            created: true,
            escalated: false,
            reopened: false,
          });
        },
        resolve: (_ctx, type, record) => {
          notices.push(`resolve ${type} ${record.id}`);
          return Promise.resolve(true);
        },
      },
      now: () => NOW,
    });
    await handler({ ctx: { workspaceId: WS, companyIds: [] }, payload: {} } as never);
    expect(notices).toEqual([
      `raise channel.auth_expiring ${A} ${CO}`,
      `resolve channel.auth_expiring ${B}`,
    ]);
  });
});
