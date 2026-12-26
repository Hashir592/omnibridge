import type { TenantContext, TenantRunner } from '@omnibridge/core';
import { createLogger } from '@omnibridge/logger';
import type { JobWithMetadata, PgBoss } from 'pg-boss';
import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { defineJob } from './job.ts';
import {
  GovernorWait,
  JobQueue,
  PermanentJobError,
  type ConcurrencyLimiter,
  type JobRecordStore,
} from './runtime.ts';

const WORKSPACE = '00000000-0000-4000-8000-000000000001';
const ACCOUNT = '00000000-0000-4000-8000-0000000000aa';

const capped = defineJob({
  type: 'test.capped',
  payload: z.object({}),
  perAccountCap: 1,
  heartbeatSeconds: 10,
});

function job(id: string): JobWithMetadata<unknown> {
  return {
    id,
    name: capped.type,
    data: {
      workspace_id: WORKSPACE,
      channel_account_id: ACCOUNT,
      idempotency_key: id,
      attempt: 0,
      type: capped.type,
      payload: {},
    },
    retryCount: 0,
    retryLimit: 3,
  } as unknown as JobWithMetadata<unknown>;
}

/** A tenancy that records each transaction it opens and the context it hands the handler. */
function spyTenancy() {
  const opened: { workspaceId: string }[] = [];
  const contexts: TenantContext[] = [];
  const tenancy: TenantRunner = {
    runWorkspace: (actor, fn) => {
      opened.push({ workspaceId: actor.workspaceId });
      const ctx: TenantContext = { workspaceId: actor.workspaceId, companyIds: ['company-1'] };
      contexts.push(ctx);
      return fn(ctx);
    },
    runMember: () => Promise.reject(new Error('jobs never run as a member')),
    run: (ctx, fn) => fn(ctx),
  };
  return { tenancy, opened, contexts };
}

/** An in-memory semaphore with the same contract as the PostgreSQL one, counting each call. */
function spyLimiter() {
  const holders = new Set<string>();
  const calls = { acquire: 0, renew: 0, release: 0 };
  const limiter: ConcurrencyLimiter = {
    acquire: (_ctx, _scope, cap, holder) => {
      calls.acquire += 1;
      if (holders.size >= cap) return Promise.resolve(false);
      holders.add(holder);
      return Promise.resolve(true);
    },
    renew: () => {
      calls.renew += 1;
      return Promise.resolve();
    },
    release: (_ctx, _scope, holder) => {
      calls.release += 1;
      holders.delete(holder);
      return Promise.resolve();
    },
  };
  return { limiter, calls, holders };
}

describe('JobQueue per-account lease', () => {
  it('[OPS-10] [NFR-3] a failed "active" record update releases the lease and stops its renewal', async () => {
    vi.useFakeTimers();
    try {
      const { limiter, calls, holders } = spyLimiter();
      let failNext = true;
      const records: JobRecordStore = {
        createAndEnqueue: () => Promise.reject(new Error('unused')),
        fail: () => Promise.reject(new Error('unused')),
        update: (_ctx, _key, patch) => {
          if (patch.state === 'active' && failNext) {
            failNext = false;
            return Promise.reject(new Error('db down'));
          }
          return Promise.resolve();
        },
      };
      let run: ((jobs: JobWithMetadata<unknown>[]) => Promise<void>) | undefined;
      const boss = {
        work: (_name: string, _opts: unknown, cb: typeof run) => {
          run = cb;
          return Promise.resolve('worker-1');
        },
        notifyWorker: () => undefined,
      } as unknown as PgBoss;
      const logger = createLogger({
        service: 'test',
        version: '0',
        destination: { write: () => 0 },
      });
      const { tenancy } = spyTenancy();
      const queue = new JobQueue({ boss, records, limiter, tenancy, logger });
      const handled: string[] = [];
      await queue.work(capped, ({ envelope }) => {
        handled.push(envelope.idempotency_key);
        return Promise.resolve({});
      });

      await expect(run?.([job('job-1')])).rejects.toThrow('db down');
      expect(calls.release).toBe(1);
      expect(holders.size).toBe(0);

      const renewsAfterFailure = calls.renew;
      await vi.advanceTimersByTimeAsync(60_000);
      expect(calls.renew).toBe(renewsAfterFailure);

      await run?.([job('job-2')]);
      expect(handled).toEqual(['job-2']);
      expect(calls.release).toBe(2);
    } finally {
      vi.useRealTimers();
    }
  });
});

// A-006 (ADR-069): confirmed is not completed. A phased handler learns when its job has failed
// for the last time, in the job's tenant transaction, so the work it stands for can say failed.
describe('JobQueue final failure of a phased handler (A-006)', () => {
  const phased = defineJob({ type: 'test.phased', payload: z.object({}) });
  const phasedJob = (retryCount: number) =>
    ({
      id: 'job-final',
      name: phased.type,
      data: {
        workspace_id: WORKSPACE,
        idempotency_key: 'k',
        attempt: 0,
        type: phased.type,
        payload: {},
      },
      retryCount,
      retryLimit: 2,
    }) as unknown as JobWithMetadata<unknown>;

  async function setup(failedHook: (jobId: string, ctx: TenantContext) => Promise<void>) {
    const records: JobRecordStore = {
      createAndEnqueue: () => Promise.reject(new Error('unused')),
      fail: () => Promise.reject(new Error('unused')),
      update: () => Promise.resolve(),
    };
    let run: ((jobs: JobWithMetadata<unknown>[]) => Promise<void>) | undefined;
    const boss = {
      work: (_name: string, _opts: unknown, cb: typeof run) => {
        run = cb;
        return Promise.resolve('worker-1');
      },
      notifyWorker: () => undefined,
    } as unknown as PgBoss;
    const logger = createLogger({ service: 'test', version: '0', destination: { write: () => 0 } });
    const { tenancy, opened } = spyTenancy();
    const queue = new JobQueue({ boss, records, tenancy, logger });
    await queue.work(phased, {
      prepare: () => Promise.reject(new Error('vault down')),
      commit: () => Promise.resolve({}),
      failed: (job) => failedHook(job.jobId, job.ctx),
    });
    return { run: (j: JobWithMetadata<unknown>) => run?.([j]), opened };
  }

  it('[DEL-4] the failed hook runs once, on the last attempt only, in a tenant transaction', async () => {
    const calls: { jobId: string; workspaceId: string }[] = [];
    const { run, opened } = await setup((jobId, ctx) => {
      calls.push({ jobId, workspaceId: ctx.workspaceId });
      return Promise.resolve();
    });
    await expect(run(phasedJob(0))).rejects.toThrow('vault down');
    await expect(run(phasedJob(1))).rejects.toThrow('vault down');
    expect(calls).toEqual([]);
    await expect(run(phasedJob(2))).rejects.toThrow('vault down');
    expect(calls).toEqual([{ jobId: 'job-final', workspaceId: WORKSPACE }]);
    expect(opened).toEqual([{ workspaceId: WORKSPACE }]);
  });

  it('[DEL-4] a failing hook never replaces the handler error', async () => {
    const { run } = await setup(() => Promise.reject(new Error('db down')));
    await expect(run(phasedJob(2))).rejects.toThrow('vault down');
  });
});

describe('JobQueue tenant transactions (TEN-1)', () => {
  const plain = defineJob({ type: 'test.plain', payload: z.object({}) });
  const logger = createLogger({ service: 'test', version: '0', destination: { write: () => 0 } });

  function harness() {
    const spy = spyTenancy();
    const updates: TenantContext[] = [];
    const sent: string[] = [];
    let run: ((jobs: JobWithMetadata<unknown>[]) => Promise<void>) | undefined;
    const boss = {
      work: (_name: string, _opts: unknown, cb: typeof run) => {
        run = cb;
        return Promise.resolve('worker-1');
      },
      notifyWorker: () => undefined,
      send: (name: string) => {
        sent.push(name);
        return Promise.resolve('dlq-id');
      },
    } as unknown as PgBoss;
    const records: JobRecordStore = {
      createAndEnqueue: () => Promise.reject(new Error('unused')),
      fail: () => Promise.reject(new Error('unused')),
      update: (ctx) => {
        updates.push(ctx);
        return Promise.resolve();
      },
    };
    const queue = new JobQueue({ boss, records, tenancy: spy.tenancy, logger });
    return { ...spy, updates, sent, queue, run: (jobs: JobWithMetadata<unknown>[]) => run?.(jobs) };
  }

  const data = (extra: Record<string, unknown> = {}) =>
    ({
      id: 'job-1',
      name: plain.type,
      data: { idempotency_key: 'k-1', attempt: 0, type: plain.type, payload: {}, ...extra },
      retryCount: 0,
      retryLimit: 3,
    }) as unknown as JobWithMetadata<unknown>;

  it('[TEN-1] job without workspace in envelope is rejected', async () => {
    const h = harness();
    const handled: unknown[] = [];
    await h.queue.work(plain, (job) => {
      handled.push(job);
      return Promise.resolve();
    });
    await h.run([data()]);
    await h.run([data({ workspace_id: 'not-a-uuid' })]);
    expect(handled).toEqual([]);
    expect(h.opened).toEqual([]);
    expect(h.sent).toEqual(['test.plain.dlq', 'test.plain.dlq']);
  });

  it('[TEN-1] a handler runs in one tenant transaction opened from its envelope; bookkeeping stays outside it', async () => {
    const h = harness();
    const seen: TenantContext[] = [];
    await h.queue.work(plain, async (job) => {
      seen.push(job.ctx);
      await job.progress(50);
      return {};
    });
    await h.run([data({ workspace_id: WORKSPACE })]);
    expect(h.opened).toEqual([{ workspaceId: WORKSPACE }]);
    expect(seen).toHaveLength(1);
    expect(seen[0]).toBe(h.contexts[0]);
    expect(seen[0]?.companyIds).toEqual(['company-1']);
    // Progress and state updates commit on their own (PS-017): never the handler's context.
    expect(h.updates.length).toBeGreaterThanOrEqual(3);
    for (const ctx of h.updates) {
      expect(ctx).not.toBe(seen[0]);
      expect(ctx.workspaceId).toBe(WORKSPACE);
    }
  });

  it('[TEN-1] a phased handler prepares outside any tenant transaction, then commits in one (F-M04h-05)', async () => {
    const h = harness();
    const order: string[] = [];
    const committed: unknown[] = [];
    await h.queue.work(plain, {
      prepare: (job) => {
        // Network work (the vault) runs here: no transaction is open yet, and no ctx is given.
        order.push(`prepare:${String(h.opened.length)}`);
        expect('ctx' in job).toBe(false);
        return Promise.resolve({ removed: 3 });
      },
      commit: (job, prepared) => {
        order.push(`commit:${String(h.opened.length)}`);
        expect(job.ctx).toBe(h.contexts[0]);
        committed.push(prepared);
        return Promise.resolve({ records: prepared.removed });
      },
    });
    await h.run([data({ workspace_id: WORKSPACE })]);
    expect(order).toEqual(['prepare:0', 'commit:1']);
    expect(committed).toEqual([{ removed: 3 }]);
    expect(h.opened).toHaveLength(1);
  });

  it('[TEN-1] a failing prepare opens no transaction and fails the job for a retry', async () => {
    const h = harness();
    await h.queue.work(plain, {
      prepare: () => Promise.reject(new Error('vault down')),
      commit: () => Promise.resolve({}),
    });
    await expect(h.run([data({ workspace_id: WORKSPACE })])).rejects.toThrow(/vault down/);
    expect(h.opened).toEqual([]);
  });
});

// INT-5 (T-0701): a failure that no retry can mend (a provider answer our parser cannot read) ends
// the job at once: no retries, the record says why, and the job waits in the dead-letter queue to
// be redriven once the parser is fixed.
describe('JobQueue permanent failure (INT-5)', () => {
  const permanent = defineJob({ type: 'test.permanent', payload: z.object({}) });
  const logger = createLogger({ service: 'test', version: '0', destination: { write: () => 0 } });
  const permanentJob = {
    id: 'job-p',
    name: permanent.type,
    data: {
      workspace_id: WORKSPACE,
      idempotency_key: 'k-p',
      attempt: 0,
      type: permanent.type,
      payload: {},
    },
    retryCount: 0,
    retryLimit: 5,
  } as unknown as JobWithMetadata<unknown>;

  it('[INT-5] a PermanentJobError fails the job once, cleanly: no retry, dead-lettered, recorded', async () => {
    const patches: { state: string; errorCode?: string | null | undefined }[] = [];
    const sent: string[] = [];
    let run: ((jobs: JobWithMetadata<unknown>[]) => Promise<void>) | undefined;
    const boss = {
      work: (_name: string, _opts: unknown, cb: typeof run) => {
        run = cb;
        return Promise.resolve('worker-1');
      },
      notifyWorker: () => undefined,
      send: (name: string) => {
        sent.push(name);
        return Promise.resolve('dlq-id');
      },
    } as unknown as PgBoss;
    const records: JobRecordStore = {
      createAndEnqueue: () => Promise.reject(new Error('unused')),
      fail: () => Promise.reject(new Error('unused')),
      update: (_ctx, _key, patch) => {
        patches.push({ state: patch.state, errorCode: patch.errorCode });
        return Promise.resolve();
      },
    };
    const { tenancy } = spyTenancy();
    const queue = new JobQueue({ boss, records, tenancy, logger });
    const failedCalls: string[] = [];
    await queue.work(permanent, {
      prepare: () => Promise.reject(new PermanentJobError('provider.parser_failed')),
      commit: () => Promise.resolve({}),
      failed: (job, err) => {
        failedCalls.push(`${job.jobId}:${(err as PermanentJobError).code}`);
        return Promise.resolve();
      },
    });

    // Resolves: pg-boss completes the job instead of retrying it.
    await expect(run?.([permanentJob])).resolves.toBeUndefined();
    expect(sent).toEqual(['test.permanent.dlq']);
    expect(patches.at(-1)).toEqual({ state: 'failed', errorCode: 'provider.parser_failed' });
    expect(failedCalls).toEqual(['job-p:provider.parser_failed']);
  });

  it('[INT-5] a PermanentJobError code must be a stable dotted code', () => {
    expect(() => new PermanentJobError('Parser failed: field x')).toThrow(/code/);
  });
});

// RL-4, ADR-079 2, ADR-089 4: a full carrier cap is a governor wait. The job is sent again for
// later with the same data, completes without failing, and spends no attempt.
describe('JobQueue governor wait (RL-4)', () => {
  const waiting = defineJob({ type: 'test.waiting', payload: z.object({}), perAccountCap: 2 });
  const logger = createLogger({ service: 'test', version: '0', destination: { write: () => 0 } });
  const data = {
    workspace_id: WORKSPACE,
    channel_account_id: ACCOUNT,
    idempotency_key: 'k-w',
    attempt: 0,
    type: waiting.type,
    payload: {},
  };
  const waitingJob = {
    id: 'job-w',
    name: waiting.type,
    data,
    retryCount: 2,
    retryLimit: 3,
  } as unknown as JobWithMetadata<unknown>;

  it('[RL-4] a GovernorWait sends the job again for later, unchanged, and nothing fails', async () => {
    const patches: { state: string; errorCode?: string | null | undefined }[] = [];
    const sent: { name: string; data: unknown; options: Record<string, unknown> }[] = [];
    let run: ((jobs: JobWithMetadata<unknown>[]) => Promise<void>) | undefined;
    const boss = {
      work: (_name: string, _opts: unknown, cb: typeof run) => {
        run = cb;
        return Promise.resolve('worker-1');
      },
      notifyWorker: () => undefined,
      send: (name: string, body: unknown, options: Record<string, unknown>) => {
        sent.push({ name, data: body, options });
        return Promise.resolve('job-later');
      },
    } as unknown as PgBoss;
    const records: JobRecordStore = {
      createAndEnqueue: () => Promise.reject(new Error('unused')),
      fail: () => Promise.reject(new Error('unused')),
      update: (_ctx, _key, patch) => {
        patches.push({ state: patch.state, errorCode: patch.errorCode });
        return Promise.resolve();
      },
    };
    const limiter: ConcurrencyLimiter = {
      acquire: () => Promise.resolve(true),
      renew: () => Promise.resolve(),
      release: () => Promise.resolve(),
    };
    const { tenancy, opened } = spyTenancy();
    const queue = new JobQueue({ boss, records, tenancy, limiter, logger });
    const until = new Date('2026-11-28T12:00:30.000Z');
    let failed = 0;
    await queue.work(waiting, {
      prepare: () => Promise.reject(new GovernorWait(until)),
      commit: () => Promise.resolve({}),
      failed: () => {
        failed += 1;
        return Promise.resolve();
      },
    });

    // On its last attempt, still no failure: the wait is not the job's fault.
    await expect(run?.([waitingJob])).resolves.toBeUndefined();
    expect(sent).toEqual([
      {
        name: 'test.waiting',
        data,
        options: { startAfter: until, group: { id: ACCOUNT } },
      },
    ]);
    expect(patches.at(-1)).toEqual({ state: 'queued', errorCode: null });
    expect(failed).toBe(0);
    expect(opened).toEqual([]);
  });
});

// T-2203: jobs pg-boss itself ended, because the worker died or the time ran out.
describe('JobQueue and jobs that did not finish (NFR-3)', () => {
  const serial = defineJob({ type: 'test.serial', payload: z.object({}), serialPerAccount: true });
  const logger = createLogger({ service: 'test', version: '0', destination: { write: () => 0 } });
  const data = (key: string) => ({
    workspace_id: WORKSPACE,
    channel_account_id: ACCOUNT,
    idempotency_key: key,
    attempt: 0,
    type: serial.type,
    payload: {},
  });

  /** The last try of a job whose time is up. */
  const lateJob = (key: string) =>
    ({
      id: 'late',
      name: serial.type,
      data: data(key),
      retryCount: 3,
      retryLimit: 3,
      signal: AbortSignal.abort(),
    }) as unknown as JobWithMetadata<unknown>;

  function setUp(failed: { id: string; key: string }[]) {
    const sent: string[] = [];
    const deleted: string[] = [];
    const patches: string[] = [];
    let run: ((jobs: JobWithMetadata<unknown>[]) => Promise<void>) | undefined;
    const boss = {
      work: (_name: string, _opts: unknown, cb: typeof run) => {
        run = cb;
        return Promise.resolve('worker-1');
      },
      notifyWorker: () => undefined,
      send: (name: string) => {
        sent.push(name);
        return Promise.resolve('sent');
      },
      getDb: () => ({
        executeSql: () =>
          Promise.resolve({
            rows: failed.map((f) => ({
              name: serial.type,
              id: f.id,
              data: data(f.key),
              retryCount: 2,
            })),
          }),
      }),
      deleteJob: (_name: string, id: string) => {
        deleted.push(id);
        return Promise.resolve();
      },
    } as unknown as PgBoss;
    const records: JobRecordStore = {
      createAndEnqueue: () => Promise.reject(new Error('unused')),
      update: (_ctx, _key, patch) => {
        patches.push(patch.state);
        return Promise.resolve();
      },
      fail: (_ctx, key) =>
        key.idempotencyKey === 'broken'
          ? Promise.reject(new Error('db is away'))
          : Promise.resolve(key.idempotencyKey !== 'finished-late'),
    };
    const queue = new JobQueue({ boss, records, tenancy: spyTenancy().tenancy, logger });
    return { queue, sent, deleted, patches, start: (j: JobWithMetadata<unknown>[]) => run?.(j) };
  }

  it('[NFR-3] one failed job that cannot be recorded stays for the next minute; the others end', async () => {
    const t = setUp([
      { id: 'j1', key: 'broken' },
      { id: 'j2', key: 'lost' },
      { id: 'j3', key: 'finished-late' },
    ]);
    const told: string[] = [];
    await t.queue.work(serial, {
      prepare: () => Promise.resolve(),
      commit: () => Promise.resolve(),
      failed: (job) => {
        told.push(job.envelope.idempotency_key);
        return Promise.resolve();
      },
    });
    expect(await t.queue.releaseFailed()).toBe(2);
    expect(t.deleted).toEqual(['j2', 'j3']);
    // The one that finished after its time did its work, so nothing is told that it failed.
    expect(told).toEqual(['lost']);
  });

  it('[NFR-3] a job still running here past its time keeps its account until it returns', async () => {
    const t = setUp([{ id: 'late', key: 'lost' }]);
    let finish: () => void = () => undefined;
    await t.queue.work(
      serial,
      () =>
        new Promise<void>((resolve) => {
          finish = resolve;
        }),
    );
    const running = t.start([lateJob('lost')]);
    await vi.waitFor(() => {
      expect(t.patches).toEqual(['active']);
    });
    expect(await t.queue.releaseFailed()).toBe(0);
    expect(t.deleted).toEqual([]);
    finish();
    await running;
    expect(await t.queue.releaseFailed()).toBe(1);
    expect(t.deleted).toEqual(['late']);
  });

  it('[NFR-3] a job that never returns holds its account for ten minutes, not for good', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-12-22T12:00:00Z') });
    try {
      const t = setUp([{ id: 'late', key: 'lost' }]);
      await t.queue.work(serial, () => new Promise<void>(() => undefined));
      void t.start([lateJob('lost')]);
      expect(await t.queue.releaseFailed()).toBe(0);
      vi.setSystemTime(new Date('2026-12-22T12:09:00Z'));
      expect(await t.queue.releaseFailed()).toBe(0);
      vi.setSystemTime(new Date('2026-12-22T12:10:00Z'));
      expect(await t.queue.releaseFailed()).toBe(1);
      expect(t.deleted).toEqual(['late']);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    ['an error', new Error('late')],
    ['a permanent error', new PermanentJobError('provider.parser_failed')],
    ['a governor wait', new GovernorWait(new Date('2026-12-22T12:00:00Z'))],
  ])(
    '[NFR-3] a try that ends after its time with %s settles nothing itself',
    async (_what, err) => {
      const t = setUp([]);
      await t.queue.work(serial, () => Promise.reject(err));
      await expect(t.start([lateJob('late')])).rejects.toBe(err);
      expect(t.sent).toEqual([]);
      expect(t.patches).toEqual(['active']);
    },
  );
});

// T-2103 (PS-058 8): one worker per kind of job, which asks again at once after a job.
describe('JobQueue keeps up with a queue that has work (CAP-5, CAP-8)', () => {
  const busy = defineJob({
    type: 'test.busy',
    payload: z.object({}),
    retry: { limit: 1, delaySeconds: 0 },
  });
  const other = defineJob({ type: 'test.other', payload: z.object({}) });
  const logger = createLogger({ service: 'test', version: '0', destination: { write: () => 0 } });

  type Run = (jobs: JobWithMetadata<unknown>[]) => Promise<void>;

  function setUp(globalConcurrency?: number) {
    const runs = new Map<string, Run>();
    const options = new Map<string, Record<string, unknown>>();
    const woken: string[] = [];
    const patches: string[] = [];
    const recorded: string[] = [];
    const boss = {
      work: (name: string, opts: Record<string, unknown>, cb: Run) => {
        runs.set(name, cb);
        options.set(name, opts);
        return Promise.resolve(`worker of ${name}`);
      },
      notifyWorker: (id: string) => {
        woken.push(id);
      },
    } as unknown as PgBoss;
    const records: JobRecordStore = {
      createAndEnqueue: () => Promise.reject(new Error('unused')),
      update: (_ctx, _key, patch) => {
        patches.push(patch.state);
        return Promise.resolve();
      },
      fail: (_ctx, key, code) => {
        recorded.push(`${key.idempotencyKey}:${code}`);
        return Promise.resolve(true);
      },
    };
    const queue = new JobQueue({
      boss,
      records,
      tenancy: spyTenancy().tenancy,
      ...(globalConcurrency === undefined ? {} : { globalConcurrency }),
      logger,
    });
    return { queue, runs, options, woken, patches, recorded };
  }

  const jobOf = (type: string, key: string, signal: AbortSignal, retryCount = 0) =>
    ({
      id: key,
      name: type,
      data: { workspace_id: WORKSPACE, idempotency_key: key, attempt: 0, type, payload: {} },
      retryCount,
      retryLimit: 1,
      signal,
    }) as unknown as JobWithMetadata<unknown>;
  const inTime = () => new AbortController().signal;

  it('[CAP-5] a worker asks for the next job at once when a job is done, and also when it failed', async () => {
    const t = setUp();
    let fail = false;
    await t.queue.work(busy, () => (fail ? Promise.reject(new Error('no')) : Promise.resolve()));
    // An idle worker keeps pg-boss's own pace: one worker for the kind, and nothing wakes it.
    expect(t.options.get(busy.type)).toEqual({ batchSize: 1, includeMetadata: true });
    expect(t.woken).toEqual([]);

    await t.runs.get(busy.type)?.([jobOf(busy.type, 'k1', inTime())]);
    expect(t.woken).toEqual(['worker of test.busy']);
    fail = true;
    await expect(t.runs.get(busy.type)?.([jobOf(busy.type, 'k2', inTime())])).rejects.toThrow('no');
    expect(t.woken).toEqual(['worker of test.busy', 'worker of test.busy']);
  });

  it.each([
    { what: 'with a try left is left to its retry', retryCount: 0, recorded: [], told: [] },
    {
      what: 'on its last try is recorded as failed',
      retryCount: 1,
      recorded: ['late:not_finished'],
      told: ['late'],
    },
  ])(
    '[NFR-3] a job whose time ran out while it waited for a place never starts, and $what',
    async ({ retryCount, recorded, told }) => {
      const t = setUp(1);
      let release: () => void = () => undefined;
      await t.queue.work(other, () => new Promise<void>((resolve) => (release = resolve)));
      const started: string[] = [];
      const failed: string[] = [];
      await t.queue.work(busy, {
        prepare: (job) => {
          started.push(job.jobId);
          return Promise.resolve();
        },
        commit: () => Promise.resolve(),
        failed: (job) => {
          failed.push(job.jobId);
          return Promise.resolve();
        },
      });

      const holder = t.runs.get(other.type)?.([jobOf(other.type, 'holder', inTime())]);
      await vi.waitFor(() => {
        expect(t.patches).toEqual(['active']);
      });
      const time = new AbortController();
      const late = t.runs.get(busy.type)?.([jobOf(busy.type, 'late', time.signal, retryCount)]);
      time.abort();
      release();
      await holder;
      await expect(late).rejects.toThrow(/time/);
      expect(started).toEqual([]);
      expect(t.recorded).toEqual(recorded);
      expect(failed).toEqual(told);

      // The place is free again.
      await t.runs.get(busy.type)?.([jobOf(busy.type, 'next', inTime())]);
      expect(started).toEqual(['next']);
    },
  );
});
