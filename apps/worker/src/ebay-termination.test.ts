import type { TenantContext } from '@omnibridge/core';
import type { ChannelAccount } from '@omnibridge/db';
import { JOBS, type RunningJob } from '@omnibridge/queue';
import { describe, expect, it } from 'vitest';
import {
  EBAY_PURGE_DELAY_MS,
  ebayAccountPurgeHandler,
  ebayTerminateHandler,
  watchEbayTermination,
  type TerminationProgress,
} from './ebay-termination.ts';

const ctx: TenantContext = { workspaceId: '00000000-0000-4000-8000-000000000001', companyIds: [] };
const account = (id: string, provider: ChannelAccount['provider']) =>
  ({ id, provider }) as unknown as ChannelAccount;

describe('eBay termination (EBAY-11, DEL-1, DEL-3)', () => {
  interface Sent {
    type: string;
    key: string;
    account?: string;
    startAfter?: Date;
    payload: unknown;
  }
  const queueInto = (sent: Sent[]) => ({
    send: (
      def: { type: string },
      input: {
        idempotencyKey: string;
        channelAccountId?: string | undefined;
        startAfter?: Date | undefined;
        payload: unknown;
      },
    ) => {
      sent.push({
        type: def.type,
        key: input.idempotencyKey,
        ...(input.channelAccountId === undefined ? {} : { account: input.channelAccountId }),
        ...(input.startAfter === undefined ? {} : { startAfter: input.startAfter }),
        payload: input.payload,
      });
      return Promise.resolve({ id: 'job', created: true });
    },
  });
  const now = new Date('2026-12-04T10:00:00Z');
  const job = (accountId?: string) =>
    ({
      jobId: 'job-1',
      ctx,
      envelope: { workspace_id: ctx.workspaceId, channel_account_id: accountId },
      payload: { termination_id: 't-1' },
      attempt: 1,
    }) as unknown as RunningJob<{ termination_id: string }>;

  it('[EBAY-11][DEL-1] T-1805: a workspace’s job archives every eBay account at once, ends its listings, and queues its deletion for when no eBay job can still run', async () => {
    const sent: Sent[] = [];
    const did: string[] = [];
    const handler = ebayTerminateHandler({
      accounts: {
        list: () =>
          Promise.resolve([
            account('a-ebay-1', 'ebay'),
            account('a-site', 'website'),
            account('a-ebay-2', 'ebay'),
          ]),
        // The second was disconnected before.
        archive: (_ctx, id) => {
          did.push(`archive ${id}`);
          return Promise.resolve(id === 'a-ebay-1');
        },
      },
      listings: { endAll: (_ctx, id) => Promise.resolve(id === 'a-ebay-1' ? ['l-1'] : []) },
      stock: {
        onListingsEnded: (_ctx, ids) => {
          did.push(`ended ${ids.join()}`);
          return Promise.resolve();
        },
      },
      audit: {
        record: (_ctx, event) => {
          did.push(`${event.action} ${String(event.entityId)}`);
          return Promise.resolve('event');
        },
      },
      queue: queueInto(sent) as never,
      now: () => now,
    });
    expect(await handler(job())).toEqual({ accounts: 2 });
    expect(did).toEqual([
      'archive a-ebay-1',
      'ended l-1',
      'connection.removed a-ebay-1',
      'archive a-ebay-2',
    ]);
    expect(sent).toEqual(
      ['a-ebay-1', 'a-ebay-2'].map((id) => ({
        type: 'ebay.account_purge',
        key: `ebay.account_purge:t-1:${id}`,
        account: id,
        startAfter: new Date(now.getTime() + EBAY_PURGE_DELAY_MS),
        payload: { termination_id: 't-1' },
      })),
    );
    // Longer than any job that can write an account's data may take.
    const longest = Math.max(...JOBS.map((j) => j.expireInSeconds));
    expect(EBAY_PURGE_DELAY_MS).toBeGreaterThan(longest * 1000);
  });

  it('[EBAY-11][DEL-1] T-1805: an account’s deletion takes its data from db-main and queues its buyer records, in one transaction', async () => {
    const sent: Sent[] = [];
    const did: string[] = [];
    const handler = ebayAccountPurgeHandler({
      accounts: {
        archive: (_ctx, id) => {
          did.push(`archive ${id}`);
          return Promise.resolve(false);
        },
        purgeEbay: (_ctx, id, at) => {
          did.push(`purge ${id} ${at.toISOString()}`);
          return Promise.resolve({ listings: 2, credentials: 1 });
        },
      },
      queue: queueInto(sent) as never,
      now: () => now,
    });
    expect(await handler(job('a-ebay-1'))).toEqual({ deleted: 3 });
    expect(did).toEqual(['archive a-ebay-1', `purge a-ebay-1 ${now.toISOString()}`]);
    expect(sent).toEqual([
      {
        type: 'pii.delete',
        key: 'ebay_termination:t-1:a-ebay-1',
        account: 'a-ebay-1',
        payload: {
          trigger: 'ebay_termination',
          scope: { type: 'channel_account', channel_account_id: 'a-ebay-1' },
        },
      },
    ]);
  });

  it('[EBAY-11][DEL-1] T-1503: with a day left and accounts not done, one critical platform notice; none before, none twice, none once complete', async () => {
    const start = new Date('2026-12-04T10:00:00Z');
    let progress: TerminationProgress | undefined = {
      id: 't-1',
      deadlineAt: new Date(start.getTime() + 10 * 86_400_000),
      completedAt: null,
      overdueAt: null,
      accountsTotal: 3,
      accountsDone: 2,
    };
    const raised: { type: string; severity?: string }[] = [];
    const deps = (now: Date) => ({
      terminations: {
        progress: () => Promise.resolve(progress),
        markOverdue: (_id: string, at: Date) => {
          if (progress === undefined || progress.overdueAt !== null) return Promise.resolve(false);
          progress = { ...progress, overdueAt: at };
          return Promise.resolve(true);
        },
      },
      notifier: {
        raisePlatform: (_ctx: unknown, input: { type: string }) => {
          raised.push({ type: input.type });
          return Promise.resolve({ id: 'n', created: true });
        },
      } as never,
      now,
    });
    // Eight days in: still time.
    expect(await watchEbayTermination(deps(new Date(start.getTime() + 8 * 86_400_000)))).toEqual({
      overdue: false,
    });
    // Nine days in, one account not done: one critical notice, once.
    const day9 = new Date(start.getTime() + 9 * 86_400_000);
    expect(await watchEbayTermination(deps(day9))).toEqual({ overdue: true });
    expect(await watchEbayTermination(deps(day9))).toEqual({ overdue: true });
    expect(raised).toEqual([{ type: 'ebay.termination_overdue' }]);
    // Complete: nothing more.
    progress = { ...progress, overdueAt: null, accountsDone: 3, completedAt: day9 };
    expect(await watchEbayTermination(deps(day9))).toEqual({ overdue: false });
    expect(raised).toHaveLength(1);
  });

  it('[EBAY-11][DEL-1] T-1503: while it is not complete, the watch queues each workspace’s job again under the same key, so a workspace the start missed is caught up', async () => {
    const sent: { type: string; key: string; ws: string }[] = [];
    const deps = (completedAt: Date | null) => ({
      terminations: {
        progress: () =>
          Promise.resolve({
            id: 't-1',
            deadlineAt: new Date('2026-12-14T10:00:00Z'),
            completedAt,
            overdueAt: null,
            accountsTotal: 2,
            accountsDone: 1,
          }),
        markOverdue: () => Promise.resolve(false),
      },
      notifier: { raisePlatform: () => Promise.resolve({ id: 'n', created: true }) } as never,
      directory: { listIds: () => Promise.resolve(['ws-1', 'ws-2']) },
      queue: {
        send: (def: { type: string }, input: { idempotencyKey: string; ctx: TenantContext }) => {
          sent.push({ type: def.type, key: input.idempotencyKey, ws: input.ctx.workspaceId });
          return Promise.resolve({ id: 'job', created: false });
        },
      } as never,
      now: new Date('2026-12-05T10:00:00Z'),
    });
    await watchEbayTermination(deps(null));
    expect(sent).toEqual([
      { type: 'ebay.terminate', key: 'ebay.terminate:t-1:ws-1', ws: 'ws-1' },
      { type: 'ebay.terminate', key: 'ebay.terminate:t-1:ws-2', ws: 'ws-2' },
    ]);
    sent.length = 0;
    await watchEbayTermination(deps(new Date('2026-12-05T09:00:00Z')));
    expect(sent).toEqual([]);
  });
});
