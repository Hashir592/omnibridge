import { londonDate, type Notifier, type TenantContext, type TenantRunner } from '@omnibridge/core';
import { type Connection, type OrderIngest, type OrderReads } from '@omnibridge/db';
import type { Logger } from '@omnibridge/logger';
import { PII_HARD_LIMIT_MS, piiExpiryDate } from '@omnibridge/order-ingest';
import {
  ebayFeedbackJob,
  ebayFirstCallJob,
  ebayMessagesJob,
  ebayStandardsJob,
  financeReadJob,
  ordersOrphanSweepJob,
  ordersSyncAccountsJob,
  syncPollJob,
  type JobHandler,
  type JobQueue,
  type PhasedHandler,
  type SyncStreamName,
} from '@omnibridge/queue';
import { type VaultClient } from '@omnibridge/vault-client';
import { MATCH_MAX } from '@omnibridge/vault-client/schemas';

// The ingest step itself moved to packages/order-ingest (T-1101), shared with the website push.
export {
  orderIngestPorts,
  orderIngestStream,
  PII_HARD_LIMIT_MS,
  piiDeleteAfter,
  piiExpiryDate,
  toIncoming,
  websiteChannelOrder,
  type OrderStreamDeps,
} from '@omnibridge/order-ingest';

/*
 * M10 order ingest in the worker (T-1001: ORD-4, DEL-1, FA-10, FA-16). Vault first: buyer details
 * go to pii-vault with no transaction open, then the order goes to db-main in the sync job's
 * transaction, keyed by channel account and external order ID on both sides. If the db-main write
 * fails, the vault record is an orphan the nightly sweep expires; it already carries the 90-day
 * backstop (PRD 7.3), so it can never outlive that.
 */

const DAY_MS = 86_400_000;
/**
 * FA-10: a vault record younger than this may belong to an ingest still writing db-main, or to a
 * sync job still retrying (its retries end well inside a day). Older ones with no order go.
 */
const ORPHAN_GRACE_MS = DAY_MS;

/**
 * orders.group_recompute (ORD-9, C3.2). With no transaction open, the vault's `match` capability
 * says which of the account's awaiting orders share a buyer and delivery address (order subjects
 * only, never PII); then, in the job's transaction, db-main links them under an advisory lock.
 * The labelled orders placed near them go along: one still waiting may have come too late (SHP-9).
 */
export function ordersGroupRecomputeHandler(deps: {
  tenancy: Pick<TenantRunner, 'runWorkspace'>;
  reads: Pick<OrderReads, 'groupCandidates' | 'labelledNearby' | 'applyGroups'>;
  vault: Pick<VaultClient, 'match'>;
  /** ADR-087: a group that would take a 21st order raises one notice. */
  notifier?: Pick<Notifier, 'raise'>;
}): PhasedHandler<Record<string, never>, [string, string][]> {
  return {
    prepare: async (job) => {
      const workspaceId = job.envelope.workspace_id;
      const accountId = job.envelope.channel_account_id;
      if (accountId === undefined) return [];
      const [waiting, labelled] = await deps.tenancy.runWorkspace({ workspaceId }, async (ctx) => {
        const orders = await deps.reads.groupCandidates(ctx, accountId);
        if (orders.length === 0) return [[], []];
        return [orders, await deps.reads.labelledNearby(ctx, accountId)];
      });
      // Match keys are exact, so "shares a key with" is a class. One vault call for them all, the
      // waiting orders first.
      const newest = waiting.slice(-MATCH_MAX);
      if (newest.length === 0) return [];
      const room = MATCH_MAX - newest.length;
      if (room > 0) newest.push(...labelled.slice(-room));
      const { groups } = await deps.vault.match({
        workspace_id: workspaceId,
        channel_account_id: accountId,
        pii_refs: newest.map((c) => c.piiRef),
      });
      return groups.flatMap((subjects) =>
        subjects.map((s): [string, string] => [s, subjects[0] ?? s]),
      );
    },
    commit: async (job, classes) => {
      const accountId = job.envelope.channel_account_id;
      if (accountId === undefined) return { groups: 0 };
      const { groups, full } = await deps.reads.applyGroups(job.ctx, accountId, new Map(classes));
      // One notice per full group (one per record): the orders beyond 20 start a new group.
      for (const f of full) {
        await deps.notifier?.raise(job.ctx, {
          type: 'orders.group_full',
          record: { kind: 'order_group', id: f.groupId },
          signal: 'derived',
          companyId: f.companyId,
          channelAccountId: accountId,
        });
      }
      return { groups, full: full.length };
    },
  };
}

/**
 * orders.pii_expiry (DEL-1, ADR-068): the buyer record of a dispatched or delivered order goes at
 * that date plus the PII window. The vault call runs with no transaction open; the vault journals
 * the change off-site. A date already past moves to now, so the next hourly run deletes it.
 */
export function ordersPiiExpiryHandler(deps: {
  tenancy: Pick<TenantRunner, 'runWorkspace'>;
  ingest: Pick<OrderIngest, 'piiExpiryOf' | 'retentionDays'>;
  vault: Pick<VaultClient, 'setExpiry'>;
  now?: () => Date;
}): PhasedHandler<
  { order_id: string; reason: 'dispatch' | 'delivery' | 'void' },
  { updated: number }
> {
  const now = deps.now ?? (() => new Date());
  return {
    prepare: async (job) => {
      const actor = { workspaceId: job.envelope.workspace_id };
      const [target, days] = await deps.tenancy.runWorkspace(actor, async (ctx) => {
        const rows = await deps.ingest.piiExpiryOf(ctx, [job.payload.order_id]);
        return [rows[0], await deps.ingest.retentionDays(ctx)] as const;
      });
      if (target === undefined) return { updated: 0 };
      // From the order as it is now, so jobs that run out of order agree: a label void (ADR-089 3)
      // clears the dispatch date, and an order not dispatched keeps placement + 90 days.
      const due = piiExpiryDate({
        placedAt: target.placedAt,
        shippedAt: target.deliveredAt ?? target.dispatchedAt,
        retentionDays: days,
        now: now(),
      });
      const at = Math.min(
        Math.max(due.getTime(), now().getTime()),
        now().getTime() + PII_HARD_LIMIT_MS,
      );
      return deps.vault.setExpiry({
        workspace_id: job.envelope.workspace_id,
        pii_refs: [target.piiRef],
        delete_after: new Date(at).toISOString(),
        reason: job.payload.reason,
      });
    },
    commit: (_job, result) => Promise.resolve(result),
  };
}

/**
 * orders.orphan_sweep (FA-10): vault order records older than a day that no order points at
 * are expired now, so the next hourly run deletes them through the one deletion service.
 * IDs only; one short read per page, no transaction across a vault call.
 */
export function ordersOrphanSweepHandler(deps: {
  tenancy: Pick<TenantRunner, 'runWorkspace'>;
  ingest: Pick<OrderIngest, 'knownPiiRefs'>;
  vault: Pick<VaultClient, 'subjects' | 'setExpiry'>;
  logger: Logger;
  now?: () => Date;
  /** How old a vault record must be before it can be an orphan (default a day). */
  graceMs?: number;
}): PhasedHandler<Record<string, never>, { orphans: number }> {
  const now = deps.now ?? (() => new Date());
  const grace = deps.graceMs ?? ORPHAN_GRACE_MS;
  return {
    prepare: async (job) => {
      const workspaceId = job.envelope.workspace_id;
      const before = new Date(now().getTime() - grace).toISOString();
      let after: string | undefined;
      let orphans = 0;
      for (let page = 0; page < 1000; page += 1) {
        const res = await deps.vault.subjects({
          workspace_id: workspaceId,
          subject_type: 'order',
          created_before: before,
          limit: 500,
          ...(after === undefined ? {} : { after }),
        });
        const refs = res.records.map((r) => r.pii_ref);
        const known = await deps.tenancy.runWorkspace({ workspaceId }, (ctx) =>
          deps.ingest.knownPiiRefs(ctx, refs),
        );
        const lost = refs.filter((r) => !known.has(r));
        if (lost.length > 0) {
          await deps.vault.setExpiry({
            workspace_id: workspaceId,
            pii_refs: lost,
            delete_after: now().toISOString(),
            reason: 'orphan',
          });
          orphans += lost.length;
        }
        if (res.next === null) break;
        after = res.next;
      }
      if (orphans > 0) {
        deps.logger.warn(
          { event: 'orders.orphans_expired', workspaceId, count: orphans },
          'vault order records with no order expired',
        );
      }
      return { orphans };
    },
    commit: (_job, result) => Promise.resolve(result),
  };
}

/** The order stream of each sales channel. */
const ORDER_STREAMS: Partial<Record<Connection['provider'], SyncStreamName>> = {
  amazon: 'amazon.orders',
  ebay: 'ebay.orders',
  website: 'website.orders',
};

/** The slot of a time, for the poll keys: one poll per account per slot. */
function slotOf(at: Date, minutes: number): string {
  const ms = minutes * 60_000;
  return new Date(Math.floor(at.getTime() / ms) * ms).toISOString().slice(0, 16);
}

/** eBay's 5-minute slot (EBAY-6, CAP-6: new orders within 5 minutes). */
export function pollSlot(at: Date): string {
  return slotOf(at, 5);
}

/** Amazon's 2-minute slot (PRD 3.1 "poll every 2 min per account", ADR-104 7). */
export function amazonPollSlot(at: Date): string {
  return slotOf(at, 2);
}

/**
 * WEB-4: a website pushes its orders as they happen, so its read only catches calls that never
 * arrived: once a night, from 02:00 London time, keyed by the London day.
 */
export function websiteNightSlot(at: Date): string | undefined {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Europe/London',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(at);
  const part = (type: string) => parts.find((p) => p.type === type)?.value ?? '';
  if (Number(part('hour')) < 2) return undefined;
  return `${part('year')}-${part('month')}-${part('day')}`;
}

/**
 * orders.sync_accounts: one sync.poll per connected Amazon account per 2-minute slot, per eBay
 * account per 5-minute slot, and per website account per night (WEB-4). An Amazon account its
 * first call has not confirmed is polled too, and its poll skips it (the gate, AMZ-6). An eBay account
 * whose shop is not proven yet (ADR-123) gets that first call instead: a lost one is made up for, and
 * so is an account that signed in before there was one.
 */
export function ordersSyncAccountsHandler(deps: {
  connections: { list(ctx: TenantContext, now: Date): Promise<readonly Connection[]> };
  queue: Pick<JobQueue, 'send'>;
  now?: () => Date;
}): JobHandler<Record<string, never>> {
  const now = deps.now ?? (() => new Date());
  return async ({ ctx }) => {
    const slot = pollSlot(now());
    const amazonSlot = amazonPollSlot(now());
    const night = websiteNightSlot(now());
    let sent = 0;
    for (const account of await deps.connections.list(ctx, now())) {
      const stream = ORDER_STREAMS[account.provider];
      if (stream === undefined || account.status === 'disconnected') continue;
      if (account.ebaySignIn?.state === 'checking') {
        await deps.queue.send(ebayFirstCallJob, {
          ctx,
          channelAccountId: account.id,
          idempotencyKey: `ebay.first_call:${account.id}:${slot}`,
          payload: {},
        });
        sent += 1;
        continue;
      }
      const key =
        account.provider === 'website' ? night : account.provider === 'amazon' ? amazonSlot : slot;
      if (key === undefined) continue;
      await deps.queue.send(syncPollJob, {
        ctx,
        channelAccountId: account.id,
        idempotencyKey: `sync.poll:${stream}:${account.id}:${key}`,
        payload: { stream },
      });
      sent += 1;
      if (account.provider === 'website') continue;
      // FEE-1, FEE-4: an Amazon or eBay account's fees and payouts, every 6 hours.
      await deps.queue.send(financeReadJob, {
        ctx,
        channelAccountId: account.id,
        idempotencyKey: `finance.read:${account.id}:${slotOf(now(), 360)}`,
        payload: {},
      });
      sent += 1;
      if (account.provider !== 'ebay') continue;
      // EBAY-6: an eBay account's messages each quarter of an hour (CS-1), its feedback every
      // 2 hours (CS-3), and its seller standards once a London day (HLT-2).
      for (const [job, slot] of [
        [ebayMessagesJob, slotOf(now(), 15)],
        [ebayFeedbackJob, slotOf(now(), 120)],
        [ebayStandardsJob, londonDate(now())],
      ] as const) {
        await deps.queue.send(job, {
          ctx,
          channelAccountId: account.id,
          idempotencyKey: `${job.type}:${account.id}:${slot}`,
          payload: {},
        });
        sent += 1;
      }
    }
    return { sent };
  };
}

/**
 * Every 2 minutes and on each 5-minute mark: one orders.sync_accounts job per workspace, keyed by
 * the minute of the run, so no run is taken for an earlier one.
 */
export async function sweepOrdersSync({
  directory,
  queue,
  now = new Date(),
}: {
  directory: { listIds(): Promise<string[]> };
  queue: Pick<JobQueue, 'send'>;
  now?: Date;
}): Promise<number> {
  const ids = await directory.listIds();
  for (const workspaceId of ids) {
    await queue.send(ordersSyncAccountsJob, {
      ctx: { workspaceId, companyIds: [] },
      idempotencyKey: `orders.sync_accounts:${slotOf(now, 1)}`,
      payload: {},
    });
  }
  return ids.length;
}

/** Nightly: one orders.orphan_sweep job per workspace (FA-10). */
export async function sweepOrderOrphans({
  directory,
  queue,
  now = new Date(),
}: {
  directory: { listIds(): Promise<string[]> };
  queue: Pick<JobQueue, 'send'>;
  now?: Date;
}): Promise<number> {
  const ids = await directory.listIds();
  for (const workspaceId of ids) {
    await queue.send(ordersOrphanSweepJob, {
      ctx: { workspaceId, companyIds: [] },
      idempotencyKey: `orders.orphan_sweep:${londonDate(now)}`,
      payload: {},
    });
  }
  return ids.length;
}
