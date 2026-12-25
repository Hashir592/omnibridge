/**
 * T-1901 (ADS-2 to ADS-4, ADR-116): reading Amazon Ads. ads.profiles lists the profiles of a consent;
 * ads.structure queues a profile's daily reports and reads its campaigns; ads.report is the one
 * report of the whole platform that runs. Short transactions only, none across a provider call
 * (invariant 3). Advertising figures only: there is no buyer in any of them.
 */
import { londonDate, type Notifier, type TenantContext } from '@omnibridge/core';
import type {
  AdsAccountRepository,
  AdsDayRow,
  AdsReport,
  AdsReportSlot,
  AdsStructure,
  AdsWarehouse,
} from '@omnibridge/db';
import type { Logger } from '@omnibridge/logger';
import {
  AD_PRODUCTS,
  ADS_REPORT_REFUSALS,
  ADS_TOO_LARGE,
  type AmazonAdsAdapter,
} from '@omnibridge/provider-ads';
import {
  isProviderError,
  providerErrorCode,
  ProviderRejected,
  ProviderUnavailable,
  RateLimited,
  type AccessToken,
  type Page,
  type SyncPorts,
} from '@omnibridge/provider-kit';
import { carrierBackoff } from '@omnibridge/provider-kit/carrier';
import {
  adsReportJob,
  GovernorWait,
  type AdsReportPayload,
  type AdsStructurePayload,
  type JobQueue,
  type PhasedHandler,
} from '@omnibridge/queue';
import { callFailed, openAccountSession } from './amazon.ts';

const MINUTE = 60_000;
/** How long to wait before asking again whether a report is ready. */
const WAIT_MS = MINUTE;
/** A report Amazon has not built in this long is asked for again. */
const STALE_MS = 3 * 60 * MINUTE;
/** ADS-4: after a 429 without a time in it, nobody asks for a report for this long. */
const PAUSE_MS = 5 * MINUTE;
/** Amazon refuses this account's reports: a day later somebody may have put the right back. */
const REFUSED_MS = 24 * 60 * MINUTE;
/** More lines than this at once are too much for one job, as a report too large is for Amazon. */
const MAX_ROWS = 300_000;

/** The names calls are counted under (RL-5). */
const API = {
  token: 'ads.token',
  profiles: 'ads.profiles',
  accounts: 'ads.advertiser_accounts',
  campaigns: 'ads.campaigns',
  adGroups: 'ads.ad_groups',
  targets: 'ads.targets',
  ask: 'ads.report_create',
  state: 'ads.report_state',
  part: 'ads.report_part',
} as const;

interface AdsDeps<K extends keyof AmazonAdsAdapter> {
  ports: Omit<SyncPorts, 'cursors'>;
  adapter: () => Promise<Pick<AmazonAdsAdapter, 'authenticate' | K>>;
  logger: Logger;
}

type Opened<A> = NonNullable<
  Awaited<ReturnType<typeof openAccountSession<A & Pick<AmazonAdsAdapter, 'authenticate'>>>>
>;

/** Every page of a list. A short 429 or failure is waited out here, so a long list goes on. */
async function readAll<T>(
  session: Opened<object>['session'],
  api: string,
  page: (access: AccessToken, at: string | undefined) => Promise<Page<T>>,
): Promise<T[]> {
  const items: T[] = [];
  let at: string | undefined;
  do {
    const next = at;
    const got = await carrierBackoff(() => session.call(api, (access) => page(access, next)), {
      attempts: 5,
    });
    items.push(...got.items);
    at = got.next ?? undefined;
  } while (at !== undefined);
  return items;
}

export type AdsReadResult = { skipped: 'disconnected' } | { read: number; leftOut?: number };

/** ads.profiles (ADS-2): the UK profiles of a consent, and which of them it may edit. */
export function adsProfilesHandler(
  deps: AdsDeps<'profilesFor' | 'advertiserAccounts'> & {
    ads: Pick<AdsAccountRepository, 'storeProfiles' | 'profilesFailed'>;
  },
): PhasedHandler<Record<string, never>, AdsReadResult> {
  const now = deps.ports.now ?? (() => new Date());
  return {
    prepare: async (job) => {
      const opened = await openAccountSession(deps, job, 'amazon_ads', API.token);
      if (opened === undefined) return { skipped: 'disconnected' };
      const { adapter, session, account } = opened;
      const workspaceId = job.envelope.workspace_id;
      try {
        const edit = await session.call(API.profiles, (t) => adapter.profilesFor(t, 'edit'));
        const view = await session.call(API.profiles, (t) => adapter.profilesFor(t, 'view'));
        const accounts = await readAll(session, API.accounts, (t, at) =>
          adapter.advertiserAccounts(t, at),
        );
        const accountOf = new Map(
          accounts.flatMap((a) => a.profileIds.map((id) => [id, a.advertiserAccountId])),
        );
        const mayEdit = new Set(edit.map((p) => p.profileId));
        const listed = [...new Map([...view, ...edit].map((p) => [p.profileId, p])).values()];
        await deps.ports.tenancy.runWorkspace({ workspaceId }, async (ctx) => {
          await deps.ads.storeProfiles(
            ctx,
            account,
            listed.map((p) => ({
              ...p,
              advertiserAccountId: accountOf.get(p.profileId) ?? null,
              canEdit: mayEdit.has(p.profileId),
            })),
            now(),
          );
          await session.succeeded(ctx);
        });
        return { read: listed.length };
      } catch (err) {
        return callFailed(deps, session, err, {
          workspaceId,
          channelAccountId: account.channelAccountId,
        });
      }
    },
    commit: (_job, result) => Promise.resolve(result),
    failed: async ({ ctx, envelope }) => {
      const id = envelope.channel_account_id;
      if (id !== undefined) await deps.ads.profilesFailed(ctx, id);
    },
  };
}

/**
 * ads.structure (ADS-3): the profile's daily reports are queued first, so a list that cannot be read
 * holds no figures back; then everything there is at Amazon is read.
 */
export function adsStructureHandler(
  deps: AdsDeps<'campaigns' | 'adGroups' | 'targets'> & {
    ads: Pick<AdsAccountRepository, 'picked'>;
    warehouse: Pick<AdsWarehouse, 'queueRefresh' | 'storeStructure'>;
  },
): PhasedHandler<AdsStructurePayload, AdsReadResult> {
  const now = deps.ports.now ?? (() => new Date());
  return {
    prepare: async (job) => {
      const opened = await openAccountSession(deps, job, 'amazon_ads', API.token);
      if (opened === undefined) return { skipped: 'disconnected' };
      const { adapter, session, account } = opened;
      const workspaceId = job.envelope.workspace_id;
      const inWorkspace = <T>(fn: (ctx: TenantContext) => Promise<T>) =>
        deps.ports.tenancy.runWorkspace({ workspaceId }, fn);
      const at = now();
      const profile = await inWorkspace(async (ctx) => {
        const found = (await deps.ads.picked(ctx, account.channelAccountId)).find(
          (p) => p.id === job.payload.profile_id,
        );
        if (found !== undefined) {
          await deps.warehouse.queueRefresh(ctx, found.id, londonDate(at), at);
        }
        return found;
      });
      if (profile === undefined) return { skipped: 'disconnected' };
      const id = profile.amazonProfileId;
      try {
        const campaigns: AdsStructure['campaigns'][number][] = [];
        const adGroups: AdsStructure['adGroups'][number][] = [];
        const targets: AdsStructure['targets'][number][] = [];
        for (const product of AD_PRODUCTS) {
          campaigns.push(
            ...(await readAll(session, API.campaigns, (t, p) =>
              adapter.campaigns(t, id, product, p),
            )),
          );
          adGroups.push(
            ...(await readAll(session, API.adGroups, (t, p) =>
              adapter.adGroups(t, id, product, p),
            )),
          );
          targets.push(
            ...(await readAll(session, API.targets, (t, p) => adapter.targets(t, id, product, p))),
          );
        }
        const { leftOut } = await inWorkspace(async (ctx) => {
          const stored = await deps.warehouse.storeStructure(
            ctx,
            profile.id,
            { campaigns, adGroups, targets },
            at,
          );
          await session.succeeded(ctx);
          return stored;
        });
        return { read: campaigns.length, leftOut };
      } catch (err) {
        return callFailed(deps, session, err, {
          workspaceId,
          channelAccountId: account.channelAccountId,
        });
      }
    },
    commit: (_job, result) => Promise.resolve(result),
  };
}

export type AdsReportResult =
  | { skipped: 'lost' | 'disconnected' }
  | { report: 'stored'; stored: number; unnamed: number; otherCurrency: number }
  | { report: 'split' | 'failed' | 'history_ended' }
  | { report: 'again'; code: string };

/** The day's reports are used up, or the place went to another report: nothing (more) is sent. */
class NotOurs extends Error {
  readonly code: 'ads_day_full' | 'ads_place_lost';

  constructor(code: NotOurs['code']) {
    super(code);
    this.code = code;
  }
}

/** ads.report (ADS-4): asks, comes back each minute, reads, stores, and gives the place back. */
export function adsReportHandler(
  deps: AdsDeps<'requestReport' | 'reportState' | 'readReportPart'> & {
    slot: Pick<AdsReportSlot, 'count' | 'hold' | 'release'>;
    warehouse: Pick<AdsWarehouse, 'report' | 'asked' | 'again' | 'split' | 'endHistory' | 'store'>;
    notifier: Pick<Notifier, 'raisePlatform'>;
  },
): PhasedHandler<AdsReportPayload, AdsReportResult> {
  const now = deps.ports.now ?? (() => new Date());
  const { slot, warehouse } = deps;

  return {
    prepare: async (job) => {
      const reportId = job.payload.report_id;
      const workspaceId = job.envelope.workspace_id;
      const inWorkspace = <T>(fn: (ctx: TenantContext) => Promise<T>) =>
        deps.ports.tenancy.runWorkspace({ workspaceId }, fn);
      const report = await inWorkspace((ctx) => warehouse.report(ctx, reportId));
      if (report === undefined) {
        await slot.release(reportId);
        return { skipped: 'lost' };
      }
      /** Asked for again later; the place goes to the next report. */
      const later = async (code: string, waitMs?: number, pausedUntil?: Date) => {
        await inWorkspace((ctx) => warehouse.again(ctx, reportId, code, now(), waitMs));
        await slot.release(reportId, pausedUntil);
        deps.logger.info(
          { event: 'ads.report_again', workspaceId, dataset: report.dataset, code },
          'an Ads report is asked for again later',
        );
        return { report: 'again' as const, code };
      };
      const opened = await openAccountSession(deps, job, 'amazon_ads', API.token);
      if (opened === undefined) {
        await later('disconnected', REFUSED_MS);
        return { skipped: 'disconnected' };
      }
      const { adapter, session } = opened;
      try {
        return await run(report, adapter, session);
      } catch (err) {
        if (err instanceof GovernorWait) throw err;
        if (err instanceof NotOurs) return later(err.code, 0);
        // Not Amazon's answer: the queue tries this job again, and the place stays ours meanwhile.
        if (!isProviderError(err)) throw err;
        const code = err instanceof ProviderRejected ? err.code : undefined;
        if (code === ADS_TOO_LARGE) return halve(report);
        if (code === ADS_REPORT_REFUSALS.tooFarBack && report.kind === 'history') {
          await inWorkspace((ctx) => warehouse.endHistory(ctx, report));
          await slot.release(reportId);
          return { report: 'history_ended' };
        }
        await inWorkspace((ctx) => session.failed(ctx, err));
        await session.reportParser(err);
        const word = (code ?? providerErrorCode(err)).toLowerCase().replace(/[^a-z0-9_]+/g, '_');
        const waitMs = code === ADS_REPORT_REFUSALS.noAccess ? REFUSED_MS : undefined;
        const paused =
          err instanceof RateLimited
            ? new Date(now().getTime() + Math.max(err.retryAfterMs ?? PAUSE_MS, MINUTE))
            : undefined;
        return later(word.slice(0, 60), waitMs, paused);
      }

      async function run(
        r: AdsReport,
        ads: typeof adapter,
        calls: typeof session,
      ): Promise<AdsReportResult> {
        const wait = async (ms = WAIT_MS) => {
          if (!(await slot.hold(r.id, now()))) throw new NotOurs('ads_place_lost');
          await inWorkspace((ctx) => calls.succeeded(ctx));
          return new GovernorWait(new Date(now().getTime() + ms));
        };
        if (r.amazonReportId === null) {
          const { advertiserAccountId } = r;
          if (advertiserAccountId === null) return later('ads_no_account', REFUSED_MS);
          const amazonId = await calls.call(API.ask, async (access) => {
            // ADS-4: counted before each send, the second try of an expired token too.
            if (!(await slot.count(r, now()))) throw new NotOurs('ads_day_full');
            return ads.requestReport(access, {
              advertiserAccountId,
              dataset: r.dataset,
              from: r.from,
              to: r.to,
            });
          });
          await inWorkspace((ctx) => warehouse.asked(ctx, r.id, amazonId, now()));
          throw await wait();
        }

        const amazonId = r.amazonReportId;
        const fresh = r.askedAt !== null && now().getTime() - r.askedAt.getTime() < STALE_MS;
        const rows: AdsDayRow[] = [];
        let otherCurrency = 0;
        try {
          const state = await calls.call(API.state, (t) => ads.reportState(t, amazonId));
          if (state.state === 'waiting') {
            if (!fresh) return await later('ads_stale');
            throw await wait();
          }
          if (state.state === 'failed') {
            return await (state.why === 'too_large' ? halve(r) : later('ads_report_failed'));
          }
          for (const part of state.parts) {
            const read = await calls.call(API.part, () => ads.readReportPart(part.url, r.dataset));
            if (rows.length + read.rows.length > MAX_ROWS) return await halve(r);
            for (const row of read.rows) rows.push(row);
            otherCurrency += read.otherCurrency;
            if (!(await slot.hold(r.id, now()))) throw new NotOurs('ads_place_lost');
          }
        } catch (err) {
          // The report is there or on its way: a failed look at it costs none of the day's reports.
          const passing = err instanceof RateLimited || err instanceof ProviderUnavailable;
          if (!passing || !fresh) throw err;
          throw await wait(
            err instanceof RateLimited ? Math.max(err.retryAfterMs ?? 0, WAIT_MS) : WAIT_MS,
          );
        }
        const stored = await inWorkspace(async (ctx) => {
          const at = now();
          const done = await warehouse.store(ctx, r, rows, londonDate(at), at);
          await calls.succeeded(ctx);
          return done;
        });
        await slot.release(r.id);
        if (stored === undefined) return { skipped: 'lost' };
        return { report: 'stored', ...stored, otherCurrency };
      }

      /** ADS-4: two reports of half the days. One day that is too large needs a person. */
      async function halve(r: AdsReport): Promise<AdsReportResult> {
        const halved = await inWorkspace((ctx) => warehouse.split(ctx, r, now()));
        await slot.release(r.id);
        if (halved) return { report: 'split' };
        await deps.notifier.raisePlatform(null, {
          type: 'platform.report_failure',
          record: { kind: 'amazon_ads_report', id: r.id },
        });
        return { report: 'failed' };
      }
    },
    commit: (_job, result) => Promise.resolve(result),
  };
}

/** ADS_REPORTS_PER_DAY: a bad value stops the worker, rather than asking for too many. */
export function adsReportsPerDay(value: string | undefined): number {
  const n = Number(value ?? '90');
  if (!Number.isInteger(n) || n < 1) throw new Error('ADS_REPORTS_PER_DAY must be 1 or more');
  return n;
}

/** ads.queue, every minute: gives the free place to the next report, whoever's it is (ADS-4). */
export async function sendNextAdsReport({
  slot,
  queue,
  now = new Date(),
}: {
  slot: Pick<AdsReportSlot, 'claim'>;
  queue: Pick<JobQueue, 'send'>;
  now?: Date;
}): Promise<boolean> {
  const next = await slot.claim(now);
  if (next === undefined) return false;
  await queue.send(adsReportJob, {
    ctx: { workspaceId: next.workspaceId, companyIds: [next.companyId] },
    channelAccountId: next.channelAccountId,
    idempotencyKey: `ads.report:${next.reportId}:${String(now.getTime())}`,
    payload: { report_id: next.reportId },
  });
  return true;
}
