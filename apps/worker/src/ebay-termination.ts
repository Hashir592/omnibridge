/**
 * EBAY-11, DEL-1 (6), DEL-3 (T-1503, ADR-097 2): the eBay termination. Built in T-1503's next
 * commit; the tests are written first.
 */
import type { Notifier } from '@omnibridge/core';
import type { ChannelAccountRepository } from '@omnibridge/db';
import type { JobHandler, JobQueue } from '@omnibridge/queue';

/** What the watch reads of the termination, if one was started. */
export interface TerminationProgress {
  id: string;
  deadlineAt: Date;
  completedAt: Date | null;
  overdueAt: Date | null;
  accountsTotal: number;
  accountsDone: number;
}

/** ebay.terminate for one workspace: queues the ebay_termination deletion of each eBay account. */
export function ebayTerminateHandler(deps: {
  accounts: Pick<ChannelAccountRepository, 'list'>;
  queue: Pick<JobQueue, 'send'>;
}): JobHandler<{ termination_id: string }> {
  return () => Promise.reject(new Error(`not built: ${String(Object.keys(deps).length)}`));
}

/** Hourly: a termination with a day left and accounts not done raises one critical notice. */
export function watchEbayTermination(deps: {
  terminations: {
    progress(): Promise<TerminationProgress | undefined>;
    markOverdue(id: string, at: Date): Promise<boolean>;
  };
  notifier: Pick<Notifier, 'raisePlatform'>;
  now: Date;
}): Promise<{ overdue: boolean }> {
  return Promise.reject(new Error(`not built: ${String(Object.keys(deps).length)}`));
}
