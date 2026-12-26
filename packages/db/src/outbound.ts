import { randomUUID } from 'node:crypto';
import type { TenantContext } from '@omnibridge/core';
import { sql, type Kysely, type RawBuilder } from 'kysely';
import type { ChannelProvider, MainDb } from './schema.ts';
import { withTenantTransaction } from './tenant.ts';

export type OutboundState = 'pending' | 'sending' | 'sent' | 'failed' | 'cancelled';
export type PauseReason = 'kill_switch' | 'maintenance';

export interface OutboundWrite {
  id: string;
  channelAccountId: string;
  provider: ChannelProvider;
  operation: string;
  urgent: boolean;
  payload: Record<string, unknown>;
  state: OutboundState;
  pausedReason: PauseReason | null;
  attempts: number;
  dispatchSeq: number;
  claimedAt: Date | null;
  /** INV-8: what the provider said of a write it is still working on; null otherwise. */
  progress: Record<string, unknown> | null;
}

export interface NewOutboundWrite {
  channelAccountId: string;
  provider: ChannelProvider;
  operation: string;
  urgent: boolean;
  idempotencyKey: string;
  /** IDs, SKUs, numbers and pii_ref values only (invariant 7a). */
  payload: Record<string, unknown>;
  /** Held until then (TRK-1's hold, ADR-089 3): the recovery sweep leaves it alone till due. */
  notBefore?: Date;
}

/**
 * Automated provider writes (T-0702, app.outbound_writes): the intent row of invariant 3. A write
 * is inserted in its caller's transaction, then a job sends it; the switches are read just before
 * the send (invariant 20). Every call runs in the caller's tenant context.
 */
/**
 * F-M12-end-02: when a write was first tried (sent, or failed in a way that may have reached the
 * provider). Set once; an admin's re-send never clears it (ADR-089 3).
 */
const firstAttempt = (at: Date) => sql<Date>`coalesce(first_attempted_at, ${at})`;

/** What may hold a write back, as it is now. */
export interface OutboundGate {
  maintenance: boolean;
  paused: boolean;
  closed: boolean;
}

export class OutboundWriteRepository {
  readonly #db: Kysely<MainDb>;

  constructor(db: Kysely<MainDb>) {
    this.#db = db;
  }

  /** Once per idempotency key: a repeat answers the first write's id. */
  insert(
    ctx: TenantContext,
    input: NewOutboundWrite,
    at: Date,
  ): Promise<{ id: string; created: boolean }> {
    return withTenantTransaction(this.#db, ctx, async (trx) => {
      const id = randomUUID();
      const inserted = await trx
        .insertInto('app.outbound_writes')
        .values({
          workspace_id: ctx.workspaceId,
          id,
          channel_account_id: input.channelAccountId,
          provider: input.provider,
          operation: input.operation,
          urgent: input.urgent,
          idempotency_key: input.idempotencyKey,
          payload: JSON.stringify(input.payload),
          ...(input.notBefore === undefined ? {} : { next_attempt_at: input.notBefore }),
          created_at: at,
          updated_at: at,
        })
        .onConflict((oc) => oc.columns(['workspace_id', 'idempotency_key']).doNothing())
        .returning('id')
        .executeTakeFirst();
      if (inserted !== undefined) return { id, created: true };
      const existing = await trx
        .selectFrom('app.outbound_writes')
        .select('id')
        .where('workspace_id', '=', ctx.workspaceId)
        .where('idempotency_key', '=', input.idempotencyKey)
        .executeTakeFirstOrThrow();
      return { id: existing.id, created: false };
    });
  }

  async get(ctx: TenantContext, id: string): Promise<OutboundWrite | undefined> {
    const row = await withTenantTransaction(this.#db, ctx, (trx) =>
      trx
        .selectFrom('app.outbound_writes')
        .selectAll()
        .where('workspace_id', '=', ctx.workspaceId)
        .where('id', '=', id)
        .executeTakeFirst(),
    );
    if (row === undefined) return undefined;
    return {
      id: row.id,
      channelAccountId: row.channel_account_id,
      provider: row.provider,
      operation: row.operation,
      urgent: row.urgent,
      payload: row.payload,
      state: row.state,
      pausedReason: row.paused_reason,
      attempts: Number(row.attempts),
      dispatchSeq: Number(row.dispatch_seq),
      claimedAt: row.claimed_at,
      progress: row.progress,
    };
  }

  /**
   * The two switches as they are now (SAFE-2, SAFE-3), read just before a send (invariant 20):
   * the platform's maintenance switch, and this account's kill switch. `closed`: the workspace is
   * archived (PLAT-2), which is final, so its write never goes.
   */
  gate(ctx: TenantContext, channelAccountId: string): Promise<OutboundGate> {
    return withTenantTransaction(this.#db, ctx, async (trx) => {
      const { rows } = await sql<{ maintenance: boolean; closed: boolean }>`
        SELECT m.maintenance, EXISTS (
                 SELECT 1 FROM app.workspaces w
                  WHERE w.id = ${ctx.workspaceId}::uuid AND w.status = 'archived') AS closed
          FROM app.maintenance_state() m`.execute(trx);
      const account = await trx
        .selectFrom('app.channel_accounts')
        .select('paused_at')
        .where('workspace_id', '=', ctx.workspaceId)
        .where('id', '=', channelAccountId)
        .executeTakeFirst();
      return {
        maintenance: rows[0]?.maintenance === true,
        // An account this context cannot see is treated as paused: nothing is sent blind.
        paused: account === undefined || account.paused_at !== null,
        closed: rows[0]?.closed === true,
      };
    });
  }

  /** PLAT-2: a waiting write of an archived workspace, which never goes. */
  async cancel(ctx: TenantContext, id: string, at: Date): Promise<void> {
    await withTenantTransaction(this.#db, ctx, (trx) =>
      trx
        .updateTable('app.outbound_writes')
        .set({ state: 'cancelled', paused_reason: null, updated_at: at })
        .where('workspace_id', '=', ctx.workspaceId)
        .where('id', '=', id)
        .where('state', '=', 'pending')
        .execute(),
    );
  }

  /** Held by a switch: it waits, pending, and costs no attempt (SAFE-2, SAFE-3). */
  async pause(ctx: TenantContext, id: string, reason: PauseReason, at: Date): Promise<void> {
    await this.#update(ctx, id, {
      state: 'pending',
      paused_reason: reason,
      claimed_at: null,
      updated_at: at,
    });
  }

  /** The writes a switch is holding, oldest first. */
  pausedIds(
    ctx: TenantContext,
    filter: { channelAccountId?: string; reason: PauseReason },
  ): Promise<{ id: string; channelAccountId: string }[]> {
    return withTenantTransaction(this.#db, ctx, async (trx) => {
      let q = trx
        .selectFrom('app.outbound_writes')
        .select(['id', 'channel_account_id'])
        .where('workspace_id', '=', ctx.workspaceId)
        .where('state', '=', 'pending')
        .where('paused_reason', '=', filter.reason);
      if (filter.channelAccountId !== undefined) {
        q = q.where('channel_account_id', '=', filter.channelAccountId);
      }
      const rows = await q.orderBy('created_at').orderBy('id').execute();
      return rows.map((r) => ({ id: r.id, channelAccountId: r.channel_account_id }));
    });
  }

  /** Released from a pause: the next dispatch number, or undefined when no switch holds it now. */
  unpause(ctx: TenantContext, id: string, at: Date): Promise<number | undefined> {
    return this.#nextDispatch(
      ctx,
      id,
      at,
      { paused_reason: null, next_attempt_at: null },
      sql<boolean>`state = 'pending' AND paused_reason IS NOT NULL`,
    );
  }

  /**
   * Recovery: a write a switch held, or one whose worker died (its claim is older than
   * `staleBefore`; that counts as an attempt, as it may have been sent). Undefined when the write
   * moved on since the sweep listed it, so a finished write is never sent again.
   */
  redispatch(
    ctx: TenantContext,
    id: string,
    at: Date,
    staleBefore: Date,
  ): Promise<number | undefined> {
    return this.#nextDispatch(
      ctx,
      id,
      at,
      {
        state: 'pending',
        claimed_at: null,
        attempts: sql<number>`attempts + CASE WHEN state = 'sending' THEN 1 ELSE 0 END`,
        first_attempted_at: sql<Date>`CASE WHEN state = 'sending'
                                           THEN coalesce(first_attempted_at, ${at}) ELSE first_attempted_at END`,
      },
      sql<boolean>`(state = 'pending' OR (state = 'sending' AND claimed_at < ${staleBefore}))`,
    );
  }

  /** Takes it for sending; false when another worker has it or it is no longer pending. */
  async claim(ctx: TenantContext, id: string, at: Date): Promise<boolean> {
    const row = await withTenantTransaction(this.#db, ctx, (trx) =>
      trx
        .updateTable('app.outbound_writes')
        .set({ state: 'sending', claimed_at: at, paused_reason: null, updated_at: at })
        .where('workspace_id', '=', ctx.workspaceId)
        .where('id', '=', id)
        .where('state', '=', 'pending')
        .returning('id')
        .executeTakeFirst(),
    );
    return row !== undefined;
  }

  /**
   * Back to pending until `until`: a governor's wait (no attempt) or a failed send that may work
   * later (one attempt). Answers the next dispatch number and the attempts so far.
   */
  defer(
    ctx: TenantContext,
    id: string,
    input: {
      until: Date;
      attempted: boolean;
      at: Date;
      errorCode?: string;
      progress?: Record<string, unknown>;
    },
  ): Promise<{ dispatchSeq: number; attempts: number }> {
    return withTenantTransaction(this.#db, ctx, async (trx) => {
      const row = await trx
        .updateTable('app.outbound_writes')
        .set({
          state: 'pending',
          claimed_at: null,
          next_attempt_at: input.until,
          attempts: sql<number>`attempts + ${input.attempted ? 1 : 0}`,
          ...(input.attempted ? { first_attempted_at: firstAttempt(input.at) } : {}),
          dispatch_seq: sql<number>`dispatch_seq + 1`,
          ...(input.errorCode === undefined ? {} : { last_error_code: input.errorCode }),
          ...(input.progress === undefined ? {} : { progress: JSON.stringify(input.progress) }),
          updated_at: input.at,
        })
        .where('workspace_id', '=', ctx.workspaceId)
        .where('id', '=', id)
        .returning(['dispatch_seq', 'attempts'])
        .executeTakeFirstOrThrow();
      return { dispatchSeq: Number(row.dispatch_seq), attempts: Number(row.attempts) };
    });
  }

  async sent(
    ctx: TenantContext,
    id: string,
    result: Record<string, unknown>,
    at: Date,
  ): Promise<void> {
    await this.#update(ctx, id, {
      state: 'sent',
      attempts: sql<number>`attempts + 1`,
      first_attempted_at: firstAttempt(at),
      result: JSON.stringify(result),
      sent_at: at,
      claimed_at: null,
      updated_at: at,
    });
  }

  async fail(
    ctx: TenantContext,
    id: string,
    input: { code: string; attempted: boolean; at: Date },
  ): Promise<void> {
    await this.#update(ctx, id, {
      state: 'failed',
      attempts: sql<number>`attempts + ${input.attempted ? 1 : 0}`,
      ...(input.attempted ? { first_attempted_at: firstAttempt(input.at) } : {}),
      last_error_code: input.code,
      claimed_at: null,
      updated_at: input.at,
    });
  }

  /** SAFE-3: the workspaces holding writes for maintenance (IDs only, through a definer). */
  async maintenanceWorkspaces(): Promise<string[]> {
    const { rows } = await sql<{ workspace_id: string }>`
      SELECT workspace_id FROM app.outbound_maintenance_workspaces()`.execute(this.#db);
    return rows.map((r) => r.workspace_id);
  }

  /**
   * The recovery sweep's work: writes a worker took but never finished (its claim is older than
   * `staleBefore`), writes due before then whose send job died, and writes a switch held that is
   * now off.
   */
  recoverable(
    ctx: TenantContext,
    input: { staleBefore: Date; maintenance: boolean },
  ): Promise<{ id: string; channelAccountId: string }[]> {
    return withTenantTransaction(this.#db, ctx, async (trx) => {
      const rows = await trx
        .selectFrom('app.outbound_writes as w')
        .innerJoin('app.channel_accounts as a', (j) =>
          j
            .onRef('a.workspace_id', '=', 'w.workspace_id')
            .onRef('a.id', '=', 'w.channel_account_id'),
        )
        .select(['w.id', 'w.channel_account_id'])
        .where('w.workspace_id', '=', ctx.workspaceId)
        .where((eb) =>
          eb.or([
            eb.and([eb('w.state', '=', 'sending'), eb('w.claimed_at', '<', input.staleBefore)]),
            // Due long ago but never sent: its send job died before the claim.
            eb.and([
              eb('w.state', '=', 'pending'),
              eb('w.paused_reason', 'is', null),
              eb(sql<Date>`coalesce(w.next_attempt_at, w.updated_at)`, '<', input.staleBefore),
            ]),
            eb.and([
              eb('w.state', '=', 'pending'),
              eb('w.paused_reason', '=', 'kill_switch'),
              eb('a.paused_at', 'is', null),
            ]),
            ...(input.maintenance
              ? []
              : [
                  eb.and([
                    eb('w.state', '=', 'pending'),
                    eb('w.paused_reason', '=', 'maintenance'),
                  ]),
                ]),
          ]),
        )
        .orderBy('w.created_at')
        .limit(1000)
        .execute();
      return rows.map((r) => ({ id: r.id, channelAccountId: r.channel_account_id }));
    });
  }

  async #nextDispatch(
    ctx: TenantContext,
    id: string,
    at: Date,
    extra: Record<string, unknown>,
    guard: RawBuilder<boolean>,
  ): Promise<number | undefined> {
    const row = await withTenantTransaction(this.#db, ctx, (trx) =>
      trx
        .updateTable('app.outbound_writes')
        .set({ ...extra, dispatch_seq: sql<number>`dispatch_seq + 1`, updated_at: at })
        .where('workspace_id', '=', ctx.workspaceId)
        .where('id', '=', id)
        .where(guard)
        .returning('dispatch_seq')
        .executeTakeFirst(),
    );
    return row === undefined ? undefined : Number(row.dispatch_seq);
  }

  async #update(ctx: TenantContext, id: string, set: Record<string, unknown>): Promise<void> {
    await withTenantTransaction(this.#db, ctx, (trx) =>
      trx
        .updateTable('app.outbound_writes')
        .set(set)
        .where('workspace_id', '=', ctx.workspaceId)
        .where('id', '=', id)
        .execute(),
    );
  }
}
