import { randomUUID } from 'node:crypto';
import type { TenantContext } from '@omnibridge/core';
import {
  createMainDb,
  createQueues,
  JobLeaseRepository,
  JobRecordRepository,
  migrateMain,
  Tenancy,
  txTimeouts,
  withTenantTransaction,
  WorkspaceRepository,
  type MainDb,
  type MainDbHandle,
} from '@omnibridge/db';
import { createLogger } from '@omnibridge/logger';
import {
  defineJob,
  definePlatformJob,
  HEARTBEAT_QUEUE,
  JobAdmin,
  JobQueue,
  QUEUE_SCHEMA,
  queueMetrics,
  schedulePlatformJob,
} from '@omnibridge/queue';
import { startRoleCluster, type RoleCluster } from '@omnibridge/testkit';
import { type Kysely, sql } from 'kysely';
import type { PgBoss } from 'pg-boss';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { createWorkerBoss } from './heartbeat.ts';
import { startMetricsServer } from './metrics-server.ts';

const ROLES = ['ob_owner', 'ob_app', 'ob_platform'] as const;
const FAST = { pollingIntervalSeconds: 0.5 } as const;

// Test-only job types; the migrate step creates their queues as ob_owner, like the real registry.
const restartJob = defineJob({
  type: 'test.restart',
  payload: z.object({ n: z.number() }),
  retry: { limit: 3, delaySeconds: 0 },
  heartbeatSeconds: 10,
});
const onceJob = defineJob({ type: 'test.once', payload: z.object({}) });
const flakyJob = defineJob({
  type: 'test.flaky',
  payload: z.object({}),
  retry: { limit: 1, delaySeconds: 0 },
});
const serialJob = defineJob({
  type: 'test.serial',
  payload: z.object({ ok: z.boolean() }),
  serialPerAccount: true,
  retry: { limit: 1, delaySeconds: 0 },
});
// T-2203: the last (only) try ends because pg-boss gives up on it, not because the handler failed.
const crashJob = defineJob({
  type: 'test.crash',
  payload: z.object({ hang: z.boolean() }),
  serialPerAccount: true,
  retry: { limit: 0, delaySeconds: 0 },
  heartbeatSeconds: 10,
});
const slowJob = defineJob({
  type: 'test.slow',
  payload: z.object({ hang: z.boolean() }),
  serialPerAccount: true,
  retry: { limit: 0, delaySeconds: 0 },
  expireInSeconds: 2,
});
const cappedJob = defineJob({
  type: 'test.capped',
  payload: z.object({ n: z.number() }),
  perAccountCap: 4,
});

const wideA = defineJob({ type: 'test.wide_a', payload: z.object({}) });
const wideB = defineJob({ type: 'test.wide_b', payload: z.object({}) });
const queuedJob = defineJob({ type: 'test.queued', payload: z.object({}) });
const labelJob = defineJob({ type: 'test.label', payload: z.object({}) });
const idleJob = defineJob({ type: 'test.idle', payload: z.object({}) });
const stuckJob = defineJob({
  type: 'test.stuck',
  payload: z.object({ mode: z.enum(['idle', 'slow']) }),
  retry: { limit: 0, delaySeconds: 0 },
});

describe('durable job queue (NFR-3, OPS-10)', () => {
  let cluster: RoleCluster;
  let bookkeeping: MainDbHandle;
  let db: Kysely<MainDb>;
  const bosses: PgBoss[] = [];
  const errors: unknown[] = [];
  const logger = createLogger({ service: 'test', version: '0', destination: { write: () => 0 } });
  const ws: TenantContext = { workspaceId: randomUUID(), companyIds: [] };
  /** Handler transactions get their own pool, apart from the bookkeeping one (PS-017). */
  let handlers: MainDbHandle;

  const startBoss = async (overrides = {}) => {
    const boss = createWorkerBoss(cluster.connection('ob_app'), {
      monitorIntervalSeconds: 1,
      superviseIntervalSeconds: 1,
      ...overrides,
    });
    boss.on('error', (err) => errors.push(err));
    await boss.start();
    bosses.push(boss);
    return boss;
  };
  const queueOn = (boss: PgBoss, handlerDb: MainDbHandle = handlers) =>
    new JobQueue({
      boss,
      records: new JobRecordRepository(db),
      limiter: new JobLeaseRepository(db),
      tenancy: new Tenancy(handlerDb.db),
      logger,
    });

  /**
   * The pool of a worker that dies mid-job. Its one connection is never released, as in a real
   * crash, so the pool cannot be closed: after the test the server ends the connection instead.
   * Left open, each one would take a place of ob_app's 13 from every later test.
   */
  const DYING = 'dying-worker';
  const dyingPool = () =>
    createMainDb({ ...cluster.connection('ob_app'), max: 1, application_name: DYING });
  const endDyingWorkers = async () => {
    const res = await cluster.container.exec([
      'psql',
      '-U',
      cluster.container.getUsername(),
      '-d',
      'postgres',
      '-v',
      'ON_ERROR_STOP=1',
      '-Atc',
      `SELECT pg_terminate_backend(pid, 5000) FROM pg_stat_activity
        WHERE application_name = '${DYING}'`,
    ]);
    if (res.exitCode !== 0) throw new Error(`could not end the dead worker: ${res.output}`);
  };

  const record = (type: string, idempotencyKey: string) =>
    db.transaction().execute(async (trx) => {
      await sql`SELECT set_config('app.workspace_id', ${ws.workspaceId}, true)`.execute(trx);
      return trx
        .selectFrom('app.job_records')
        .selectAll()
        .where('type', '=', type)
        .where('idempotency_key', '=', idempotencyKey)
        .executeTakeFirst();
    });

  beforeAll(async () => {
    cluster = await startRoleCluster('db-main', 'omnibridge', ROLES);
    const owner = cluster.connection('ob_owner');
    await migrateMain(owner);
    await createQueues(owner, [
      restartJob,
      onceJob,
      flakyJob,
      serialJob,
      crashJob,
      slowJob,
      cappedJob,
      wideA,
      wideB,
      queuedJob,
      labelJob,
      idleJob,
      stuckJob,
    ]);
    // createMainDb's pool handles a dropped connection, so stopping the container cannot raise
    // an unhandled 57P01 from an idle client.
    // ob_app may hold 13 connections (T-0207): bookkeeping 3 + handlers 4 + one pg-boss 4, and 2
    // spare for the stuck-job test's own pool. Every concurrency check is a cap of 4 or less.
    bookkeeping = createMainDb({ ...cluster.connection('ob_app'), max: 3 });
    db = bookkeeping.db;
    handlers = createMainDb({ ...cluster.connection('ob_app'), max: 4 });
    await new Tenancy(handlers.db).run(ws, (ctx) =>
      new WorkspaceRepository(handlers.db).create(ctx, { name: 'Worker test' }),
    );
  });

  // Each test's pg-boss is closed after it, so the tests stay inside ob_app's connection limit.
  afterEach(async () => {
    for (const boss of bosses.splice(0)) {
      await boss.stop({ graceful: false, close: true }).catch(() => undefined);
    }
    await endDyingWorkers();
  });

  afterAll(async () => {
    await handlers.destroy();
    await bookkeeping.destroy();
    await cluster.container.stop();
  });

  it('[NFR-3] job survives worker restart', async () => {
    const first = await startBoss();
    // The "dead" worker never releases its handler connection, so it gets a pool of its own.
    const dying = dyingPool();
    let started = false;
    await queueOn(first, dying).work(
      restartJob,
      () =>
        new Promise<never>(() => {
          started = true; // the worker "dies" mid-job: this promise never settles
        }),
      FAST,
    );
    await queueOn(first, dying).send(restartJob, {
      ctx: ws,
      idempotencyKey: 'restart-1',
      payload: { n: 1 },
    });
    await expect.poll(() => started, { timeout: 30_000 }).toBe(true);
    await first.stop({ graceful: false, close: true });

    // A new worker picks the job up once its heartbeat lapses, and finishes it.
    const second = await startBoss();
    await queueOn(second).work(
      restartJob,
      (job) => Promise.resolve({ doubled: job.payload.n * 2 }),
      FAST,
    );
    await expect
      .poll(async () => (await record('test.restart', 'restart-1'))?.state, { timeout: 90_000 })
      .toBe('completed');
    expect((await record('test.restart', 'restart-1'))?.result).toEqual({ doubled: 2 });
  });

  it('[NFR-3] same idempotency key runs once', async () => {
    const boss = await startBoss();
    const queue = queueOn(boss);
    let runs = 0;
    await queue.work(
      onceJob,
      () => {
        runs += 1;
        return Promise.resolve();
      },
      FAST,
    );
    const a = await queue.send(onceJob, { ctx: ws, idempotencyKey: 'once-1', payload: {} });
    const b = await queue.send(onceJob, { ctx: ws, idempotencyKey: 'once-1', payload: {} });
    expect(a.created).toBe(true);
    expect(b).toEqual({ id: a.id, created: false });
    await expect
      .poll(async () => (await record('test.once', 'once-1'))?.state, { timeout: 30_000 })
      .toBe('completed');
    // A third send after completion is still the same job, not a re-run.
    expect(
      (await queue.send(onceJob, { ctx: ws, idempotencyKey: 'once-1', payload: {} })).created,
    ).toBe(false);
    expect(runs).toBe(1);
  });

  it('[NFR-3] job exceeding attempts lands in DLQ and redrive re-runs it', async () => {
    const boss = await startBoss();
    const queue = queueOn(boss);
    let healed = false;
    let attempts = 0;
    await queue.work(
      flakyJob,
      () => {
        attempts += 1;
        return healed ? Promise.resolve() : Promise.reject(new Error('synthetic failure'));
      },
      FAST,
    );
    await queue.send(flakyJob, { ctx: ws, idempotencyKey: 'flaky-1', payload: {} });

    // retry limit 1 = 2 attempts, then the dead-letter queue.
    await expect
      .poll(async () => (await record('test.flaky', 'flaky-1'))?.state, { timeout: 60_000 })
      .toBe('failed');
    expect(attempts).toBe(2);
    await expect
      .poll(async () => (await boss.getQueueStats('test.flaky.dlq'))[0]?.queuedCount ?? 0, {
        timeout: 30_000,
      })
      .toBe(1);
    expect((await record('test.flaky', 'flaky-1'))?.error_code).toBe('handler_failed');

    healed = true;
    expect(await queue.redrive(flakyJob)).toBe(1);
    await expect
      .poll(async () => (await record('test.flaky', 'flaky-1'))?.state, { timeout: 60_000 })
      .toBe('completed');
    expect(attempts).toBe(3);
  });

  it('[NFR-3] a serial job that fails for good lands in the DLQ and the account’s next job runs', async () => {
    const boss = await startBoss();
    const queue = queueOn(boss);
    const channelAccountId = randomUUID();
    let attempts = 0;
    await queue.work(
      serialJob,
      (job) => {
        if (job.payload.ok) return Promise.resolve();
        attempts += 1;
        return Promise.reject(new Error('always'));
      },
      FAST,
    );
    for (const ok of [false, true]) {
      await queue.send(serialJob, {
        ctx: ws,
        channelAccountId,
        idempotencyKey: `serial:${String(ok)}`,
        payload: { ok },
      });
    }
    await expect
      .poll(async () => (await record('test.serial', 'serial:true'))?.state, { timeout: 20_000 })
      .toBe('completed');
    expect((await record('test.serial', 'serial:false'))?.state).toBe('failed');
    expect(attempts).toBe(2);
    expect(await boss.fetch('test.serial.dlq')).toHaveLength(1);
  });

  it('[NFR-3] a serial job whose worker died on the last try reaches the DLQ, and the account’s next job runs', async () => {
    const first = await startBoss();
    const channelAccountId = randomUUID();
    // Like the restart test: the dead worker's handler connection is never released.
    const dying = dyingPool();
    let started = false;
    await queueOn(first, dying).work(
      crashJob,
      () =>
        new Promise<never>(() => {
          started = true;
        }),
      FAST,
    );
    for (const hang of [true, false]) {
      await queueOn(first, dying).send(crashJob, {
        ctx: ws,
        channelAccountId,
        idempotencyKey: `crash:${String(hang)}`,
        payload: { hang },
      });
    }
    await expect.poll(() => started, { timeout: 30_000 }).toBe(true);
    await first.stop({ graceful: false, close: true });

    const second = await startBoss();
    const queue = queueOn(second);
    const failed: string[] = [];
    await queue.work(
      crashJob,
      {
        prepare: () => Promise.resolve(),
        commit: () => Promise.resolve(),
        failed: (job) => {
          failed.push(job.envelope.idempotency_key);
          return Promise.resolve();
        },
      },
      FAST,
    );
    // What the worker's minute sweep calls.
    await expect
      .poll(
        async () => {
          await queue.releaseFailed();
          return (await record('test.crash', 'crash:false'))?.state;
        },
        { timeout: 60_000, interval: 1_000 },
      )
      .toBe('completed');
    expect(await record('test.crash', 'crash:true')).toMatchObject({
      state: 'failed',
      error_code: 'not_finished',
    });
    // The work the job stood for is told once, and there is one copy to redrive.
    expect(failed).toEqual(['crash:true']);
    expect(await second.fetch('test.crash.dlq', { batchSize: 10 })).toHaveLength(1);
    expect(await queue.releaseFailed()).toBe(0);
  });

  it('[NFR-3] a serial job that ran out of time on the last try reaches the DLQ once, and the account’s next job runs', async () => {
    const boss = await startBoss();
    const queue = queueOn(boss);
    const channelAccountId = randomUUID();
    const failed: string[] = [];
    await queue.work(
      slowJob,
      {
        // Longer than the job's 2 seconds, then it fails by itself, too late to matter.
        prepare: async (job) => {
          if (!job.payload.hang) return;
          await new Promise((resolve) => setTimeout(resolve, 4_000));
          throw new Error('too late');
        },
        commit: () => Promise.resolve(),
        failed: (job) => {
          failed.push(job.envelope.idempotency_key);
          return Promise.resolve();
        },
      },
      FAST,
    );
    for (const hang of [true, false]) {
      await queue.send(slowJob, {
        ctx: ws,
        channelAccountId,
        idempotencyKey: `slow:${String(hang)}`,
        payload: { hang },
      });
    }
    await expect
      .poll(
        async () => {
          await queue.releaseFailed();
          return (await record('test.slow', 'slow:false'))?.state;
        },
        { timeout: 60_000, interval: 1_000 },
      )
      .toBe('completed');
    expect((await record('test.slow', 'slow:true'))?.state).toBe('failed');
    expect(failed).toEqual(['slow:true']);
    expect(await boss.fetch('test.slow.dlq', { batchSize: 10 })).toHaveLength(1);
  });

  it('[PLAT-2] the console redrives one dead-lettered job and leaves the others', async () => {
    const boss = await startBoss();
    const queue = queueOn(boss);
    const healed = new Set<string>();
    await queue.work(
      flakyJob,
      (job) =>
        healed.has(job.envelope.idempotency_key)
          ? Promise.resolve()
          : Promise.reject(new Error('synthetic failure')),
      FAST,
    );
    const admin = new JobAdmin({
      boss,
      types: [flakyJob.type],
      records: new JobRecordRepository(db),
      heartbeat: { schema: QUEUE_SCHEMA, queue: HEARTBEAT_QUEUE },
      logger,
    });
    for (const key of ['dead-1', 'dead-2']) {
      await queue.send(flakyJob, { ctx: ws, idempotencyKey: key, payload: {} });
    }
    await expect
      .poll(async () => (await admin.deadLetters(10)).length, { timeout: 60_000 })
      .toBe(2);
    const dead = await admin.deadLetters(10);
    expect(dead.map((d) => [d.type, d.workspaceId]).sort()).toEqual([
      [flakyJob.type, ws.workspaceId],
      [flakyJob.type, ws.workspaceId],
    ]);
    const first = dead.find((d) => d.idempotencyKey === 'dead-1');
    expect(first).toBeDefined();

    // Unknown ids and types are not found; nothing moves.
    expect(await admin.redrive(flakyJob.type, randomUUID())).toEqual({ outcome: 'not_found' });
    expect(await admin.redrive('test.unknown', first?.id ?? '')).toEqual({ outcome: 'not_found' });

    healed.add('dead-1');
    expect(await admin.redrive(flakyJob.type, first?.id ?? '')).toEqual({
      outcome: 'ok',
      workspaceId: ws.workspaceId,
    });
    await expect
      .poll(async () => (await record('test.flaky', 'dead-1'))?.state, { timeout: 60_000 })
      .toBe('completed');
    // The other one is still dead-lettered and still failed.
    expect((await admin.deadLetters(10)).map((d) => d.idempotencyKey)).toEqual(['dead-2']);
    expect((await record('test.flaky', 'dead-2'))?.state).toBe('failed');
    // A second redrive of the same id finds nothing.
    expect(await admin.redrive(flakyJob.type, first?.id ?? '')).toEqual({ outcome: 'not_found' });
    expect(await admin.lastHeartbeat()).toBeNull();
    // Leave the dead-letter queue empty for the tests after this one.
    healed.add('dead-2');
    const second = (await admin.deadLetters(10))[0];
    expect(await admin.redrive(flakyJob.type, second?.id ?? '')).toMatchObject({ outcome: 'ok' });
    await expect
      .poll(async () => (await record('test.flaky', 'dead-2'))?.state, { timeout: 60_000 })
      .toBe('completed');
  });

  it('[OPS-10] per-account cap of 4 never exceeded under 50 concurrent jobs', async () => {
    const boss = await startBoss();
    const queue = queueOn(boss);
    const accounts = [randomUUID(), randomUUID()];
    const active = new Map<string, number>();
    const peak = new Map<string, number>();
    let done = 0;
    await queue.work(
      cappedJob,
      async (job) => {
        const account = job.envelope.channel_account_id ?? 'none';
        const now = (active.get(account) ?? 0) + 1;
        active.set(account, now);
        peak.set(account, Math.max(peak.get(account) ?? 0, now));
        await new Promise((resolve) => setTimeout(resolve, 150));
        active.set(account, (active.get(account) ?? 1) - 1);
        done += 1;
      },
      { ...FAST, localConcurrency: 20 },
    );
    await Promise.all(
      Array.from({ length: 50 }, (_, n) =>
        queue.send(cappedJob, {
          ctx: ws,
          channelAccountId: accounts[n % 2] ?? '',
          idempotencyKey: `capped-${String(n)}`,
          payload: { n },
        }),
      ),
    );
    await expect.poll(() => done, { timeout: 120_000 }).toBe(50);
    for (const account of accounts) {
      expect(peak.get(account) ?? 0).toBeLessThanOrEqual(4);
      // The cap limits, it does not serialise: each account really ran jobs side by side.
      expect(peak.get(account) ?? 0).toBeGreaterThan(1);
    }
  });

  it('[NFR-3] the worker role cannot run queue DDL (that stays with the migrate job)', async () => {
    // pg-boss 12 creates a plain queue with an INSERT, but a partitioned queue needs CREATE TABLE,
    // which ob_app may never do (ADR-032).
    const boss = await startBoss();
    await expect(boss.createQueue('test.not_allowed', { partition: true })).rejects.toThrow(
      /permission denied/,
    );
  });

  it('[OPS-10] one worker never runs more jobs at once than its global cap, across queues', async () => {
    const boss = await startBoss();
    const queue = new JobQueue({
      boss,
      records: new JobRecordRepository(db),
      tenancy: new Tenancy(handlers.db),
      globalConcurrency: 3,
      logger,
    });
    let running = 0;
    let peak = 0;
    let done = 0;
    const handler = async () => {
      running += 1;
      peak = Math.max(peak, running);
      await new Promise((resolve) => setTimeout(resolve, 150));
      running -= 1;
      done += 1;
    };
    await queue.work(wideA, handler, { ...FAST, localConcurrency: 5 });
    await queue.work(wideB, handler, { ...FAST, localConcurrency: 5 });
    await Promise.all(
      Array.from({ length: 12 }, (_, n) =>
        queue.send(n % 2 === 0 ? wideA : wideB, {
          ctx: ws,
          idempotencyKey: `wide-${String(n)}`,
          payload: {},
        }),
      ),
    );
    await expect.poll(() => done, { timeout: 60_000 }).toBe(12);
    expect(peak).toBeLessThanOrEqual(3);
    expect(peak).toBeGreaterThan(1);
  });

  // T-2103 (PS-058 8), at pg-boss's own pace, as the worker runs: one question every 2 seconds.
  it('[CAP-5] [CAP-8] a full queue is worked without a pause, and a label does not wait for it', async () => {
    const JOBS = 30;
    const queue = queueOn(await startBoss());
    await Promise.all(
      Array.from({ length: JOBS }, (_, n) =>
        queue.send(queuedJob, { ctx: ws, idempotencyKey: `queued-${String(n)}`, payload: {} }),
      ),
    );
    await queue.send(labelJob, { ctx: ws, idempotencyKey: 'label', payload: {} });

    let done = 0;
    let running = 0;
    let peak = 0;
    let before: number | undefined;
    const began = Date.now();
    await queue.work(queuedJob, async () => {
      running += 1;
      peak = Math.max(peak, running);
      await new Promise((resolve) => setTimeout(resolve, 100));
      running -= 1;
      done += 1;
    });
    await queue.work(labelJob, () => {
      before = done;
      return Promise.resolve();
    });
    await expect.poll(() => done, { timeout: 90_000 }).toBe(JOBS);
    // One every 2 seconds would take a minute.
    expect(Date.now() - began).toBeLessThan(20_000);
    // One kind takes one place, however long its queue is.
    expect(peak).toBe(1);
    expect(before).toBeLessThan(JOBS / 2);
  });

  it('[NFR-3] /metrics reports queue depth and dead-letter size per job type', async () => {
    const boss = await startBoss();
    const queue = queueOn(boss);
    for (const n of [1, 2]) {
      await queue.send(idleJob, { ctx: ws, idempotencyKey: `idle-${String(n)}`, payload: {} });
    }
    const server = await startMetricsServer(
      queueMetrics({ boss, types: ['test.idle', 'test.flaky'] }),
      0,
    );
    try {
      const address = server.address();
      const port = typeof address === 'object' && address !== null ? address.port : 0;
      const scrape = async () => (await fetch(`http://127.0.0.1:${String(port)}/metrics`)).text();
      // Counts come from pg-boss's queue cache, refreshed by the supervisor (1 s in this test).
      await expect
        .poll(scrape, { timeout: 30_000 })
        .toContain('ob_queue_depth{queue="test.idle"} 2');
      const text = await scrape();
      expect(text).toContain('ob_queue_dead_letter_size{queue="test.flaky"} 0');
      expect(text).toContain('ob_queue_oldest_ready_seconds{queue="test.idle"}');
      expect((await fetch(`http://127.0.0.1:${String(port)}/other`)).status).toBe(404);
    } finally {
      server.close();
    }
  });

  it('[NFR-3] a job whose data fails validation goes to the DLQ without burning retries', async () => {
    const boss = await startBoss();
    let runs = 0;
    await queueOn(boss).work(
      onceJob,
      () => {
        runs += 1;
        return Promise.resolve();
      },
      FAST,
    );
    // Sent around JobQueue on purpose: no envelope at all.
    await boss.send('test.once', { not: 'an envelope' });
    await expect
      .poll(async () => (await boss.getQueueStats('test.once.dlq'))[0]?.queuedCount ?? 0, {
        timeout: 30_000,
      })
      .toBe(1);
    expect(runs).toBe(0);
  });

  it('[NFR-3] a stuck job is cut off by the worker transaction timeouts', async () => {
    // The worker's settings (WORKER_TX_TIMEOUTS), shortened so the test runs in seconds.
    const short = createMainDb({
      ...cluster.connection('ob_app'),
      max: 2,
      ...txTimeouts({ statementMs: 1_000, idleInTransactionMs: 1_000 }),
    });
    try {
      const boss = await startBoss();
      const failures = new Map<string, string>();
      await queueOn(boss, short).work(
        stuckJob,
        async (job) => {
          const query = (text: string) =>
            withTenantTransaction(short.db, job.ctx, (trx) => sql.raw(text).execute(trx));
          try {
            if (job.payload.mode === 'slow') {
              await query('SELECT pg_sleep(5)');
            } else {
              await query('SELECT 1');
              await new Promise((resolve) => setTimeout(resolve, 2_500)); // idle in transaction
              await query('SELECT 1');
            }
          } catch (err) {
            failures.set(job.payload.mode, String(err));
            throw err;
          }
        },
        FAST,
      );
      for (const mode of ['idle', 'slow'] as const) {
        await queueOn(boss, short).send(stuckJob, {
          ctx: ws,
          idempotencyKey: `stuck-${mode}`,
          payload: { mode },
        });
      }
      for (const mode of ['idle', 'slow']) {
        await expect
          .poll(async () => (await record('test.stuck', `stuck-${mode}`))?.state, {
            timeout: 60_000,
          })
          .toBe('failed');
      }
      expect(failures.get('slow')).toMatch(/statement timeout/);
      expect(failures.get('idle')).toMatch(/idle-in-transaction|terminat|not queryable/i);
    } finally {
      await short.destroy();
    }
  });

  it('[NFR-3] platform cron jobs are registered on Europe/London time', async () => {
    const boss = await startBoss();
    // The heartbeat queue already exists (the migrate job made it); reuse it for a nightly schedule.
    const nightly = definePlatformJob({ type: HEARTBEAT_QUEUE, cron: '15 3 * * *', heavy: true });
    await schedulePlatformJob(boss, nightly);
    expect(await boss.getSchedules()).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          name: HEARTBEAT_QUEUE,
          cron: '15 3 * * *',
          timezone: 'Europe/London',
        }),
      ]),
    );
  });
});
