import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { migrateMain } from '@omnibridge/db';
import { createLogger } from '@omnibridge/logger';
import { startRoleCluster, type RoleCluster } from '@omnibridge/testkit';
import pg from 'pg';
import type { PgBoss } from 'pg-boss';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { startPlatformJobs } from './platform-jobs.ts';

type Directory = { listIds(): Promise<string[]> };

/** PLAT-2: which workspaces each scheduled job is sent for, with the real workspace list. */
describe('the scheduled jobs and an archived workspace (PLAT-2, DEL-1)', () => {
  let cluster: RoleCluster;
  const dir = mkdtempSync(join(tmpdir(), 'omnibridge-platform-jobs-'));
  const [open, suspended, archived] = [randomUUID(), randomUUID(), randomUUID()];

  beforeAll(async () => {
    cluster = await startRoleCluster('db-main', 'omnibridge', ['ob_owner', 'ob_platform']);
    await migrateMain(cluster.connection('ob_owner'));
    const root = new pg.Pool({ connectionString: cluster.container.getConnectionUri(), max: 1 });
    await root.query(
      `INSERT INTO app.workspaces (id, name, status)
       VALUES ($1, 'Open', 'active'), ($2, 'Suspended', 'suspended'), ($3, 'Archived', 'archived')`,
      [open, suspended, archived],
    );
    await root.end();
    const c = cluster.connection('ob_platform');
    writeFileSync(join(dir, 'password'), c.password);
    vi.stubEnv('DB_MAIN_HOST', c.host);
    vi.stubEnv('DB_MAIN_PORT', String(c.port));
    vi.stubEnv('DB_MAIN_NAME', c.database);
    vi.stubEnv('DB_PLATFORM_USER', c.user);
    vi.stubEnv('DB_PLATFORM_PASSWORD_FILE', join(dir, 'password'));
  }, 300_000);

  afterAll(async () => {
    vi.unstubAllEnvs();
    rmSync(dir, { recursive: true, force: true });
    await cluster.container.stop();
  });

  it('[PLAT-2][AD-3] what reads or writes at a provider leaves the archived one out; deletion and retention do not', async () => {
    const handlers = new Map<string, () => Promise<void>>();
    const boss = {
      schedule: () => Promise.resolve(),
      work: (type: string, handler: () => Promise<void>) => {
        handlers.set(type, handler);
        return Promise.resolve('worker');
      },
    } as unknown as PgBoss;
    const seen = new Map<string, Set<string>>();
    let running = '';
    const note = (ids: readonly string[]) => {
      seen.set(running, new Set([...(seen.get(running) ?? []), ...ids]));
    };
    const read = async (directory: Directory) => {
      const ids = await directory.listIds();
      note(ids);
      return ids.length;
    };
    const none = () => Promise.resolve(0);
    const close = await startPlatformJobs({
      boss,
      queue: {
        send: (_def, input) => {
          note([input.ctx.workspaceId]);
          return Promise.resolve({ id: randomUUID(), created: true });
        },
        releaseFailed: none,
      },
      auth: { purgeExpired: () => Promise.resolve({ sessions: 0, resets: 0 }) },
      logger: createLogger({ service: 'test', version: '0', level: 'silent' }),
      onDbError: () => undefined,
      sendPlatformEmails: none,
      sendSignupLinks: none,
      notices: { purgePlatformNotices: none },
      sendDigest: none,
      scanPlatform: none,
      recoverOutbound: read,
      discoverListings: read,
      watchShipping: read,
      watchTokens: read,
      runFinance: read,
      tellReminders: read,
      runEbayHourly: read,
      watchEbayTermination: async (directory) => {
        await read(directory);
        return { overdue: false };
      },
      watchAmazon: read,
      watchAds: read,
      runAdsRules: read,
      askNextAdsReport: () => Promise.resolve(false),
      watchAmazonApp: () => Promise.resolve({ reminders: 0, used: 0 }),
      readAmazonMail: () => Promise.resolve(),
      makeSigningKey: () => Promise.resolve(),
    });
    try {
      for (const [type, handler] of handlers) {
        running = type;
        await handler();
      }
    } finally {
      await close();
    }
    const withArchived = [...seen].filter(([, ids]) => ids.has(archived)).map(([type]) => type);
    const without = [...seen].filter(([, ids]) => !ids.has(archived)).map(([type]) => type);
    expect(without.sort()).toEqual([
      'ads.rules-sweep',
      'connections.token-watch-sweep',
      'ebay.hourly-sweep',
      'listings.discover-sweep',
      'orders.sync-sweep',
      'outbound.recover-sweep',
    ]);
    // The two hourly watches bring an archived workspace's accounts to their day 10.
    expect(withArchived).toEqual(
      expect.arrayContaining([
        'ads.watch-sweep',
        'amazon.watch-sweep',
        'audit.retention-sweep',
        'ebay.termination-watch',
        'finance.daily-sweep',
        'housekeeping.daily-sweep',
        'pii.expiry-sweep',
      ]),
    );
    for (const ids of seen.values())
      expect([...ids]).toEqual(expect.arrayContaining([open, suspended]));
  });
});
