import { londonDate } from '@omnibridge/core';
import type { AuthStore, JobRecordRepository, PlatformHousekeeping } from '@omnibridge/db';
import type { Logger } from '@omnibridge/logger';
import {
  adsRulesRetentionJob,
  filesUnlistedJob,
  jobsRetentionJob,
  notifyRetentionJob,
  stockRetentionJob,
  workspaceEndAccountsJob,
  type JobHandler,
  type JobQueue,
} from '@omnibridge/queue';
import { NOTIFICATION_RETENTION_DAYS } from './platform-console.ts';

/** What each workspace gets once a day. */
const WORKSPACE_JOBS = [
  jobsRetentionJob,
  stockRetentionJob,
  notifyRetentionJob,
  filesUnlistedJob,
  adsRulesRetentionJob,
] as const;

/** Finished job records and expired leases are kept this long (F-M01-end-05). */
export const JOB_RECORD_RETENTION_DAYS = 30;

/** jobs.retention for one workspace: finished records and expired leases past retention. */
export function jobsRetentionHandler(deps: {
  records: Pick<JobRecordRepository, 'purge'>;
  logger: Logger;
  now?: () => Date;
}): JobHandler<Record<string, never>> {
  return async (job) => {
    const now = (deps.now ?? (() => new Date()))();
    const cutOff = new Date(now.getTime() - JOB_RECORD_RETENTION_DAYS * 86_400_000);
    const { records, leases } = await deps.records.purge(job.ctx, cutOff);
    deps.logger.info(
      { event: 'jobs.retention', workspaceId: job.ctx.workspaceId, count: records + leases },
      'job records and leases past retention deleted',
    );
    return { records, leases };
  };
}

/**
 * The daily housekeeping sweep (T-0207). Sessions, reset links and platform notices belong to no
 * workspace, so they are purged here in short calls; every workspace gets one of each of
 * WORKSPACE_JOBS, keyed by the London date (a second sweep that day sends none). An archived one
 * also gets the end of its connections (PLAT-2): that finds what a restore or an earlier version left,
 * and its eBay accounts on their day 10.
 */
export async function sweepHousekeeping({
  auth,
  notices,
  directory,
  queue,
  logger,
  now = new Date(),
}: {
  auth: Pick<AuthStore, 'purgeExpired'>;
  /** ADR-071 4a: resolved platform notices past retention. */
  notices: Pick<PlatformHousekeeping, 'purgePlatformNotices'>;
  directory: { listIds(): Promise<string[]>; listOpenIds(): Promise<string[]> };
  queue: Pick<JobQueue, 'send'>;
  logger: Logger;
  now?: Date;
}): Promise<number> {
  // Independent of the fan-out below: a failure here is reported after the jobs are sent.
  let authError: Error | undefined;
  try {
    const { sessions, resets } = await auth.purgeExpired();
    logger.info(
      { event: 'auth.retention', count: sessions + resets },
      `ended sessions (${String(sessions)}) and reset links (${String(resets)}) deleted`,
    );
    const cutoff = new Date(now.getTime() - NOTIFICATION_RETENTION_DAYS * 86_400_000);
    const deleted = await notices.purgePlatformNotices(cutoff);
    logger.info({ event: 'notify.platform_retention', count: deleted }, 'platform notices deleted');
  } catch (err) {
    authError = err instanceof Error ? err : new Error(String(err));
  }
  const day = londonDate(now);
  const ids = await directory.listIds();
  const open = new Set(await directory.listOpenIds());
  for (const workspaceId of ids) {
    for (const job of WORKSPACE_JOBS) {
      await queue.send(job, {
        ctx: { workspaceId, companyIds: [] },
        idempotencyKey: `${job.type}:${day}`,
        payload: {},
      });
    }
    if (!open.has(workspaceId)) {
      await queue.send(workspaceEndAccountsJob, {
        ctx: { workspaceId, companyIds: [] },
        idempotencyKey: `${workspaceEndAccountsJob.type}:${day}`,
        payload: {},
      });
    }
  }
  if (authError !== undefined) throw authError;
  return ids.length;
}
