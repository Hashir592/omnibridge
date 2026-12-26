import { createLogger } from '@omnibridge/logger';
import { describe, expect, it } from 'vitest';
import { sweepHousekeeping } from './housekeeping.ts';

describe('the daily housekeeping sweep', () => {
  it('[PLAT-2][DEL-1] an archived workspace keeps its retention jobs and gets the end of its connections, once a day', async () => {
    const sent: { workspace: string; type: string; key: string }[] = [];
    await sweepHousekeeping({
      auth: { purgeExpired: () => Promise.resolve({ sessions: 0, resets: 0 }) },
      notices: { purgePlatformNotices: () => Promise.resolve(0) },
      directory: {
        listIds: () => Promise.resolve(['open', 'archived']),
        listOpenIds: () => Promise.resolve(['open']),
      },
      queue: {
        send: (def, input) => {
          sent.push({
            workspace: input.ctx.workspaceId,
            type: def.type,
            key: input.idempotencyKey,
          });
          return Promise.resolve({ id: 'job', created: true });
        },
      },
      logger: createLogger({ service: 'test', version: '0', level: 'silent' }),
      now: new Date('2026-12-26T03:00:00Z'),
    });
    const of = (workspace: string) =>
      sent.filter((s) => s.workspace === workspace).map((s) => s.type);
    expect(of('archived')).toEqual([...of('open'), 'workspace.end_accounts']);
    expect(sent.at(-1)?.key).toBe('workspace.end_accounts:2026-12-26');
  });
});
