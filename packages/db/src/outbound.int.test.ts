import { randomUUID } from 'node:crypto';
import type { TenantContext } from '@omnibridge/core';
import { EBAY_DAILY_CAPS, EbayGovernor } from '@omnibridge/governor-ebay';
import { startRoleCluster, type RoleCluster } from '@omnibridge/testkit';
import { Kysely, PostgresDialect } from 'kysely';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { BulkConfirmationRepository } from './bulk-confirmations.ts';
import { ConnectionRepository } from './connections.ts';
import { JobLeaseRepository } from './job-leases.ts';
import { migrateMain } from './migrate.ts';
import { OutboundWriteRepository } from './outbound.ts';
import { AmazonBucketRepository, EbayBudgetRepository } from './rate-limits.ts';
import type { MainDb } from './schema.ts';
import { withTenantTransaction } from './tenant.ts';

const ROLES = ['ob_owner', 'ob_app', 'ob_platform'] as const;
const tenant = (): TenantContext => ({ workspaceId: randomUUID(), companyIds: [randomUUID()] });
const at = (iso: string) => new Date(iso);

/**
 * T-0702 storage: outbound writes and the switches (SAFE-2, SAFE-3), bulk confirmations (SAFE-1),
 * Amazon buckets (RL-1), the eBay budget under concurrency (RL-2, EBAY-8) and the carrier
 * semaphore (RL-4), each on real PostgreSQL.
 */
describe('outbound writes, switches and rate limits (T-0702)', () => {
  let cluster: RoleCluster;
  let db: Kysely<MainDb>;
  let owner: pg.Pool;

  const asTenant = <T>(ctx: TenantContext, fn: (trx: Kysely<MainDb>) => Promise<T>) =>
    withTenantTransaction(db, ctx, async (trx) => {
      await trx
        .insertInto('app.workspaces')
        .values({ id: ctx.workspaceId, name: 'Outbound test' })
        .onConflict((oc) => oc.column('id').doNothing())
        .execute();
      return fn(trx);
    });
  const newAccount = (ctx: TenantContext, provider: 'ebay' | 'amazon' | 'evri' = 'ebay') =>
    asTenant(ctx, async (trx) => {
      const id = randomUUID();
      await trx
        .insertInto('app.companies')
        .values({
          id: ctx.companyIds[0] ?? '',
          workspace_id: ctx.workspaceId,
          legal_name: 'Outbound Ltd',
          trading_name: 'Outbound',
          address_line1: '1 Test Street',
          address_city: 'Testville',
          address_postcode: 'TE1 1ST',
        })
        .onConflict((oc) => oc.column('id').doNothing())
        .execute();
      await trx
        .insertInto('app.channel_accounts')
        .values({
          id,
          workspace_id: ctx.workspaceId,
          company_id: ctx.companyIds[0] ?? '',
          provider,
          display_name: `Account ${provider}`,
        })
        .execute();
      return id;
    });

  beforeAll(async () => {
    cluster = await startRoleCluster('db-main', 'omnibridge', ROLES);
    await migrateMain(cluster.connection('ob_owner'));
    db = new Kysely<MainDb>({
      dialect: new PostgresDialect({
        pool: new pg.Pool({ ...cluster.connection('ob_app'), max: 12 }),
      }),
    });
    owner = new pg.Pool({ connectionString: cluster.container.getConnectionUri(), max: 1 });
  });

  afterAll(async () => {
    await db.destroy();
    await owner.end();
    await cluster.container.stop();
  });

  it('[SAFE-2] an account paused by its kill switch closes the gate; reads of the paused state are per account', async () => {
    const ctx = tenant();
    const paused = await newAccount(ctx);
    const other = await newAccount(ctx);
    const writes = new OutboundWriteRepository(db);
    const connections = new ConnectionRepository(db, { environment: 'mock' });
    const now = at('2026-11-21T12:00:00.000Z');
    expect(await asTenant(ctx, () => connections.setPaused(ctx, paused, true, now))).toBe(true);
    // Setting it again changes nothing.
    expect(await asTenant(ctx, () => connections.setPaused(ctx, paused, true, now))).toBe(false);
    expect(await asTenant(ctx, () => writes.gate(ctx, paused))).toEqual({
      maintenance: false,
      paused: true,
      closed: false,
    });
    expect(await asTenant(ctx, () => writes.gate(ctx, other))).toEqual({
      maintenance: false,
      paused: false,
      closed: false,
    });
  });

  it('[PLAT-2] an archived workspace is closed at the gate and its waiting write is cancelled; a suspended one is not', async () => {
    const ctx = tenant();
    const account = await newAccount(ctx);
    const writes = new OutboundWriteRepository(db);
    const now = at('2026-11-21T12:00:00.000Z');
    const { id } = await asTenant(ctx, () =>
      writes.insert(
        ctx,
        {
          channelAccountId: account,
          provider: 'ebay',
          operation: 'ebay.stock_push',
          urgent: false,
          idempotencyKey: randomUUID(),
          payload: {},
        },
        now,
      ),
    );
    const become = (status: string) =>
      owner.query('UPDATE app.workspaces SET status = $2 WHERE id = $1', [ctx.workspaceId, status]);
    await become('suspended');
    expect(await asTenant(ctx, () => writes.gate(ctx, account))).toMatchObject({ closed: false });
    await become('archived');
    expect(await asTenant(ctx, () => writes.gate(ctx, account))).toMatchObject({ closed: true });
    await asTenant(ctx, () => writes.cancel(ctx, id, now));
    expect(await asTenant(ctx, () => writes.get(ctx, id))).toMatchObject({
      state: 'cancelled',
      attempts: 0,
    });
  });

  it('[SAFE-3] the maintenance switch closes the gate for every workspace', async () => {
    const a = tenant();
    const b = tenant();
    const accountA = await newAccount(a);
    const accountB = await newAccount(b);
    const writes = new OutboundWriteRepository(db);
    await owner.query(`INSERT INTO app.users (id, email, name) VALUES ($1, $2, 'Operator')`, [
      a.workspaceId,
      `${a.workspaceId}@example.test`,
    ]);
    await owner.query(
      `INSERT INTO app.platform_settings (key, value, updated_at, updated_by)
       VALUES ('maintenance', 'true', now(), $1)`,
      [a.workspaceId],
    );
    try {
      expect(await asTenant(a, () => writes.gate(a, accountA))).toEqual({
        maintenance: true,
        paused: false,
        closed: false,
      });
      expect(await asTenant(b, () => writes.gate(b, accountB))).toEqual({
        maintenance: true,
        paused: false,
        closed: false,
      });
      const { rows } = await owner.query<{ maintenance: boolean }>(
        'SELECT maintenance FROM app.maintenance_state()',
      );
      expect(rows).toEqual([{ maintenance: true }]);
    } finally {
      await owner.query(`DELETE FROM app.platform_settings WHERE key = 'maintenance'`);
    }
  });

  it('[SAFE-2] a write is stored once per key; pausing and deferring spend no attempt; only a send attempt counts', async () => {
    const ctx = tenant();
    const account = await newAccount(ctx);
    const writes = new OutboundWriteRepository(db);
    const now = at('2026-11-21T12:00:00.000Z');
    const input = {
      channelAccountId: account,
      provider: 'ebay' as const,
      operation: 'ebay.stock_push',
      urgent: false,
      idempotencyKey: 'stock:sku-1:v1',
      payload: { sku: 'MOCK-SKU-1', quantity: 3 },
    };
    const first = await asTenant(ctx, () => writes.insert(ctx, input, now));
    const again = await asTenant(ctx, () => writes.insert(ctx, input, now));
    expect(again).toEqual({ id: first.id, created: false });
    await asTenant(ctx, () => writes.pause(ctx, first.id, 'kill_switch', now));
    expect(
      await asTenant(ctx, () =>
        writes.pausedIds(ctx, { channelAccountId: account, reason: 'kill_switch' }),
      ),
    ).toEqual([{ id: first.id, channelAccountId: account }]);
    expect(await asTenant(ctx, () => writes.unpause(ctx, first.id, now))).toBe(1);
    expect(await asTenant(ctx, () => writes.claim(ctx, first.id, now))).toBe(true);
    // A second worker cannot claim it while it is being sent.
    expect(await asTenant(ctx, () => writes.claim(ctx, first.id, now))).toBe(false);
    expect(
      await asTenant(ctx, () =>
        writes.defer(ctx, first.id, { until: now, attempted: false, at: now }),
      ),
    ).toEqual({ dispatchSeq: 2, attempts: 0 });
    expect(await asTenant(ctx, () => writes.claim(ctx, first.id, now))).toBe(true);
    await asTenant(ctx, () => writes.sent(ctx, first.id, { accepted: 1 }, now));
    expect(await asTenant(ctx, () => writes.get(ctx, first.id))).toMatchObject({
      state: 'sent',
      attempts: 1,
      pausedReason: null,
    });
    // Another workspace sees none of it.
    const other = tenant();
    expect(await asTenant(other, () => writes.get(other, first.id))).toBeUndefined();
  });

  it('[SAFE-2] recovery never sends a finished write again, picks up a lost one, and a dead claim spends an attempt', async () => {
    const ctx = tenant();
    const account = await newAccount(ctx);
    const writes = new OutboundWriteRepository(db);
    const t0 = at('2026-11-21T12:00:00.000Z');
    const stale = at('2026-11-21T12:10:00.000Z');
    const write = (key: string) =>
      asTenant(ctx, () =>
        writes.insert(
          ctx,
          {
            channelAccountId: account,
            provider: 'ebay',
            operation: 'ebay.stock_push',
            urgent: false,
            idempotencyKey: key,
            payload: { levels: [{ sku: 'MOCK-SKU-1', quantity: 1 }] },
          },
          t0,
        ),
      );
    // A worker finished it after the sweep listed it: it stays sent, nothing is dispatched.
    const done = await write('recover:done');
    await asTenant(ctx, () => writes.claim(ctx, done.id, t0));
    await asTenant(ctx, () => writes.sent(ctx, done.id, { accepted: 1 }, t0));
    expect(await asTenant(ctx, () => writes.redispatch(ctx, done.id, stale, stale))).toBe(
      undefined,
    );
    expect(await asTenant(ctx, () => writes.get(ctx, done.id))).toMatchObject({ state: 'sent' });
    // A claim younger than the stale line belongs to a live worker.
    const live = await write('recover:live');
    await asTenant(ctx, () => writes.claim(ctx, live.id, t0));
    expect(await asTenant(ctx, () => writes.redispatch(ctx, live.id, stale, t0))).toBe(undefined);
    // A dead worker's claim goes back to pending and counts as an attempt (it may have been sent).
    expect(await asTenant(ctx, () => writes.redispatch(ctx, live.id, stale, stale))).toBe(1);
    expect(await asTenant(ctx, () => writes.get(ctx, live.id))).toMatchObject({
      state: 'pending',
      attempts: 1,
    });
    // Unpausing a write no switch holds does nothing.
    expect(await asTenant(ctx, () => writes.unpause(ctx, live.id, stale))).toBe(undefined);
    // A pending write whose send job died is overdue after the stale line, and is recovered.
    const lost = await write('recover:lost');
    const listed = (staleBefore: Date) =>
      asTenant(ctx, () => writes.recoverable(ctx, { staleBefore, maintenance: false })).then(
        (refs) => refs.map((r) => r.id),
      );
    expect(await listed(t0)).not.toContain(lost.id);
    expect(await listed(stale)).toContain(lost.id);
  });

  it('[SAFE-1] a confirmation token is single use, expires, and belongs to its user and accounts', async () => {
    const ctx = tenant();
    const accounts = [await newAccount(ctx), await newAccount(ctx)].sort();
    const user = randomUUID();
    const bulk = new BulkConfirmationRepository(db);
    const now = at('2026-11-21T12:00:00.000Z');
    const { token, expiresAt } = await asTenant(ctx, () =>
      bulk.issue(
        ctx,
        { userId: user, action: 'stock_push', accountIds: accounts, params: {} },
        now,
      ),
    );
    expect(expiresAt).toEqual(at('2026-11-21T12:10:00.000Z'));
    expect(await asTenant(ctx, () => bulk.take(ctx, 'x'.repeat(43), user, now))).toEqual({
      outcome: 'not_found',
    });
    expect(await asTenant(ctx, () => bulk.take(ctx, token, randomUUID(), now))).toEqual({
      outcome: 'conflict',
    });
    expect(await asTenant(ctx, () => bulk.take(ctx, token, user, now))).toEqual({
      outcome: 'ok',
      action: 'stock_push',
      accountIds: accounts,
      params: {},
    });
    expect(await asTenant(ctx, () => bulk.take(ctx, token, user, now))).toEqual({
      outcome: 'conflict',
    });
    const late = await asTenant(ctx, () =>
      bulk.issue(
        ctx,
        { userId: user, action: 'stock_push', accountIds: accounts, params: {} },
        now,
      ),
    );
    expect(
      await asTenant(ctx, () => bulk.take(ctx, late.token, user, at('2026-11-21T12:10:01.000Z'))),
    ).toEqual({ outcome: 'conflict' });
    const other = tenant();
    expect(await asTenant(other, () => bulk.take(other, late.token, user, now))).toEqual({
      outcome: 'not_found',
    });
  });

  it('[RL-1] an Amazon bucket starts full, spends one token per take, refills by time and learns a new rate', async () => {
    const ctx = tenant();
    const account = await newAccount(ctx, 'amazon');
    const buckets = new AmazonBucketRepository(db);
    const t0 = at('2026-11-21T12:00:00.000Z');
    const take = (now: Date, rate = 1, burst = 2) =>
      asTenant(ctx, () =>
        buckets.take(ctx, {
          channelAccountId: account,
          operation: 'orders.getOrders',
          rate,
          burst,
          now,
        }),
      );
    expect(await take(t0)).toEqual({ ok: true });
    expect(await take(t0)).toEqual({ ok: true });
    expect(await take(t0)).toEqual({ ok: false, waitMs: 1_000 });
    expect(await take(at('2026-11-21T12:00:01.000Z'))).toEqual({ ok: true });
    await asTenant(ctx, () =>
      buckets.setRate(ctx, {
        channelAccountId: account,
        operation: 'orders.getOrders',
        rate: 0.5,
        now: t0,
      }),
    );
    expect(await take(at('2026-11-21T12:00:01.000Z'))).toEqual({ ok: false, waitMs: 2_000 });
  });

  it('[RL-2][EBAY-8] the eBay budget is reserved before send and never exceeded under concurrency, app-wide', async () => {
    const a = tenant();
    const b = tenant();
    const accountA = await newAccount(a);
    const accountB = await newAccount(b);
    const governor = new EbayGovernor(new EbayBudgetRepository(db), { 'sell.inventory': 40 }, () =>
      at('2026-11-21T20:00:00.000Z'),
    );
    // 50 callers from two workspaces race for a cap of 40: urgent work may use 95% (38 calls).
    const results = await Promise.all(
      Array.from({ length: 50 }, (_, i) => {
        const ctx = i % 2 === 0 ? a : b;
        const account = i % 2 === 0 ? accountA : accountB;
        // Each reservation is its own short transaction, as in a worker (no outer one holding a
        // connection while it waits).
        return governor.reserve(ctx, {
          channelAccountId: account,
          api: 'sell.inventory',
          urgent: true,
        });
      }),
    );
    expect(results.filter((r) => r.ok)).toHaveLength(38);
    expect(results.filter((r) => r.ok && r.crossedNonUrgent)).toHaveLength(1);
    const { rows: budget } = await owner.query<{ calls: string; cap: string }>(
      `SELECT calls, cap FROM app.ebay_budget_daily WHERE api = 'sell.inventory' AND day = '2026-11-21'`,
    );
    expect(budget).toEqual([{ calls: '38', cap: '40' }]);
    // Each account's own usage row adds up to the same total (RL-5).
    const { rows: usage } = await owner.query<{ total: string }>(
      `SELECT sum(calls)::text AS total FROM app.api_usage_daily WHERE provider = 'ebay' AND api = 'sell.inventory'`,
    );
    expect(usage).toEqual([{ total: '38' }]);
    // Non-urgent work is already past its 80% stop.
    expect(
      await governor.reserve(a, {
        channelAccountId: accountA,
        api: 'sell.inventory',
        urgent: false,
      }),
    ).toMatchObject({ ok: false });
  });

  it('[AT-7][RL-2][EBAY-8] simulated days: no API is ever sent above 95% of its daily cap, nor non-urgent work past 80%', async () => {
    const a = tenant();
    const account = await newAccount(a);
    // Every API the governor knows, each cap scaled down so a day runs out in a few hundred calls.
    const caps = Object.fromEntries(
      Object.keys(EBAY_DAILY_CAPS).map((api, i) => [api, 97 + i * 13]),
    );
    // A small seeded generator: batches of 1 to 25 (a bulk stock call), urgent or not.
    let seed = 7;
    const next = (max: number) => {
      seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648;
      return seed % max;
    };
    for (const day of ['2026-12-01', '2026-12-02']) {
      const governor = new EbayGovernor(new EbayBudgetRepository(db), caps, () =>
        at(`${day}T20:00:00.000Z`),
      );
      for (const [api, cap] of Object.entries(caps)) {
        let refusedUrgent = 0;
        for (let i = 0; i < 400 && refusedUrgent < 5; i += 1) {
          const urgent = next(3) === 0;
          const n = 1 + next(25);
          const r = await governor.reserve(a, { channelAccountId: account, api, urgent, n });
          if (r.ok) {
            // Counted before the send: what is reserved is all that may go.
            expect(r.calls * 100).toBeLessThanOrEqual(cap * (urgent ? 95 : 80));
          } else if (urgent) {
            refusedUrgent += 1;
          }
        }
        const { rows } = await owner.query<{ calls: string }>(
          `SELECT calls FROM app.ebay_budget_daily WHERE api = $1 AND day = $2`,
          [api, day],
        );
        expect(Number(rows[0]?.calls) * 100).toBeLessThanOrEqual(cap * 95);
        expect(refusedUrgent).toBe(5);
      }
    }
  });

  it('[RL-4] a fifth parallel request to one carrier account waits for a free slot', async () => {
    const ctx = tenant();
    const account = await newAccount(ctx, 'evri');
    const leases = new JobLeaseRepository(db);
    const scope = `http:${account}`;
    const holders = Array.from({ length: 5 }, () => randomUUID());
    const [h1, h2, h3, h4, h5] = holders as [string, string, string, string, string];
    const held = await Promise.all(
      [h1, h2, h3, h4].map((h) => leases.acquire(ctx, scope, 4, h, 30)),
    );
    expect(held).toEqual([true, true, true, true]);
    expect(await leases.acquire(ctx, scope, 4, h5, 30)).toBe(false);
    await leases.release(ctx, scope, h2);
    expect(await leases.acquire(ctx, scope, 4, h5, 30)).toBe(true);
  });
});
