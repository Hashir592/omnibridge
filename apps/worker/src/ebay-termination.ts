/**
 * EBAY-11, DEL-1 (6), DEL-3 (T-1503, ADR-097 2): the eBay termination. eBay terminated the
 * operator's keyset, so every eBay account of every workspace has all its eBay data destroyed within
 * eBay's 10 days, but the statutory finance subset (PRD 7.3, T-1805). The console starts it once and
 * queues one ebay.terminate job per workspace. That archives every eBay account there at once, and an
 * hour later each account's data goes from db-main and its buyer records from the vault. An account
 * is done when both are (db-main 0093); the hourly watch raises one critical platform notice when a
 * day is left with accounts not done.
 */
import type { Notifier, TenantContext } from '@omnibridge/core';
import type {
  AuditLog,
  CatalogueRepository,
  ChannelAccount,
  ChannelAccountRepository,
} from '@omnibridge/db';
import {
  ebayAccountPurgeJob,
  ebayTerminateJob,
  requestDeletion,
  type JobHandler,
  type JobQueue,
} from '@omnibridge/queue';

const DAY_MS = 86_400_000;
/**
 * From archiving an account to deleting its data: longer than any job may run, so one that was
 * reading eBay when the termination started cannot write any of it back. Amazon's day 10 needs no
 * such wait: its accounts have been idle for 10 days.
 */
export const EBAY_PURGE_DELAY_MS = 3_600_000;

/** One ebay.terminate job per termination and workspace (web's start uses the same key). */
export const terminateKey = (terminationId: string, workspaceId: string) =>
  `ebay.terminate:${terminationId}:${workspaceId}`;

/** What the watch reads of the termination, if one was started. */
export interface TerminationProgress {
  id: string;
  deadlineAt: Date;
  completedAt: Date | null;
  overdueAt: Date | null;
  accountsTotal: number;
  accountsDone: number;
}

/** What Disconnect does, by the system: the account is archived and its listings end. */
export async function endConnection(
  deps: {
    accounts: Pick<ChannelAccountRepository, 'archive'>;
    listings: Pick<CatalogueRepository, 'endAll'>;
    stock: { onListingsEnded(ctx: TenantContext, listingIds: readonly string[]): Promise<unknown> };
    audit: Pick<AuditLog, 'record'>;
  },
  ctx: TenantContext,
  account: Pick<ChannelAccount, 'id' | 'provider' | 'companyId' | 'displayName'>,
  at: Date,
): Promise<boolean> {
  const archived = await deps.accounts.archive(ctx, account.id);
  const ended = await deps.listings.endAll(ctx, account.id, at);
  if (ended.length > 0) await deps.stock.onListingsEnded(ctx, ended);
  if (archived) {
    await deps.audit.record(ctx, {
      action: 'connection.removed',
      actor: { kind: 'system' },
      entityId: account.id,
      before: {
        provider: account.provider,
        company_id: account.companyId,
        display_name: account.displayName,
      },
    });
  }
  return archived;
}

/**
 * ebay.terminate for one workspace: every eBay account that was there when the termination started is
 * archived, as Disconnect does it, so no job reads or writes eBay for it any more; those archived
 * before are included, as their data is still here. Its deletion is queued for an hour later, keyed by termination and account, so a retry queues
 * nothing twice.
 */
export function ebayTerminateHandler(deps: {
  accounts: Pick<ChannelAccountRepository, 'listTerminated' | 'archive'>;
  listings: Pick<CatalogueRepository, 'endAll'>;
  stock: { onListingsEnded(ctx: TenantContext, listingIds: readonly string[]): Promise<unknown> };
  audit: Pick<AuditLog, 'record'>;
  queue: Pick<JobQueue, 'send'>;
  now?: () => Date;
}): JobHandler<{ termination_id: string }> {
  return async ({ ctx, payload }) => {
    const at = (deps.now ?? (() => new Date()))();
    const ebay = await deps.accounts.listTerminated(ctx);
    for (const account of ebay) {
      await endConnection(deps, ctx, account, at);
      await deps.queue.send(ebayAccountPurgeJob, {
        ctx,
        channelAccountId: account.id,
        idempotencyKey: `ebay.account_purge:${payload.termination_id}:${account.id}`,
        payload: { termination_id: payload.termination_id },
        startAfter: new Date(at.getTime() + EBAY_PURGE_DELAY_MS),
      });
    }
    return { accounts: ebay.length };
  };
}

/**
 * ebay.account_purge for one account, in the job's one transaction: its data goes from db-main, and
 * the deletion of its buyer records is queued, seen only when the data is gone: the termination's, or
 * without one the closure's of its workspace (db-main refuses the purge of any other account). The
 * vault journals that run, which is where a restore of an older db-main learns of both.
 */
export function ebayAccountPurgeHandler(deps: {
  accounts: Pick<ChannelAccountRepository, 'archive' | 'purgeEbay'>;
  queue: Pick<JobQueue, 'send'>;
  now?: () => Date;
}): JobHandler<{ termination_id?: string | undefined }> {
  return async ({ ctx, envelope, payload }) => {
    const accountId = envelope.channel_account_id;
    if (accountId === undefined) throw new Error('ebay.account_purge needs a channel account');
    await deps.accounts.archive(ctx, accountId);
    const deleted = await deps.accounts.purgeEbay(
      ctx,
      accountId,
      (deps.now ?? (() => new Date()))(),
    );
    await requestDeletion(deps.queue, ctx, {
      trigger: payload.termination_id === undefined ? 'workspace_closure' : 'ebay_termination',
      scope: { type: 'channel_account', channel_account_id: accountId },
      idempotencyKey: `${payload.termination_id ?? 'closure'}:${accountId}`,
    });
    return { deleted: Object.values(deleted).reduce((sum, n) => sum + n, 0) };
  };
}

/**
 * Hourly: a termination not complete with a day or less of its 10 left raises one critical
 * platform notice (an operator must look: a dead-lettered deletion, a workspace the job missed).
 * Answers whether it is overdue now.
 */
export async function watchEbayTermination(deps: {
  terminations: {
    progress(): Promise<TerminationProgress | undefined>;
    markOverdue(id: string, at: Date): Promise<boolean>;
  };
  notifier: Pick<Notifier, 'raisePlatform'>;
  /** Every workspace, to queue its job again while the termination is open (same key). */
  directory?: { listIds(): Promise<string[]> };
  queue?: Pick<JobQueue, 'send'>;
  now: Date;
}): Promise<{ overdue: boolean }> {
  const t = await deps.terminations.progress();
  if (t === undefined || t.completedAt !== null) return { overdue: false };
  // A workspace whose job the start did not queue (web stopped half-way) is caught up here; a
  // job already queued keeps its key, so nothing is queued twice.
  if (deps.directory !== undefined && deps.queue !== undefined) {
    for (const workspaceId of await deps.directory.listIds()) {
      await deps.queue.send(ebayTerminateJob, {
        ctx: { workspaceId, companyIds: [] },
        idempotencyKey: terminateKey(t.id, workspaceId),
        payload: { termination_id: t.id },
      });
    }
  }
  if (deps.now.getTime() < t.deadlineAt.getTime() - DAY_MS) return { overdue: false };
  if (await deps.terminations.markOverdue(t.id, deps.now)) {
    await deps.notifier.raisePlatform(null, {
      type: 'ebay.termination_overdue',
      record: { kind: 'ebay_termination', id: t.id },
      params: { accounts_total: t.accountsTotal, accounts_done: t.accountsDone },
    });
  }
  return { overdue: true };
}
