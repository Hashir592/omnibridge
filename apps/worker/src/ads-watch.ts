/**
 * T-1901 (AD-5, ADR-116 13): the hourly watch of one workspace's Amazon Ads accounts, by Amazon's
 * rules (amazon-watch.ts): a consent that is lost or ended starts 10 days, Disconnect starts them in
 * web, admins are warned on days 1, 5 and 9, and on day 10 everything of the account goes: none of it
 * is a record that must be kept. There is no buyer in it, but the deletion service still runs: its
 * journal is how a restore learns of it. Admins are asked to give the consent again 30 days before it
 * ends. An account in use gets its daily reads.
 */
import {
  adsConsentEndsAt,
  adsConsentWarnAt,
  AMAZON_DELETE_DAY,
  AMAZON_DELETE_WARNING_DAYS,
  formatLondonDateTime,
  londonDate,
  type Notifier,
  type TenantContext,
} from '@omnibridge/core';
import type {
  AdsAccountRepository,
  AdsPickedProfile,
  AdsWatchedAccount,
  AuditLog,
  ChannelAccountRepository,
} from '@omnibridge/db';
import type { Logger } from '@omnibridge/logger';
import {
  adsStructureJob,
  adsWatchJob,
  requestDeletion,
  type JobHandler,
  type JobQueue,
} from '@omnibridge/queue';

const DAY_MS = 86_400_000;
/** The reports of yesterday are asked for from this London time on, when Amazon has them. */
const READ_FROM = '04:00';

export interface AdsWatchDeps {
  ads: Pick<
    AdsAccountRepository,
    | 'watched'
    | 'picked'
    | 'linkReturnedSellers'
    | 'startDeletion'
    | 'markWarned'
    | 'markDeleted'
    | 'purge'
  >;
  accounts: Pick<ChannelAccountRepository, 'archive'>;
  audit: Pick<AuditLog, 'record'>;
  notifier: Pick<Notifier, 'raise' | 'resolve'>;
  queue: Pick<JobQueue, 'send'>;
  logger: Logger;
  now?: () => Date;
}

const warningDay = (day: number) => AMAZON_DELETE_WARNING_DAYS.filter((d) => d <= day).at(-1);

/** ads.watch: one workspace's Ads accounts, in the job's one short transaction. */
export function adsWatchHandler(deps: AdsWatchDeps): JobHandler<Record<string, never>> {
  const now = deps.now ?? (() => new Date());
  return async ({ ctx }) => {
    const at = now();
    let started = 0;
    let deleted = 0;
    const profiles = await deps.ads.picked(ctx);
    // AD-6: before the day's reports are asked for, so no advert counts twice when they come.
    await deps.ads.linkReturnedSellers(ctx);
    for (const a of await deps.ads.watched(ctx)) {
      let clock = a.deletion;
      const lostAt = lost(a, at);
      if (clock === null && lostAt !== null) {
        if (await deps.ads.startDeletion(ctx, a.channelAccountId, 'revoked', lostAt)) {
          started += 1;
          clock = { cause: 'revoked', startedAt: lostAt, deletedAt: null };
        }
      }
      if (clock === null) {
        await working(
          ctx,
          a,
          profiles.filter((p) => p.channelAccountId === a.channelAccountId),
          at,
        );
        continue;
      }
      const day = Math.floor((at.getTime() - clock.startedAt.getTime()) / DAY_MS);
      if (day >= AMAZON_DELETE_DAY) {
        if (await deleteData(ctx, a, clock.startedAt, at)) deleted += 1;
        continue;
      }
      const warn = warningDay(day);
      if (warn === undefined || (a.deletionWarned ?? 0) >= warn) continue;
      if (!(await deps.ads.markWarned(ctx, a.channelAccountId, clock.startedAt, warn))) continue;
      // Resolved and raised again, so each warning is new (NTF-5).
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
        { event: 'ads.watch', workspaceId: ctx.workspaceId, started, deleted },
        'Amazon Ads deletion clocks moved',
      );
    }
    return { started, deleted };
  };

  async function working(
    ctx: TenantContext,
    a: AdsWatchedAccount,
    profiles: readonly AdsPickedProfile[],
    at: Date,
  ): Promise<void> {
    if (at.getTime() >= adsConsentWarnAt(a.authorisedAt).getTime()) {
      await deps.notifier.raise(ctx, {
        type: 'channel.auth_expiring',
        record: { kind: 'channel_account', id: a.channelAccountId },
        companyId: a.companyId,
        channelAccountId: a.channelAccountId,
      });
    }
    if (formatLondonDateTime(at).slice(11) < READ_FROM) return;
    const today = londonDate(at);
    for (const p of profiles) {
      const listed = p.structureReadAt !== null && londonDate(p.structureReadAt) === today;
      if (p.refreshDay === today && listed) continue;
      // Keyed by the hour: a day whose list could not be read gets another try.
      await deps.queue.send(adsStructureJob, {
        ctx,
        channelAccountId: a.channelAccountId,
        idempotencyKey: `ads.structure:${p.id}:${at.toISOString().slice(0, 13)}`,
        payload: { profile_id: p.id },
      });
    }
  }

  async function deleteData(
    ctx: TenantContext,
    a: AdsWatchedAccount,
    startedAt: Date,
    at: Date,
  ): Promise<boolean> {
    if (!(await deps.ads.markDeleted(ctx, a.channelAccountId, startedAt, at))) return false;
    await requestDeletion(deps.queue, ctx, {
      trigger: 'amazon_revocation',
      scope: { type: 'channel_account', channel_account_id: a.channelAccountId },
      idempotencyKey: `${a.channelAccountId}:${String(startedAt.getTime())}`,
    });
    if (await deps.accounts.archive(ctx, a.channelAccountId)) {
      await deps.audit.record(ctx, {
        action: 'connection.removed',
        actor: { kind: 'system' },
        entityId: a.channelAccountId,
        before: { provider: 'amazon_ads', company_id: a.companyId, display_name: a.displayName },
      });
    }
    await deps.ads.purge(ctx, a.channelAccountId, at);
    return true;
  }
}

/** When the consent was lost: marked by a call, or ended by its own date. */
function lost(a: AdsWatchedAccount, at: Date): Date | null {
  const ends = adsConsentEndsAt(a.authorisedAt);
  const ended = at.getTime() >= ends.getTime() ? ends : null;
  if (a.needsReauthAt === null || ended === null) return a.needsReauthAt ?? ended;
  return a.needsReauthAt < ended ? a.needsReauthAt : ended;
}

/** Hourly: one ads.watch job per workspace, keyed by the hour. */
export async function sweepAdsWatch({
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
    await queue.send(adsWatchJob, {
      ctx: { workspaceId, companyIds: [] },
      idempotencyKey: `ads.watch:${hour}`,
      payload: {},
    });
  }
  return ids.length;
}
