/**
 * T-1801 (AMZ-12, AMZ-13, AT-11, ADR-104 6): the hourly watch of one workspace's Amazon accounts.
 * Amazon sends no revocation signal: an account marked Needs re-authorisation (invalid_grant, or 3
 * authorisation errors in an hour) starts its 10-day clock from the marking, and platform admins
 * are told. Disconnect starts the same clock in web. Admins are warned on days 1, 5 and 9; on day
 * 10 the one deletion service deletes the account's buyer records (DEL-1 trigger 5), and in the
 * same transaction the account is archived and everything of it but the statutory finance subset
 * goes from db-main (PRD 7.3, app.amazon_account_purge). Re-authorising before then stops the clock
 * (AmazonAccountRepository.authorise). An account in use gets the 330-day warning (AMZ-12) and,
 * when idle for 7 days, a keepalive call (AMZ-11). IDs and counts only (invariant 7a).
 */
import {
  AMAZON_DELETE_DAY,
  AMAZON_DELETE_WARNING_DAYS,
  AMAZON_KEEPALIVE_DAYS,
  amazonReauthoriseBy,
  londonDate,
  type Notifier,
  type TenantContext,
} from '@omnibridge/core';
import type {
  AmazonAccountRepository,
  AmazonWatchedAccount,
  AuditLog,
  CatalogueRepository,
  ChannelAccountRepository,
  StockEngine,
} from '@omnibridge/db';
import type { Logger } from '@omnibridge/logger';
import {
  amazonKeepaliveJob,
  amazonReportJob,
  amazonReviewRequestsJob,
  amazonWatchJob,
  requestDeletion,
  type JobHandler,
  type JobQueue,
} from '@omnibridge/queue';

const DAY_MS = 86_400_000;

export interface AmazonWatchDeps {
  amazon: Pick<
    AmazonAccountRepository,
    'watched' | 'startDeletion' | 'markWarned' | 'markDeleted' | 'purge'
  >;
  /** Day 10 archives the account the way Disconnect does. */
  accounts: Pick<ChannelAccountRepository, 'archive'>;
  listings: Pick<CatalogueRepository, 'endAll'>;
  stock: Pick<StockEngine, 'onListingsEnded'>;
  audit: Pick<AuditLog, 'record'>;
  notifier: Pick<Notifier, 'raise' | 'resolve' | 'raisePlatform' | 'resolvePlatform'>;
  queue: Pick<JobQueue, 'send'>;
  logger: Logger;
  now?: () => Date;
}

/** The latest warning day the clock has reached (1, 5 or 9), if any. */
const warningDay = (day: number) => AMAZON_DELETE_WARNING_DAYS.filter((d) => d <= day).at(-1);

/** amazon.watch: one workspace's Amazon accounts, each in the job's one short transaction. */
export function amazonWatchHandler(deps: AmazonWatchDeps): JobHandler<Record<string, never>> {
  const now = deps.now ?? (() => new Date());
  return async ({ ctx }) => {
    const at = now();
    let started = 0;
    let deleted = 0;
    for (const a of await deps.amazon.watched(ctx)) {
      let clock = a.deletion;
      // AMZ-12: a revoked account's clock runs from when it was marked, so day 10 is exact.
      if (clock === null && a.needsReauthAt !== null) {
        if (await deps.amazon.startDeletion(ctx, a.channelAccountId, 'revoked', a.needsReauthAt)) {
          started += 1;
          clock = { cause: 'revoked', startedAt: a.needsReauthAt, deletedAt: null };
          await deps.notifier.raisePlatform(ctx, {
            type: 'platform.amazon_reauth_needed',
            record: { kind: 'channel_account', id: a.channelAccountId },
          });
        }
      }
      if (clock === null) {
        await working(ctx, a, at);
        continue;
      }
      const day = Math.floor((at.getTime() - clock.startedAt.getTime()) / DAY_MS);
      if (day >= AMAZON_DELETE_DAY) {
        if (await deleteData(ctx, a, clock.startedAt, at)) deleted += 1;
        continue;
      }
      const warn = warningDay(day);
      if (warn === undefined || (a.deletionWarned ?? 0) >= warn) continue;
      if (!(await deps.amazon.markWarned(ctx, a.channelAccountId, clock.startedAt, warn))) continue;
      // One notification per account (NTF-5): resolved and raised again, so each warning is new.
      const record = { kind: 'channel_account', id: a.channelAccountId };
      await deps.notifier.resolve(ctx, 'channel.deletion_scheduled', record);
      await deps.notifier.raise(ctx, {
        type: 'channel.deletion_scheduled',
        record,
        companyId: a.companyId,
        channelAccountId: a.channelAccountId,
        params: { day: warn, days_left: AMAZON_DELETE_DAY - warn },
      });
    }
    if (started + deleted > 0) {
      deps.logger.info(
        { event: 'amazon.watch', workspaceId: ctx.workspaceId, started, deleted },
        'amazon deletion clocks moved',
      );
    }
    return { started, deleted };
  };

  /**
   * An account in use. AMZ-12: 330 days after authorising, its admins are asked to authorise
   * again (the notice stays open until they do; the return resolves it). AMZ-11: with no
   * successful call for 7 days, one keepalive call this week (keyed by the week). Its daily reports
   * and review requests are queued here too (HLT-1, CS-4, CS-5, ORD-7).
   */
  async function working(ctx: TenantContext, a: AmazonWatchedAccount, at: Date): Promise<void> {
    if (a.needsReauthAt !== null) return;
    if (at.getTime() >= amazonReauthoriseBy(a.authorisedAt).getTime()) {
      await deps.notifier.raise(ctx, {
        type: 'channel.auth_expiring',
        record: { kind: 'channel_account', id: a.channelAccountId },
        companyId: a.companyId,
        channelAccountId: a.channelAccountId,
      });
    }
    // T-1802: each daily report once per London day, and the review requests when they are on.
    if (a.checkedAt !== null) {
      for (const report of ['health', 'feedback', 'returns'] as const) {
        await deps.queue.send(amazonReportJob, {
          ctx,
          channelAccountId: a.channelAccountId,
          idempotencyKey: `amazon.report:${report}:${a.channelAccountId}:${londonDate(at)}`,
          payload: { report },
        });
      }
      if (a.reviewRequests) {
        await deps.queue.send(amazonReviewRequestsJob, {
          ctx,
          channelAccountId: a.channelAccountId,
          idempotencyKey: `amazon.review_requests:${a.channelAccountId}:${londonDate(at)}`,
          payload: {},
        });
      }
    }
    const idle = at.getTime() - (a.lastSuccessAt ?? a.authorisedAt).getTime();
    if (idle < AMAZON_KEEPALIVE_DAYS * DAY_MS) return;
    const week = Math.floor(at.getTime() / (AMAZON_KEEPALIVE_DAYS * DAY_MS));
    await deps.queue.send(amazonKeepaliveJob, {
      ctx,
      channelAccountId: a.channelAccountId,
      idempotencyKey: `amazon.keepalive:${a.channelAccountId}:${String(week)}`,
      payload: {},
    });
  }

  /**
   * Day 10: the deletion run is queued in this transaction (it is seen only when the account is
   * marked deleted), keyed by the clock, so a second watch queues nothing new. The account is
   * archived first, as Disconnect does it: the stock engine lets its listings' queued writes and
   * manual settings go. Then its data goes.
   */
  async function deleteData(
    ctx: TenantContext,
    a: AmazonWatchedAccount,
    startedAt: Date,
    at: Date,
  ): Promise<boolean> {
    if (!(await deps.amazon.markDeleted(ctx, a.channelAccountId, startedAt, at))) return false;
    await requestDeletion(deps.queue, ctx, {
      trigger: 'amazon_revocation',
      scope: { type: 'channel_account', channel_account_id: a.channelAccountId },
      idempotencyKey: `${a.channelAccountId}:${String(startedAt.getTime())}`,
    });
    const archived = await deps.accounts.archive(ctx, a.channelAccountId);
    const ended = await deps.listings.endAll(ctx, a.channelAccountId, at);
    if (ended.length > 0) await deps.stock.onListingsEnded(ctx, ended);
    if (archived) {
      await deps.audit.record(ctx, {
        action: 'connection.removed',
        actor: { kind: 'system' },
        entityId: a.channelAccountId,
        before: { provider: 'amazon', company_id: a.companyId, display_name: a.displayName },
      });
    }
    await deps.amazon.purge(ctx, a.channelAccountId, at);
    // Nothing is left to re-authorise (AMZ-12). The workspace's own notices went with the data.
    await deps.notifier.resolvePlatform(ctx, 'platform.amazon_reauth_needed', {
      kind: 'channel_account',
      id: a.channelAccountId,
    });
    return true;
  }
}

/** Hourly: one amazon.watch job per workspace, keyed by the hour. */
export async function sweepAmazonWatch({
  directory,
  queue,
  now = new Date(),
}: {
  directory: { listIds(): Promise<string[]> };
  queue: Pick<JobQueue, 'send'>;
  now?: Date;
}): Promise<number> {
  const hour = now.toISOString().slice(0, 13);
  const ids = await directory.listIds();
  for (const workspaceId of ids) {
    await queue.send(amazonWatchJob, {
      ctx: { workspaceId, companyIds: [] },
      idempotencyKey: `amazon.watch:${hour}`,
      payload: {},
    });
  }
  return ids.length;
}
