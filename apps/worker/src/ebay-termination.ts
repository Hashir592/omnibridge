/**
 * EBAY-11, DEL-1 (6), DEL-3 (T-1503, ADR-097 2): the eBay termination. eBay terminated the
 * operator's keyset, so every eBay account of every workspace has its eBay buyer data destroyed
 * within eBay's 10 days. The console starts it once and queues one ebay.terminate job per
 * workspace; each queues the ebay_termination deletion of every eBay account there. Progress is
 * read from the deletion runs (db-main 0074); the hourly watch raises one critical platform notice
 * when a day is left with accounts not done.
 */
import type { Notifier } from '@omnibridge/core';
import type { ChannelAccountRepository } from '@omnibridge/db';
import {
  ebayTerminateJob,
  requestDeletion,
  type JobHandler,
  type JobQueue,
} from '@omnibridge/queue';

const DAY_MS = 86_400_000;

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

/**
 * ebay.terminate for one workspace: the ebay_termination deletion of each eBay account, archived
 * ones included (their buyer records may still be held). Keyed by termination and account, so a
 * retry queues nothing twice.
 */
export function ebayTerminateHandler(deps: {
  accounts: Pick<ChannelAccountRepository, 'list'>;
  queue: Pick<JobQueue, 'send'>;
}): JobHandler<{ termination_id: string }> {
  return async (job) => {
    const ebay = (await deps.accounts.list(job.ctx)).filter((a) => a.provider === 'ebay');
    for (const account of ebay) {
      await requestDeletion(deps.queue, job.ctx, {
        trigger: 'ebay_termination',
        scope: { type: 'channel_account', channel_account_id: account.id },
        idempotencyKey: `${job.payload.termination_id}:${account.id}`,
      });
    }
    return { accounts: ebay.length };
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
