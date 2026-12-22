/**
 * T-1802 (HLT-1, HLT-4 to HLT-6, CS-4, ORD-7): an Amazon account's daily reports, one job per report. The
 * job asks for the report, comes back each minute until Amazon has built it, then reads it, stores
 * it and raises its alerts in one short transaction. A report that cannot be read keeps the older
 * figures, and the card says so (HLT-4). No buyer data: the parsers drop the rater's email.
 */
import {
  amazonBandChanges,
  AMAZON_HEALTH_METRICS,
  londonDate,
  type AmazonMetricValues,
  type Notifier,
  type TenantContext,
} from '@omnibridge/core';
import type { AmazonHealthFigures, AmazonHealthRepository } from '@omnibridge/db';
import type { Logger } from '@omnibridge/logger';
import {
  AMAZON_APIS,
  AMAZON_REPORTS,
  HEALTH_PARSER_VERSION,
  parseFeedbackReport,
  parseHealthReport,
  parseReturnsReport,
  type AmazonAdapter,
} from '@omnibridge/provider-amazon';
import { ProviderParserError, ProviderRejected, type SyncPorts } from '@omnibridge/provider-kit';
import { GovernorWait, type AmazonReportPayload, type PhasedHandler } from '@omnibridge/queue';
import { callFailed, openAmazonSession } from './amazon.ts';

const DAY_MS = 86_400_000;
/** How long to wait before asking again whether a report is ready. */
const WAIT_MS = 60_000;
/** A report Amazon has not built in this long is given up, and a new one is asked for. */
const STALE_MS = 6 * 3_600_000;
/** Feedback, or a claim on the first report, older than this is history when first read, not news. */
const NEWS_DAYS = 14;

export type AmazonReportResult =
  { skipped: 'disconnected' } | { report: 'read' | 'none'; stored?: number };

export interface AmazonReportDeps {
  ports: Omit<SyncPorts, 'cursors'>;
  adapter: () => Promise<
    Pick<AmazonAdapter, 'authenticate' | 'requestReport' | 'reportState' | 'readReport'>
  >;
  health: Pick<
    AmazonHealthRepository,
    | 'position'
    | 'asked'
    | 'finished'
    | 'storeHealth'
    | 'storeFeedback'
    | 'storeReturns'
    | 'thresholds'
  >;
  notifier: Pick<Notifier, 'raise' | 'resolve'>;
  logger: Logger;
}

type Account = { channelAccountId: string; companyId: string };

const valuesOf = (f: AmazonHealthFigures) =>
  Object.fromEntries(
    AMAZON_HEALTH_METRICS.map((m) => [m, f.metrics[m].value]),
  ) as AmazonMetricValues;

export function amazonReportHandler(
  deps: AmazonReportDeps,
): PhasedHandler<AmazonReportPayload, AmazonReportResult> {
  const now = deps.ports.now ?? (() => new Date());

  /** HLT-4: one open notice per account for its status, and one per metric. */
  async function healthAlerts(
    ctx: TenantContext,
    account: Account,
    before: AmazonHealthFigures | undefined,
    after: AmazonHealthFigures,
  ) {
    const notice = async (
      type: string,
      kind: string,
      raise: Record<string, boolean> | undefined,
    ) => {
      // Resolved and raised again, so each change is a new notice (NTF-5).
      const record = { kind, id: account.channelAccountId };
      await deps.notifier.resolve(ctx, type, record);
      if (raise !== undefined)
        await deps.notifier.raise(ctx, { type, record, ...account, params: raise });
    };
    if (after.status !== (before?.status ?? 'normal')) {
      await notice(
        'health.status_changed',
        'channel_account',
        after.status === 'normal' ? undefined : { deactivated: after.status === 'deactivated' },
      );
    }
    const thresholds = await deps.health.thresholds(ctx);
    const changes = amazonBandChanges(
      before === undefined ? undefined : valuesOf(before),
      valuesOf(after),
      thresholds,
    );
    for (const { metric, to } of changes) {
      await notice(
        'health.band_changed',
        `amazon_${metric}`,
        to === 'good' ? undefined : { critical: to === 'critical' },
      );
    }
  }

  /** Reads the report's text; what it answers stores it, in the caller's transaction. */
  const read = {
    health: (text: string) => {
      const figures = parseHealthReport(text);
      return async (ctx: TenantContext, account: Account, at: Date) => {
        const before = await deps.health.storeHealth(ctx, account, figures, {
          day: londonDate(at),
          now: at,
          parserVersion: HEALTH_PARSER_VERSION,
        });
        await healthAlerts(ctx, account, before, figures);
        return 1;
      };
    },
    feedback: (text: string) => {
      const rows = parseFeedbackReport(text);
      return async (ctx: TenantContext, account: Account, at: Date) => {
        const { rated, removed } = await deps.health.storeFeedback(ctx, account, rows, {
          day: londonDate(at),
          now: at,
        });
        const type = 'cs.negative_feedback';
        const news = londonDate(new Date(at.getTime() - NEWS_DAYS * DAY_MS));
        for (const { id, stars, leftOn } of rated) {
          const record = { kind: 'amazon_feedback', id };
          // CS-4: 3 stars or fewer.
          if (stars > 3) await deps.notifier.resolve(ctx, type, record);
          else if (leftOn >= news)
            await deps.notifier.raise(ctx, { type, record, ...account, params: { stars } });
        }
        for (const id of removed)
          await deps.notifier.resolve(ctx, type, { kind: 'amazon_feedback', id });
        return rows.length;
      };
    },
    returns: (text: string) => {
      const rows = parseReturnsReport(text);
      return async (ctx: TenantContext, account: Account, at: Date) => {
        const { claimed, cleared } = await deps.health.storeReturns(ctx, account, rows, {
          day: londonDate(at),
          now: at,
        });
        const type = 'orders.atoz_return';
        const news = londonDate(new Date(at.getTime() - NEWS_DAYS * DAY_MS));
        for (const { id, requestedOn, first } of claimed) {
          if (first && requestedOn < news) continue;
          await deps.notifier.raise(ctx, {
            type,
            record: { kind: 'amazon_return', id },
            ...account,
          });
        }
        for (const id of cleared)
          await deps.notifier.resolve(ctx, type, { kind: 'amazon_return', id });
        return rows.length;
      };
    },
  };

  return {
    prepare: async (job) => {
      const kind = job.payload.report;
      const opened = await openAmazonSession(deps, job);
      if (opened === undefined) return { skipped: 'disconnected' };
      const { adapter, session, account } = opened;
      const { channelAccountId: id } = account;
      const workspaceId = job.envelope.workspace_id;
      const inWorkspace = <T>(fn: (ctx: TenantContext) => Promise<T>) =>
        deps.ports.tenancy.runWorkspace({ workspaceId }, fn);
      const wait = () => new GovernorWait(new Date(now().getTime() + WAIT_MS));

      try {
        const { reportId, askedAt } = await inWorkspace((ctx) =>
          deps.health.position(ctx, id, kind),
        );
        if (
          reportId === null ||
          askedAt === null ||
          now().getTime() - askedAt.getTime() > STALE_MS
        ) {
          // Feedback for the 12 months the card counts (HLT-6); returns for the 60 days Amazon
          // allows in one report (ORD-7); health has its own periods.
          const days = { health: undefined, feedback: 365, returns: 59 }[kind];
          const from = days === undefined ? undefined : new Date(now().getTime() - days * DAY_MS);
          const asked = await session.call(AMAZON_APIS.createReport, (access) =>
            adapter.requestReport(access, AMAZON_REPORTS[kind], from),
          );
          await inWorkspace(async (ctx) => {
            await deps.health.asked(ctx, account, kind, asked, now());
            await session.succeeded(ctx);
          });
          throw wait();
        }

        const report = await session.call(AMAZON_APIS.getReport, (access) =>
          adapter.reportState(access, reportId),
        );
        if (report.state === 'waiting') {
          await inWorkspace((ctx) => session.succeeded(ctx));
          throw wait();
        }
        if (report.state === 'none') {
          await inWorkspace(async (ctx) => {
            await deps.health.finished(ctx, id, kind, 'none', now());
            await session.succeeded(ctx);
          });
          return { report: 'none' };
        }
        // The job's next try asks for a new report.
        if (report.state === 'failed') throw new ProviderRejected('amazon', 'report_failed');

        const text = await session.call(AMAZON_APIS.getReportDocument, (access) =>
          adapter.readReport(access, report.documentId),
        );
        const store = read[kind](text);
        const stored = await inWorkspace(async (ctx) => {
          const at = now();
          const n = await store(ctx, account, at);
          await deps.health.finished(ctx, id, kind, 'read', at);
          await session.succeeded(ctx);
          return n;
        });
        return { report: 'read', stored };
      } catch (err) {
        if (err instanceof GovernorWait) throw err;
        if (
          err instanceof ProviderParserError ||
          (err instanceof ProviderRejected && err.code === 'report_failed')
        ) {
          await inWorkspace((ctx) => deps.health.finished(ctx, id, kind, 'failed', now()));
        }
        return callFailed(deps, session, err, { workspaceId, channelAccountId: id });
      }
    },
    commit: (_job, result) => Promise.resolve(result),
  };
}
