import {
  AMAZON_DELETE_DAY,
  formatLondonDate,
  londonDate,
  type TenantContext,
} from '@omnibridge/core';
import type {
  AccountCredentials,
  AdsAccountRepository,
  AdsRuleEngine,
  AmazonAccountRepository,
  AuditLog,
  CatalogueRepository,
  ChannelAccountRepository,
  PlatformHousekeeping,
  WorkspaceRepository,
} from '@omnibridge/db';
import type { Logger } from '@omnibridge/logger';
import { isPlainAddress, renderPlatformDigest } from '@omnibridge/mail';
import {
  ebayAccountPurgeJob,
  requestDeletion,
  workspaceEndAccountsJob,
  type JobHandler,
  type JobQueue,
} from '@omnibridge/queue';
import type { MailSender } from './auth-mail.ts';
import { endConnection } from './ebay-termination.ts';

const DAY_MS = 86_400_000;

/** ADR-071 4a: notifications resolved longer ago than this are hard-deleted; open ones stay. */
export const NOTIFICATION_RETENTION_DAYS = 90;

/** OPS-6: the digest counts credentials expiring within this many days. */
export const DIGEST_EXPIRY_DAYS = 30;

/** notify.retention for one workspace: resolved notifications past retention, with their rows. */
export function notifyRetentionHandler(deps: {
  housekeeping: Pick<PlatformHousekeeping, 'purgeNotifications'>;
  logger: Logger;
  now?: () => Date;
}): JobHandler<Record<string, never>> {
  return async (job) => {
    const now = (deps.now ?? (() => new Date()))();
    const cutoff = new Date(now.getTime() - NOTIFICATION_RETENTION_DAYS * DAY_MS);
    const deleted = await deps.housekeeping.purgeNotifications(job.ctx, cutoff);
    deps.logger.info(
      { event: 'notify.retention', workspaceId: job.ctx.workspaceId, count: deleted },
      'resolved notifications past retention deleted',
    );
    return { deleted };
  };
}

/**
 * workspace.close (PLAT-2, DEL-1): the console archived the workspace. In the job's one tenant
 * transaction it queues the workspace_closure deletion (the vault deletes the PII in its own job),
 * removes every membership, then deletes the terms acceptances of people left with no workspace
 * (ADR-058b). Its connections end in a job of their own, just after. A retry repeats nothing: the
 * deletion is keyed, and nobody is left to remove.
 */
export function workspaceCloseHandler(deps: {
  queue: Pick<JobQueue, 'send'>;
  housekeeping: Pick<PlatformHousekeeping, 'closeMembers' | 'deleteUnattachedTerms'>;
  logger: Logger;
}): JobHandler<Record<string, never>> {
  return async (job) => {
    const workspaceId = job.ctx.workspaceId;
    await requestDeletion(deps.queue, job.ctx, {
      trigger: 'workspace_closure',
      scope: { type: 'workspace' },
      idempotencyKey: `closure:${workspaceId}`,
    });
    await deps.queue.send(workspaceEndAccountsJob, {
      ctx: job.ctx,
      idempotencyKey: `workspace.end_accounts:${workspaceId}`,
      payload: {},
    });
    const removed = await deps.housekeeping.closeMembers(job.ctx);
    const termsDeleted = await deps.housekeeping.deleteUnattachedTerms(job.ctx, removed);
    deps.logger.info(
      {
        event: 'workspace.closed',
        workspaceId,
        count: removed.length,
        termsDeleted,
      },
      'workspace closed: deletion queued, memberships removed',
    );
    return { members_removed: removed.length, terms_deleted: termsDeleted };
  };
}

/**
 * workspace.end_accounts (PLAT-2, DEL-1, AD-5): the workspace is archived, so nobody is left to stop
 * what OmniBridge does at a marketplace for it. Every advertising rule goes off, and each account
 * ends as Disconnect ends it, its sign-in deleted at once. Amazon's data then goes on day 10 of the
 * clock that starts here (AMZ-13, AD-5), and eBay's on the same day: this job comes back daily.
 */
export function workspaceEndAccountsHandler(deps: {
  workspaces: Pick<WorkspaceRepository, 'get'>;
  rules: Pick<AdsRuleEngine, 'stopAll'>;
  accounts: Pick<ChannelAccountRepository, 'list' | 'archive' | 'ebayToPurge'>;
  credentials: Pick<AccountCredentials, 'removeAll'>;
  listings: Pick<CatalogueRepository, 'endAll'>;
  stock: { onListingsEnded(ctx: TenantContext, listingIds: readonly string[]): Promise<unknown> };
  amazon: Pick<AmazonAccountRepository, 'startDeletion'>;
  ads: Pick<AdsAccountRepository, 'startDeletion'>;
  audit: Pick<AuditLog, 'record'>;
  queue: Pick<JobQueue, 'send'>;
  logger: Logger;
  now?: () => Date;
}): JobHandler<Record<string, never>> {
  return async ({ ctx }) => {
    const { workspaceId } = ctx;
    if ((await deps.workspaces.get(ctx))?.status !== 'archived') {
      throw new Error('Only the connections of an archived workspace are ended');
    }
    const at = (deps.now ?? (() => new Date()))();
    const stopped = await deps.rules.stopAll(ctx);
    for (const { ruleId, version } of stopped) {
      await deps.audit.record(ctx, {
        action: 'advertising.rule_switched',
        actor: { kind: 'system' },
        entityId: ruleId,
        before: { on: true, version },
        after: { on: false, version },
      });
    }
    let ended = 0;
    let signIns = 0;
    for (const account of await deps.accounts.list(ctx)) {
      if (!account.archived && (await endConnection(deps, ctx, account, at))) ended += 1;
      // An account that was disconnected before has none left, and its clock runs already.
      signIns += await deps.credentials.removeAll(ctx, account.id);
      if (account.provider === 'amazon') {
        await deps.amazon.startDeletion(ctx, account.id, 'disconnected', at);
      }
      if (account.provider === 'amazon_ads') {
        await deps.ads.startDeletion(ctx, account.id, 'disconnected', at);
      }
    }
    const due = await deps.accounts.ebayToPurge(
      ctx,
      new Date(at.getTime() - AMAZON_DELETE_DAY * DAY_MS),
    );
    for (const id of due) {
      await deps.queue.send(ebayAccountPurgeJob, {
        ctx,
        channelAccountId: id,
        // Keyed by the day, so one that failed for good is tried again tomorrow.
        idempotencyKey: `ebay.account_purge:closure:${id}:${londonDate(at)}`,
        payload: {},
      });
    }
    if (stopped.length + ended + signIns + due.length > 0) {
      deps.logger.info(
        {
          event: 'workspace.accounts_ended',
          workspaceId,
          count: ended,
          rules: stopped.length,
          signIns,
          purges: due.length,
        },
        'connections of a closed workspace ended',
      );
    }
    return { rules: stopped.length, accounts: ended, sign_ins: signIns, purges: due.length };
  };
}

/**
 * platform.health-digest (OPS-6): one email a day to each platform admin with counts only (jobs
 * failed, API usage against limits, credentials expiring in 30 days, deletion runs). Recorded per
 * admin and London day as it is sent, so a second run that day sends nothing.
 */
export async function sendPlatformDigest(deps: {
  housekeeping: Pick<PlatformHousekeeping, 'digestCounts' | 'digestRecipients' | 'digestSent'>;
  mailer: MailSender;
  appOrigin: string;
  logger: Logger;
  now?: () => Date;
}): Promise<number> {
  const now = (deps.now ?? (() => new Date()))();
  const day = londonDate(now);
  const recipients = await deps.housekeeping.digestRecipients(day);
  if (recipients.length === 0) return 0;
  const numbers = await deps.housekeeping.digestCounts(
    new Date(now.getTime() - DAY_MS),
    new Date(now.getTime() + DIGEST_EXPIRY_DAYS * DAY_MS),
  );
  let sent = 0;
  for (const admin of recipients) {
    if (isPlainAddress(admin.email)) {
      await deps.mailer.send(
        admin.email,
        renderPlatformDigest({
          recipientName: admin.name,
          date: formatLondonDate(now),
          numbers,
          consoleUrl: new URL('/platform', deps.appOrigin).href,
          appOrigin: deps.appOrigin,
        }),
      );
      sent += 1;
    } else {
      deps.logger.warn(
        { event: 'platform.digest_skipped', userId: admin.userId },
        'digest not sent: address refused',
      );
    }
    // Recorded either way, so an address that can never be sent to is not retried all day.
    await deps.housekeeping.digestSent(day, admin.userId, now);
  }
  deps.logger.info({ event: 'platform.digest', count: sent }, 'daily health digest sent');
  return sent;
}
