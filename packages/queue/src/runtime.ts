import { randomUUID } from 'node:crypto';
import type { TenantContext, TenantRunner } from '@omnibridge/core';
import type { Logger } from '@omnibridge/logger';
import type { Db, JobWithMetadata, PgBoss, SendOptions, WorkOptions } from 'pg-boss';
import type { z } from 'zod';
import { QUEUE_SCHEMA } from './schema.ts';
import { deadLetterName, parseEnvelope, type JobDefinition, type JobEnvelope } from './job.ts';

export type JobState = 'queued' | 'active' | 'retrying' | 'completed' | 'failed';

export interface JobRecordPatch {
  state: JobState;
  attempt?: number;
  percent?: number;
  result?: Record<string, unknown> | null;
  errorCode?: string | null;
}

/**
 * Job records in db-main: idempotency and progress (NFR-3, NFR-4). Implemented in packages/db,
 * so this package stays free of database code. Every call runs in a tenant transaction.
 */
export interface JobRecordStore {
  /**
   * In one tenant transaction: insert the record unless (type, idempotency key) exists, and only
   * when it was new, call `enqueue` with a pg-boss connection bound to that same transaction.
   */
  createAndEnqueue(
    ctx: TenantContext,
    record: { id: string; type: string; idempotencyKey: string; companyId?: string | undefined },
    enqueue: (db: Db) => Promise<void>,
  ): Promise<{ id: string; created: boolean }>;
  update(
    ctx: TenantContext,
    key: { type: string; idempotencyKey: string },
    patch: JobRecordPatch,
  ): Promise<void>;
  /** Marks a record failed unless its job completed; false when it did, or there is no record. */
  fail(
    ctx: TenantContext,
    key: { type: string; idempotencyKey: string },
    errorCode: string,
  ): Promise<boolean>;
}

/**
 * A PostgreSQL semaphore (OPS-10): at most `cap` holders per scope at once, across all workers.
 * Implemented in packages/db with expiring leases, so a dead worker frees its slot.
 */
export interface ConcurrencyLimiter {
  acquire(
    ctx: TenantContext,
    scopeKey: string,
    cap: number,
    holder: string,
    ttlSeconds: number,
  ): Promise<boolean>;
  renew(ctx: TenantContext, scopeKey: string, holder: string, ttlSeconds: number): Promise<void>;
  release(ctx: TenantContext, scopeKey: string, holder: string): Promise<void>;
}

/**
 * In-process gate for the global worker concurrency cap: pg-boss caps each queue separately, so
 * this bounds the jobs one worker runs at once across every queue.
 */
class Gate {
  #running = 0;
  readonly #waiting: (() => void)[] = [];
  readonly #limit: number;

  constructor(limit: number) {
    this.#limit = limit;
  }

  async enter(): Promise<void> {
    if (this.#running < this.#limit) {
      this.#running += 1;
      return;
    }
    await new Promise<void>((resolve) => this.#waiting.push(resolve));
  }

  leave(): void {
    const next = this.#waiting.shift();
    if (next) next();
    else this.#running -= 1;
  }
}

/** A job pg-boss marked failed after its last try, as its table holds it. */
interface FailedJob {
  name: string;
  id: string;
  data: unknown;
  retryCount: number;
}

/** Most failed jobs one `releaseFailed` ends; the next minute takes the rest. */
const RELEASE_BATCH = 100;

/** How long `releaseFailed` waits for a handler that still runs past its time. */
const LATE_HANDLER_MS = 10 * 60_000;

/** How often a capped job retries for a free slot while all are taken. */
const SLOT_POLL_MS = 100;

export interface SendInput<T> {
  /**
   * The workspace of the job. A context bound to an open transaction (a request's `tenant`)
   * makes the job record and the pg-boss job part of that transaction (A-002, ADR-069): the
   * worker sees the job only once the request commits, and never if it rolls back.
   */
  ctx: TenantContext;
  channelAccountId?: string;
  /** The one company the job belongs to, if any: web shows it only with that company in scope. */
  companyId?: string;
  idempotencyKey: string;
  payload: T;
  /** Not before this time (a deferred provider write, T-0702). */
  startAfter?: Date;
}

export interface RunningJob<T> {
  /** The job's id: its job record's and pg-boss's, the one `send` returned. */
  readonly jobId: string;
  readonly envelope: JobEnvelope<T>;
  readonly payload: T;
  /**
   * The job's tenant context, bound to the one transaction the handler runs in (invariant 3):
   * every repository call made with it joins that transaction, which commits when the handler
   * resolves and rolls back when it throws.
   */
  readonly ctx: TenantContext;
  /** 1 on the first run, 2 on the first retry, and so on. */
  readonly attempt: number;
  /** Records progress for GET /jobs/{id} (NFR-4); commits at once, outside the job's transaction. */
  progress(percent: number): Promise<void>;
}

/** A handler resolves with its result: a plain object is stored for GET /jobs/:id, anything else as null. */
export type JobHandler<T> = (job: RunningJob<T>) => Promise<unknown>;

/** A job before its tenant transaction opens: no `ctx`, so no repository call can be made. */
export type PreparingJob<T> = Omit<RunningJob<T>, 'ctx'>;

/**
 * A job that calls out over the network (the vault, SMTP) before it writes to db-main (invariant
 * 3, F-M04h-05): `prepare` runs with no db-main transaction open, then `commit` runs in the
 * job's one tenant transaction with what `prepare` returned. Either may throw for a retry, so
 * both must be idempotent (invariant 19).
 */
export interface PhasedHandler<T, O> {
  prepare(job: PreparingJob<T>): Promise<O>;
  commit(job: RunningJob<T>, prepared: O): Promise<unknown>;
  /**
   * A-006 (ADR-069): called once, after the job's last attempt failed (it then goes to the
   * dead-letter queue), in a short tenant transaction of its own, so the work the job stands for
   * can record that it failed. Its own failure is logged and never replaces the job's error.
   */
  failed?(job: RunningJob<T>, err: unknown): Promise<void>;
}

/**
 * A failure no retry can mend, e.g. a provider answer the parser cannot read (INT-5). The job ends
 * at once: its record is failed with `code`, the `failed` hook runs, and the job waits in the
 * dead-letter queue to be redriven once the cause is fixed. `code` is a stable dotted code, never
 * a message or a value.
 */
export class PermanentJobError extends Error {
  readonly code: string;

  constructor(code: string, options?: { cause?: unknown }) {
    if (!/^[a-z][a-z0-9_]*(\.[a-z0-9_]+)+$/.test(code) || code.length > 64) {
      throw new Error('A PermanentJobError code must be a dotted lower-case code');
    }
    super(code, options);
    this.name = 'PermanentJobError';
    this.code = code;
  }
}

/**
 * A rate governor said wait (RL-4: a carrier account's 4 slots are all taken; ADR-079 2, ADR-089
 * 4). Not the job's fault and not a failure: the job is sent again for `until` with the same
 * envelope, and no attempt is spent. Thrown from a handler (usually its `prepare`, before any
 * provider call), so nothing it stands for has happened yet.
 */
export class GovernorWait extends Error {
  readonly until: Date;

  constructor(until: Date) {
    super('governor wait');
    this.name = 'GovernorWait';
    this.until = until;
  }
}

/**
 * Options a caller may tune per worker; the rest is fixed by the job definition. With a
 * `localConcurrency` above 1 only the first worker asks again at once after a job (see `work`);
 * the others keep pg-boss's poll.
 */
export type WorkTuning = Pick<WorkOptions, 'localConcurrency' | 'pollingIntervalSeconds'>;

/**
 * Sends and runs workspace jobs through pg-boss (ADR-009) with the envelope of invariant 19,
 * idempotency keys, per-account ordering or caps, progress records and dead-letter redrive.
 *
 * Each handler runs in one tenant transaction opened from its envelope (TEN-1, invariant 3).
 * The job record and lease bookkeeping run in their own short tenant transactions instead, so
 * progress and slots are visible while the job runs (PS-017). Give them a pool of their own, so
 * they never wait behind handler connections.
 */
export class JobQueue {
  readonly #boss: PgBoss;
  readonly #records: JobRecordStore;
  readonly #tenancy: TenantRunner;
  readonly #limiter: ConcurrencyLimiter | undefined;
  readonly #gate: Gate | undefined;
  readonly #log: Logger;
  /** The serial types this process works, each with how to record that one of its jobs failed. */
  readonly #serial = new Map<string, (job: FailedJob) => Promise<void>>();
  /**
   * The serial jobs whose handler runs here now, by job id: how many tries, since one may overlap
   * the next, and when `releaseFailed` first found the job failed all the same.
   */
  readonly #running = new Map<string, { tries: number; foundFailedAt?: number }>();

  constructor(options: {
    boss: PgBoss;
    records: JobRecordStore;
    /** Opens the one tenant transaction each handler runs in. */
    tenancy: TenantRunner;
    /** Required to run job types with a perAccountCap. */
    limiter?: ConcurrencyLimiter;
    /** Most jobs this process runs at once, across all queues (WORKER_CONCURRENCY). */
    globalConcurrency?: number;
    logger: Logger;
  }) {
    if (
      options.globalConcurrency !== undefined &&
      (!Number.isInteger(options.globalConcurrency) || options.globalConcurrency < 1)
    ) {
      throw new Error('globalConcurrency must be a positive integer');
    }
    this.#gate =
      options.globalConcurrency === undefined ? undefined : new Gate(options.globalConcurrency);
    this.#boss = options.boss;
    this.#records = options.records;
    this.#tenancy = options.tenancy;
    this.#limiter = options.limiter;
    this.#log = options.logger.child({ component: 'queue' });
  }

  /** Enqueues a job once per (workspace, type, idempotency key). A repeat returns the first id. */
  async send<P extends z.ZodType>(
    def: JobDefinition<P>,
    input: SendInput<z.infer<P>>,
  ): Promise<{ id: string; created: boolean }> {
    // A request can tie a job only to a company in its own scope (F-M02e-03); web could not show it.
    if (
      input.companyId !== undefined &&
      input.ctx.userId !== undefined &&
      !input.ctx.companyIds.includes(input.companyId)
    ) {
      throw new Error(`Job type ${def.type}: company is outside the caller's scope`);
    }
    if ((def.serialPerAccount || def.perAccountCap !== undefined) && !input.channelAccountId) {
      throw new Error(`Job type ${def.type} needs a channel account`);
    }
    const envelope = parseEnvelope(def, {
      workspace_id: input.ctx.workspaceId,
      ...(input.channelAccountId ? { channel_account_id: input.channelAccountId } : {}),
      idempotency_key: input.idempotencyKey,
      attempt: 0,
      type: def.type,
      payload: input.payload,
    });
    const id = randomUUID();
    const result = await this.#records.createAndEnqueue(
      input.ctx,
      { id, type: def.type, idempotencyKey: input.idempotencyKey, companyId: input.companyId },
      async (db) => {
        const options: SendOptions = { id, db };
        if (input.startAfter !== undefined) options.startAfter = input.startAfter;
        if (def.serialPerAccount && input.channelAccountId) {
          options.singletonKey = input.channelAccountId;
        }
        if (def.perAccountCap !== undefined && input.channelAccountId) {
          options.group = { id: input.channelAccountId };
        }
        await this.#boss.send(def.type, envelope, options);
      },
    );
    this.#log.info(
      {
        event: result.created ? 'job.queued' : 'job.duplicate',
        workspaceId: input.ctx.workspaceId,
        jobId: result.id,
        jobName: def.type,
      },
      result.created ? 'job queued' : 'job already queued for this idempotency key',
    );
    return result;
  }

  /**
   * Runs jobs of one type. The handler's return value (a phased handler's `commit` value) is
   * stored as the job's result.
   *
   * After each job the worker asks for the next one at once (T-2103, CAP-5), so a queue with work
   * is not held to one job per pg-boss poll. An empty answer puts it back on the poll. It still
   * runs one job at a time, so a kind with a long queue takes one of the global places, not all.
   * (pg-boss's own `burstWhenBatchFull` does nothing at a batch size of 1.)
   */
  async work<P extends z.ZodType, O = never>(
    def: JobDefinition<P>,
    handler: JobHandler<z.infer<P>> | PhasedHandler<z.infer<P>, O>,
    tuning: WorkTuning = {},
  ): Promise<string> {
    if (def.perAccountCap !== undefined && this.#limiter === undefined) {
      throw new Error(`Job type ${def.type} has a perAccountCap, so the queue needs a limiter`);
    }
    if (def.serialPerAccount) {
      this.#serial.set(def.type, (job) => this.#recordFailed(def, handler, job));
    }
    const options: WorkOptions & { includeMetadata: true } = {
      ...tuning,
      batchSize: 1,
      includeMetadata: true,
      ...(def.perAccountCap === undefined ? {} : { groupConcurrency: def.perAccountCap }),
    };
    const worker: { id?: string } = {};
    worker.id = await this.#boss.work<unknown, unknown, typeof options>(
      def.type,
      options,
      async (jobs: JobWithMetadata<unknown>[]) => {
        try {
          for (const job of jobs) await this.#inTurn(def, handler, job);
        } finally {
          if (worker.id !== undefined) this.#boss.notifyWorker(worker.id);
        }
      },
    );
    return worker.id;
  }

  /** Runs a job once this process has a place for it. */
  async #inTurn<P extends z.ZodType, O>(
    def: JobDefinition<P>,
    handler: JobHandler<z.infer<P>> | PhasedHandler<z.infer<P>, O>,
    job: JobWithMetadata<unknown>,
  ): Promise<void> {
    await this.#gate?.enter();
    try {
      // Its time at pg-boss already runs while it waits for a place. Once that is over pg-boss has
      // given the job to its next try, or ended it: started now, it could run beside that try.
      if (this.#gate !== undefined && job.signal.aborted) {
        this.#log.warn(
          { event: 'job.too_late', jobId: job.id, jobName: def.type },
          'job ran out of time before it had a place; not started',
        );
        // `releaseFailed` does this for a serial job.
        if (!def.serialPerAccount && job.retryCount >= job.retryLimit) {
          await this.#recordFailed(def, handler, job);
        }
        throw new Error('job ran out of time before it had a place');
      }
      const ran = def.serialPerAccount ? this.#started(job.id) : undefined;
      try {
        await this.#run(def, handler, job);
      } finally {
        ran?.();
      }
    } finally {
      this.#gate?.leave();
    }
  }

  async #run<P extends z.ZodType, O>(
    def: JobDefinition<P>,
    handler: JobHandler<z.infer<P>> | PhasedHandler<z.infer<P>, O>,
    job: JobWithMetadata<unknown>,
  ): Promise<void> {
    let envelope: JobEnvelope<z.infer<P>>;
    try {
      envelope = parseEnvelope(def, job.data);
    } catch (err) {
      // An envelope or payload that does not validate will never pass on a retry: send it straight
      // to the dead-letter queue (where it can be fixed and redriven) and mark its record failed.
      await this.#boss.send(deadLetterName(def), isPlainObject(job.data) ? job.data : {});
      await this.#failInvalid(def, job.data);
      this.#log.error(
        { event: 'job.invalid_envelope', jobId: job.id, jobName: def.type, err },
        'job data failed validation; moved to the dead-letter queue without retries',
      );
      return;
    }
    // For the bookkeeping only: job records and leases carry no company data.
    const ctx: TenantContext = { workspaceId: envelope.workspace_id, companyIds: [] };
    const key = { type: def.type, idempotencyKey: envelope.idempotency_key };
    const attempt = job.retryCount + 1;
    const fields = { workspaceId: ctx.workspaceId, jobId: job.id, jobName: def.type, attempt };
    const release = await this.#takeSlot(def, envelope, ctx, job);
    try {
      // Inside the try, so a failed update still releases the slot (F-M01-end-01).
      await this.#records.update(ctx, key, { state: 'active', attempt, errorCode: null });
      const base: PreparingJob<z.infer<P>> = {
        jobId: job.id,
        envelope: { ...envelope, attempt },
        payload: envelope.payload,
        attempt,
        progress: (percent) =>
          this.#records.update(ctx, key, {
            state: 'active',
            percent: Math.max(0, Math.min(100, Math.round(percent))),
          }),
      };
      let result: unknown;
      if (typeof handler === 'function') {
        result = await this.#tenancy.runWorkspace(
          { workspaceId: envelope.workspace_id },
          (tenant) => handler({ ...base, ctx: tenant }),
        );
      } else {
        // F-M04h-05: the network half first, with no db-main transaction open.
        const prepared = await handler.prepare(base);
        result = await this.#tenancy.runWorkspace(
          { workspaceId: envelope.workspace_id },
          (tenant) => handler.commit({ ...base, ctx: tenant }, prepared),
        );
      }
      await this.#records.update(ctx, key, {
        state: 'completed',
        percent: 100,
        result: isPlainObject(result) ? result : null,
      });
      this.#log.info({ event: 'job.completed', ...fields }, 'job completed');
    } catch (err) {
      if (def.serialPerAccount && job.signal.aborted) {
        // pg-boss ended this try already (out of time, or the worker is stopping): it retries the
        // job, or `releaseFailed` ends it. Settling it here too would dead-letter it twice.
        this.#log.warn({ event: 'job.too_late', ...fields, err }, 'job failed after its time');
        throw err;
      }
      if (err instanceof GovernorWait) {
        await this.#sendLater(def, envelope, job.data, err.until);
        await this.#records
          .update(ctx, key, { state: 'queued', errorCode: null })
          .catch((updateErr: unknown) => {
            this.#log.warn(
              { event: 'job.record_update_failed', ...fields, err: updateErr },
              'job record update failed',
            );
          });
        this.#log.info(
          { event: 'job.governor_wait', ...fields, until: err.until.toISOString() },
          'job told to wait by a governor; sent again for later',
        );
        return;
      }
      const permanent = err instanceof PermanentJobError;
      const last = permanent || job.retryCount >= job.retryLimit;
      // Log first and never let a failed record update replace the handler's error.
      this.#log.warn(
        {
          event: permanent ? 'job.failed_permanent' : last ? 'job.dead_lettered' : 'job.retrying',
          ...fields,
          ...(permanent ? { errorCode: err.code } : { err }),
        },
        last ? 'job failed; moved to the dead-letter queue' : 'job failed; will retry',
      );
      // pg-boss would retry a thrown job, so a permanent failure is dead-lettered here and completes.
      // So is a serial job's last one: left as failed in pg-boss, it would hold back every later job
      // of its account.
      const settle = permanent || (last && def.serialPerAccount);
      if (settle) {
        await this.#boss.send(deadLetterName(def), isPlainObject(job.data) ? job.data : {});
      }
      await this.#records
        .update(ctx, key, {
          state: last ? 'failed' : 'retrying',
          errorCode: permanent ? err.code : 'handler_failed',
        })
        .catch((updateErr: unknown) => {
          this.#log.warn(
            { event: 'job.record_update_failed', ...fields, err: updateErr },
            'job record update failed',
          );
        });
      if (last) await this.#failedHook(handler, job.id, envelope, attempt, err, fields);
      if (settle) return;
      throw err; // pg-boss retries, or moves the job to <type>.dlq after the last attempt
    } finally {
      await release();
    }
  }

  /** GovernorWait: the same job data again, not before `until`, under the same ordering rules. */
  async #sendLater<P extends z.ZodType>(
    def: JobDefinition<P>,
    envelope: JobEnvelope<z.infer<P>>,
    data: unknown,
    until: Date,
  ): Promise<void> {
    const options: SendOptions = { startAfter: until };
    const account = envelope.channel_account_id;
    if (def.serialPerAccount && account !== undefined) options.singletonKey = account;
    if (def.perAccountCap !== undefined && account !== undefined) options.group = { id: account };
    await this.#boss.send(def.type, isPlainObject(data) ? data : {}, options);
  }

  /** Marks the record of an invalid job failed, when the data still names its workspace and key. */
  async #failInvalid(def: JobDefinition, data: unknown): Promise<void> {
    if (!isPlainObject(data)) return;
    const { workspace_id: workspaceId, idempotency_key: idempotencyKey } = data;
    if (typeof workspaceId !== 'string' || typeof idempotencyKey !== 'string') return;
    await this.#records
      .update(
        { workspaceId, companyIds: [] },
        { type: def.type, idempotencyKey },
        {
          state: 'failed',
          errorCode: 'invalid_envelope',
        },
      )
      .catch(() => undefined);
  }

  /**
   * For capped job types, waits for one of the account's slots (OPS-10) and keeps its lease alive
   * while the job runs. pg-boss groupConcurrency already avoids most waits; this is the hard limit.
   * Returns the release function.
   */
  async #takeSlot(
    def: JobDefinition,
    envelope: { channel_account_id?: string | undefined },
    ctx: TenantContext,
    job: JobWithMetadata<unknown>,
  ): Promise<() => Promise<void>> {
    const limiter = this.#limiter;
    const cap = def.perAccountCap;
    if (cap === undefined || limiter === undefined) return () => Promise.resolve();
    const scope = `${def.type}:${envelope.channel_account_id ?? 'none'}`;
    const ttl = def.heartbeatSeconds * 2;
    const deadline = Date.now() + def.expireInSeconds * 1_000;
    while (!(await limiter.acquire(ctx, scope, cap, job.id, ttl))) {
      if (Date.now() > deadline)
        throw new Error(`No free slot for ${scope} before the job expired`);
      await new Promise((resolve) => setTimeout(resolve, SLOT_POLL_MS));
    }
    const timer = setInterval(
      () => {
        limiter.renew(ctx, scope, job.id, ttl).catch((err: unknown) => {
          this.#log.warn(
            { event: 'job.lease_renew_failed', jobId: job.id, err },
            'lease renew failed',
          );
        });
      },
      (ttl * 1_000) / 2,
    );
    return async () => {
      clearInterval(timer);
      await limiter.release(ctx, scope, job.id);
    };
  }

  /**
   * Ends the serial jobs pg-boss itself failed on their last try (T-2203): the worker died, or the
   * time ran out, so `#run` never settled them. pg-boss has put the copy in the dead-letter queue,
   * but the failed job stays in its queue and holds back every later job of its account. Records
   * the failure, runs the `failed` hook, and removes the job. Returns how many it ended.
   *
   * Called every minute by the worker, for the types this process works. The job goes last, so a
   * worker that stops halfway does the rest next time: a hook may run twice (invariant 19).
   *
   * pg-boss stops waiting for a handler that is out of time, but cannot stop the handler. While it
   * still runs here its job stays, so the account's next job does not run beside it; after ten
   * minutes the job goes all the same, so a handler that never returns holds nobody for good.
   */
  async releaseFailed(): Promise<number> {
    if (this.#serial.size === 0) return 0;
    const { rows }: { rows: FailedJob[] } = await this.#boss.getDb().executeSql(
      `SELECT name, id, data, retry_count AS "retryCount" FROM ${QUEUE_SCHEMA}.job
        WHERE state = 'failed' AND policy = 'key_strict_fifo' AND name = ANY($1::text[])
        ORDER BY completed_on LIMIT ${String(RELEASE_BATCH)}`,
      [[...this.#serial.keys()]],
    );
    let ended = 0;
    for (const job of rows) {
      if (this.#stillRuns(job.id)) continue;
      try {
        await this.#serial.get(job.name)?.(job);
        await this.#boss.deleteJob(job.name, job.id);
        ended += 1;
      } catch (err) {
        // The next minute tries it again; the other accounts do not wait for it.
        this.#log.error(
          { event: 'job.release_failed', jobId: job.id, jobName: job.name, err },
          'failed job could not be ended',
        );
      }
    }
    return ended;
  }

  /** Notes that a try of a serial job runs here; the answer ends the note. */
  #started(jobId: string): () => void {
    const entry = this.#running.get(jobId) ?? { tries: 0 };
    entry.tries += 1;
    this.#running.set(jobId, entry);
    return () => {
      entry.tries -= 1;
      if (entry.tries === 0) this.#running.delete(jobId);
    };
  }

  /** Whether a failed job's handler still runs here and has not had its ten minutes yet. */
  #stillRuns(jobId: string): boolean {
    const entry = this.#running.get(jobId);
    if (entry === undefined) return false;
    entry.foundFailedAt ??= Date.now();
    return Date.now() - entry.foundFailedAt < LATE_HANDLER_MS;
  }

  /** What `#run` would have written, had pg-boss not ended the job first. */
  async #recordFailed<P extends z.ZodType, O>(
    def: JobDefinition<P>,
    handler: JobHandler<z.infer<P>> | PhasedHandler<z.infer<P>, O>,
    job: FailedJob,
  ): Promise<void> {
    let envelope: JobEnvelope<z.infer<P>>;
    try {
      envelope = parseEnvelope(def, job.data);
    } catch {
      await this.#failInvalid(def, job.data);
      return;
    }
    const attempt = job.retryCount + 1;
    const ctx: TenantContext = { workspaceId: envelope.workspace_id, companyIds: [] };
    const fields = { workspaceId: ctx.workspaceId, jobId: job.id, jobName: def.type, attempt };
    const recorded = await this.#records.fail(
      ctx,
      { type: def.type, idempotencyKey: envelope.idempotency_key },
      'not_finished',
    );
    this.#log.warn(
      { event: 'job.dead_lettered', ...fields, errorCode: 'not_finished' },
      'job did not finish its last try; moved to the dead-letter queue',
    );
    // A handler that ran out of time may still have finished after it: then nothing failed.
    if (!recorded) return;
    await this.#failedHook(handler, job.id, envelope, attempt, new Error('not finished'), fields);
  }

  /** A-006: tells the work the job stands for that it failed; never throws. */
  async #failedHook<P, O>(
    handler: JobHandler<P> | PhasedHandler<P, O>,
    jobId: string,
    envelope: JobEnvelope<P>,
    attempt: number,
    err: unknown,
    fields: Readonly<Record<string, unknown>>,
  ): Promise<void> {
    if (typeof handler === 'function' || handler.failed === undefined) return;
    const failed = handler.failed.bind(handler);
    await this.#tenancy
      .runWorkspace({ workspaceId: envelope.workspace_id }, (tenant) =>
        failed(
          {
            jobId,
            envelope: { ...envelope, attempt },
            payload: envelope.payload,
            attempt,
            ctx: tenant,
            progress: () => Promise.resolve(),
          },
          err,
        ),
      )
      .catch((hookErr: unknown) => {
        this.#log.error(
          { event: 'job.failed_hook_failed', ...fields, err: hookErr },
          'job failure could not be recorded',
        );
      });
  }

  /** Moves every dead-lettered job of a type back to its queue (the redrive API, NFR-3). */
  async redrive(def: JobDefinition): Promise<number> {
    const count = await this.#boss.redrive(deadLetterName(def));
    this.#log.info(
      { event: 'job.redriven', jobName: def.type, count },
      'dead-lettered jobs redriven',
    );
    return count;
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
