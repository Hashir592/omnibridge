import {
  createMainDb,
  type AuthStore,
  type PlatformHousekeeping,
  type PoolErrorHandler,
} from '@omnibridge/db';
// The only worker module allowed to hold ob_platform (dependency-cruiser, ADR-049).
import { platformDbConfig, WorkspaceDirectory } from '@omnibridge/db/platform';
import type { Logger } from '@omnibridge/logger';
import { PLATFORM_JOBS, schedulePlatformJob, type JobQueue } from '@omnibridge/queue';
import type { PgBoss } from 'pg-boss';
import { sweepAuditRetention } from './audit-retention.ts';
import { sweepPiiExpiry } from './deletion.ts';
import { sweepHousekeeping } from './housekeeping.ts';
import { sweepOrderOrphans, sweepOrdersSync } from './orders.ts';
import { sweepSecurityScan } from './security.ts';
import { sweepForecasts } from './forecast.ts';
import { sweepAccessReviews } from './users-jobs.ts';

/**
 * Schedules every platform job in PLATFORM_JOBS on its London cron and consumes it. A platform
 * job has no workspace: it fans out to workspace jobs, which carry the envelope (invariant 12).
 * A type without a handler stops the worker at boot.
 */
export async function registerPlatformHandlers(
  boss: PgBoss,
  handlers: Readonly<Record<string, () => Promise<void>>>,
  logger: Logger,
): Promise<void> {
  for (const def of PLATFORM_JOBS) {
    const handler = handlers[def.type];
    if (handler === undefined) throw new Error(`Platform job ${def.type} has no handler`);
    await schedulePlatformJob(boss, def);
    // One job per fetch (the pg-boss default batch size), so one handler call per job.
    await boss.work(def.type, async () => {
      try {
        await handler();
      } catch (err) {
        // pg-boss retries it; the log makes a sweep that keeps failing visible.
        logger.error(
          { event: 'platform_job.failed', jobName: def.type, err },
          'platform job failed',
        );
        throw err;
      }
    });
  }
}

/**
 * Opens the worker's one ob_platform connection (the workspace id list, invariant 2) and starts
 * the platform jobs that fan out over it. Returns the function that closes the connection.
 */
export async function startPlatformJobs({
  boss,
  queue,
  auth,
  logger,
  onDbError,
  sendPlatformEmails,
  sendSignupLinks,
  notices,
  sendDigest,
  scanPlatform,
  recoverOutbound,
  discoverListings,
  watchShipping,
  watchTokens,
  runFinance,
  tellReminders,
  runEbayHourly,
  watchEbayTermination,
  watchAmazon,
  watchAds,
  runAdsRules,
  askNextAdsReport,
  watchAmazonApp,
  readAmazonMail,
  makeSigningKey,
}: {
  boss: PgBoss;
  queue: Pick<JobQueue, 'send' | 'releaseFailed'>;
  /** The worker's own role (ob_worker), the only one allowed to purge sessions and resets. */
  auth: Pick<AuthStore, 'purgeExpired'>;
  logger: Logger;
  onDbError: PoolErrorHandler;
  /** Emails critical platform notices to platform admins (T-0502); returns how many were sent. */
  sendPlatformEmails: () => Promise<number>;
  /** T-0205 (TEN-8): mails the sign-up links that wait, every minute; returns how many were sent. */
  sendSignupLinks: () => Promise<number>;
  /** Resolved platform notices past retention (ADR-071 4a), as ob_worker. */
  notices: Pick<PlatformHousekeeping, 'purgePlatformNotices'>;
  /** OPS-6: the daily health digest; returns how many were sent. */
  sendDigest: () => Promise<number>;
  /** SEC-12: the platform-level security rule (T-0507); returns how many notices it raised. */
  scanPlatform: () => Promise<number>;
  /** T-0702: one outbound.recover job per workspace; returns how many were sent. */
  recoverOutbound: (directory: { listIds(): Promise<string[]> }) => Promise<number>;
  /** T-0801: one listings.discover_accounts job per workspace (CAT-5, daily). */
  discoverListings: (directory: { listIds(): Promise<string[]> }) => Promise<number>;
  /** T-1202: one shipping.watch job per workspace (TRK-2, PRD 7.3), every ten minutes. */
  watchShipping: (directory: { listIds(): Promise<string[]> }) => Promise<number>;
  /** T-1501: one connections.token_watch job per workspace (EBAY-5), daily. */
  watchTokens: (directory: { listIds(): Promise<string[]> }) => Promise<number>;
  /** T-1601: finance.retention per workspace, and finance.daily for each that is not closed, daily. */
  runFinance: (directory: Pick<WorkspaceDirectory, 'listIds' | 'listOpenIds'>) => Promise<number>;
  /** T-1401: one reminders.due job per workspace with something due (TOOL-1), every minute. */
  tellReminders: (directory: { listIds(): Promise<string[]> }) => Promise<number>;
  /** T-1501: one ebay.hourly job per workspace (EBAY-8), hourly. */
  runEbayHourly: (directory: { listIds(): Promise<string[]> }) => Promise<number>;
  /** T-1801: one amazon.watch job per workspace (AMZ-12, AMZ-13), hourly. */
  watchAmazon: (directory: { listIds(): Promise<string[]> }) => Promise<number>;
  /** T-1901: one ads.watch job per workspace (AD-5), hourly. */
  watchAds: (directory: { listIds(): Promise<string[]> }) => Promise<number>;
  /** T-1903: the advertising rules that are due (AD-3), every five minutes. */
  runAdsRules: (directory: { listIds(): Promise<string[]> }) => Promise<number>;
  /** T-1901: the platform's next Ads report, if one may be asked for (ADS-4), every minute. */
  askNextAdsReport: () => Promise<boolean>;
  /** T-1801: the Amazon app's own limits (AMZ-2, AMZ-10), daily. */
  watchAmazonApp: () => Promise<{ reminders: number; used: number }>;
  /** T-1803: the mailbox Amazon sends buyer messages to (CS-6), every 2 minutes. */
  readAmazonMail: () => Promise<void>;
  /** T-1701 (ADR-108 5): the eBay signing key somebody asked for, if any, every 2 minutes. */
  makeSigningKey: () => Promise<unknown>;
  /** T-1503: the eBay termination's 10 days (EBAY-11), hourly. */
  watchEbayTermination: (directory: {
    listIds(): Promise<string[]>;
  }) => Promise<{ overdue: boolean }>;
}): Promise<() => Promise<void>> {
  const platformDb = createMainDb(platformDbConfig('omnibridge-worker-fanout'), onDbError);
  const directory = new WorkspaceDirectory(platformDb.db);
  // PLAT-2: what reads or writes at a provider is not sent for an archived workspace. amazon.watch
  // and ads.watch are: they bring its accounts to their day 10, and read nothing for it.
  const open = { listIds: () => directory.listOpenIds() };
  await registerPlatformHandlers(
    boss,
    {
      'audit.retention-sweep': async () => {
        const workspaces = await sweepAuditRetention({ directory, queue });
        logger.info({ event: 'audit.retention_sweep', count: workspaces }, 'audit retention sent');
      },
      'users.access-review-sweep': async () => {
        const workspaces = await sweepAccessReviews({ directory, queue });
        logger.info({ event: 'users.access_review_sweep', count: workspaces }, 'reviews sent');
      },
      'forecast.daily-sweep': async () => {
        const workspaces = await sweepForecasts({ directory, queue });
        logger.info({ event: 'forecast.daily_sweep', count: workspaces }, 'forecasts sent');
      },
      'pii.expiry-sweep': async () => {
        const workspaces = await sweepPiiExpiry({ directory, queue });
        logger.info({ event: 'pii.expiry_sweep', count: workspaces }, 'PII expiry sent');
      },
      'housekeeping.daily-sweep': async () => {
        const workspaces = await sweepHousekeeping({ auth, notices, directory, queue, logger });
        logger.info({ event: 'housekeeping.sweep', count: workspaces }, 'job retention sent');
      },
      'security.scan-sweep': async () => {
        await sweepSecurityScan({ directory, queue });
        // Platform admins' sign-ins have no workspace: one run per sweep (ADR-076).
        await scanPlatform();
      },
      'platform.health-digest': async () => {
        await sendDigest();
      },
      // T-2203: a serial job that pg-boss itself failed must not hold back its account.
      'queue.release-failed': async () => {
        const ended = await queue.releaseFailed();
        if (ended > 0) logger.warn({ event: 'queue.released', count: ended }, 'failed jobs ended');
      },
      'outbound.recover-sweep': async () => {
        await recoverOutbound(open);
      },
      'shipping.watch-sweep': async () => {
        await watchShipping(directory);
      },
      'connections.token-watch-sweep': async () => {
        await watchTokens(open);
      },
      'finance.daily-sweep': async () => {
        const workspaces = await runFinance(directory);
        logger.info({ event: 'finance.daily_sweep', count: workspaces }, 'finance jobs sent');
      },
      'reminders.due-sweep': async () => {
        await tellReminders(directory);
      },
      'ebay.hourly-sweep': async () => {
        await runEbayHourly(open);
      },
      'amazon.watch-sweep': async () => {
        await watchAmazon(directory);
      },
      'ads.watch-sweep': async () => {
        await watchAds(directory);
      },
      'ads.rules-sweep': async () => {
        await runAdsRules(open);
      },
      'ads.queue': async () => {
        await askNextAdsReport();
      },
      'amazon.app-watch': async () => {
        await watchAmazonApp();
      },
      'amazon.mail-poll': readAmazonMail,
      'ebay.signing-key': async () => {
        await makeSigningKey();
      },
      'ebay.termination-watch': async () => {
        const { overdue } = await watchEbayTermination(directory);
        if (overdue)
          logger.error({ event: 'ebay.termination_overdue' }, 'eBay termination overdue');
      },
      'listings.discover-sweep': async () => {
        const workspaces = await discoverListings(open);
        logger.info({ event: 'listings.discover_sweep', count: workspaces }, 'discovery sent');
      },
      // M10: order polls every 5 minutes (CAP-6) and the nightly orphan sweep (FA-10).
      'orders.sync-sweep': async () => {
        await sweepOrdersSync({ directory: open, queue });
      },
      'orders.orphan-sweep': async () => {
        const workspaces = await sweepOrderOrphans({ directory, queue });
        logger.info({ event: 'orders.orphan_sweep', count: workspaces }, 'orphan sweeps sent');
      },
      'notify.platform-email-sweep': async () => {
        const sent = await sendPlatformEmails();
        if (sent > 0) logger.info({ event: 'notify.platform_emails', count: sent }, 'sent');
      },
      'auth.signup-mails': async () => {
        const sent = await sendSignupLinks();
        if (sent > 0) logger.info({ event: 'auth.signup_mails', count: sent }, 'sent');
      },
    },
    logger,
  );
  return () => platformDb.destroy();
}
