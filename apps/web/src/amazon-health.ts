import type { amazonHealthRoutes } from '@omnibridge/contract';
import { pageOffset, pageResult, TOTAL_COUNT_CAP } from '@omnibridge/contract';
import {
  AMAZON_HEALTH_DEFAULTS,
  AMAZON_HEALTH_METRICS,
  amazonBand,
  ApiError,
  lateShipmentRecovery,
  londonDate,
  type AmazonHealthThresholds,
  type TenantContext,
} from '@omnibridge/core';
import type {
  AmazonFeedbackCounts,
  AmazonFeedbackRow,
  AmazonHealthCardRow,
  AmazonHealthRepository,
  AmazonReviewRepository,
  AuditLog,
  OrderReads,
  ReviewRequestAccount,
} from '@omnibridge/db';
import type { Handlers } from './contract.ts';

/** What the Amazon health, feedback and review request routes need (T-1802). Absent: they answer 404. */
export interface AmazonHealthOptions {
  health: Pick<
    AmazonHealthRepository,
    'cards' | 'thresholds' | 'putThresholds' | 'listFeedback' | 'clearFeedbackText' | 'lateDays'
  >;
  reviews: Pick<AmazonReviewRepository, 'accounts' | 'recent' | 'put'>;
  reads: Pick<OrderReads, 'filterVisible'>;
  audit: Pick<AuditLog, 'record'>;
  /** DEL-4: the off-site journal learns of it, so a restore clears it again. In the request's transaction. */
  feedbackCleared: (
    ctx: TenantContext,
    cleared: { provider: 'amazon' | 'ebay'; feedbackId: string },
  ) => Promise<void>;
  now?: () => Date;
}

const notFound = () => Promise.reject(new ApiError({ status: 404, code: 'not_found' }));

const feedbackBody = (f: AmazonFeedbackRow) => ({
  id: f.id,
  channel_account_id: f.channelAccountId,
  company_id: f.companyId,
  stars: f.stars,
  left_on: f.leftOn,
  comment: f.comment,
  comment_removed: f.commentRemoved,
  order_ref: f.orderRef,
  order_id: f.orderId,
});

const DAY_MS = 86_400_000;

const reviewBody = (a: ReviewRequestAccount) => ({
  channel_account_id: a.channelAccountId,
  company_id: a.companyId,
  enabled: a.enabled,
  excluded_skus: a.excludedSkus,
  last_30_days: {
    sent: a.counts.sent,
    not_eligible: a.counts.notEligible,
    error: a.counts.error,
  },
});

function cardBody(
  c: AmazonHealthCardRow,
  thresholds: AmazonHealthThresholds,
  lateRecovery: { leaving: number; on: string } | null,
) {
  const { health, feedback } = c;
  const period = (key: '30d' | '90d' | '12m', n: AmazonFeedbackCounts) => ({ period: key, ...n });
  return {
    channel_account_id: c.channelAccountId,
    company_id: c.companyId,
    account_status: health?.status ?? null,
    rating: health?.rating ?? null,
    metrics:
      health === undefined
        ? []
        : AMAZON_HEALTH_METRICS.map((key) => {
            const { value, from, to } = health.metrics[key];
            return {
              key,
              unit: key === 'policy_violations' ? ('count' as const) : ('percent' as const),
              value,
              period: from === null || to === null ? null : { from, to },
              band: amazonBand(key, value, thresholds),
              thresholds: thresholds[key],
              // HLT-7: only late shipments are known from our own orders. Defects, tracking Amazon
              // accepts and cancellations the buyer asked for are Amazon's to count.
              recovery: key === 'late_shipment_rate' ? lateRecovery : null,
            };
          }),
    updated_at: health?.capturedAt.toISOString() ?? null,
    report_failed_at: c.failedAt?.toISOString() ?? null,
    feedback: {
      average_12m: feedback.average,
      count_12m: feedback.count,
      periods: [
        period('30d', feedback.periods['30d']),
        period('90d', feedback.periods['90d']),
        period('12m', feedback.periods['12m']),
      ],
      recent: feedback.recent.map(feedbackBody),
      updated_at: feedback.readAt?.toISOString() ?? null,
    },
  };
}

/** Each metric as "amber / red", for the audit log. */
const auditValues = (t: AmazonHealthThresholds) =>
  Object.fromEntries(
    AMAZON_HEALTH_METRICS.map((m) => [m, `${String(t[m].at_risk)} / ${String(t[m].critical)}`]),
  );

/**
 * M18 health, feedback and review requests (T-1802): Amazon only, so eBay's figures are never beside
 * them (HLT-3, AT-22).
 */
export function amazonHealthHandlers(
  options?: AmazonHealthOptions,
): Handlers<typeof amazonHealthRoutes> {
  if (options === undefined) {
    return {
      getAmazonHealth: notFound,
      getAmazonThresholds: notFound,
      updateAmazonThresholds: notFound,
      listAmazonFeedback: notFound,
      clearAmazonFeedbackText: notFound,
      getReviewRequests: notFound,
      updateReviewRequests: notFound,
    };
  }
  const o = options;
  const now = o.now ?? (() => new Date());

  /** A filter naming an account or company the user cannot see is a 404, never an empty list. */
  const checkFilter = async (
    tenant: TenantContext,
    f: { companyId?: string | undefined; channelAccountId?: string | undefined },
  ) => {
    if (!(await o.reads.filterVisible(tenant, f))) await notFound();
  };

  /** HLT-7, for a card whose Late Shipment Rate is amber or red. */
  const lateRecovery = async (
    tenant: TenantContext,
    c: AmazonHealthCardRow,
    thresholds: AmazonHealthThresholds,
    today: string,
  ) => {
    if (c.health === undefined) return null;
    const { value, from, to } = c.health.metrics.late_shipment_rate;
    const band = amazonBand('late_shipment_rate', value, thresholds);
    if (band === null || band === 'good' || from === null || to === null) return null;
    const period = { from, to };
    return lateShipmentRecovery({
      value,
      period,
      lateDays: await o.health.lateDays(tenant, c.channelAccountId, period),
      thresholds,
      readOn: londonDate(c.health.capturedAt),
      today,
    });
  };

  const since = () => new Date(now().getTime() - 30 * DAY_MS);

  return {
    getAmazonHealth: async ({ tenant, query }) => {
      const filter = { companyId: query.company_id };
      await checkFilter(tenant, filter);
      const thresholds = await o.health.thresholds(tenant);
      const today = londonDate(now());
      const accounts = [];
      for (const c of await o.health.cards(tenant, filter, today)) {
        accounts.push(cardBody(c, thresholds, await lateRecovery(tenant, c, thresholds, today)));
      }
      return { status: 200, body: { accounts } };
    },

    getAmazonThresholds: async ({ tenant }) => ({
      status: 200,
      body: { thresholds: await o.health.thresholds(tenant), defaults: AMAZON_HEALTH_DEFAULTS },
    }),

    updateAmazonThresholds: async ({ body, tenant, session, request }) => {
      const before = await o.health.thresholds(tenant);
      await o.health.putThresholds(tenant, body, now());
      await o.audit.record(tenant, {
        action: 'health.thresholds_changed',
        actor: { kind: 'user', userId: session.userId },
        entityId: tenant.workspaceId,
        before: auditValues(before),
        after: auditValues(body),
        ip: request.ip,
      });
      return { status: 200, body };
    },

    listAmazonFeedback: async ({ tenant, query }) => {
      const filter = {
        companyId: query.company_id,
        channelAccountId: query.channel_account_id,
        rating: query.rating,
      };
      await checkFilter(tenant, filter);
      const { items, total } = await o.health.listFeedback(
        tenant,
        filter,
        { offset: pageOffset(query), limit: query.limit },
        TOTAL_COUNT_CAP + 1,
      );
      return {
        status: 200,
        body: await pageResult({
          items: items.map(feedbackBody),
          page: query.page,
          limit: query.limit,
          countUpTo: () => Promise.resolve(total),
        }),
      };
    },

    clearAmazonFeedbackText: async ({ tenant, session, params, request }) => {
      const done = await o.health.clearFeedbackText(tenant, params.feedbackId, now());
      if (done === undefined) return notFound();
      if (done.cleared) {
        await o.audit.record(tenant, {
          action: 'feedback.text_cleared',
          actor: { kind: 'user', userId: session.userId },
          entityId: params.feedbackId,
          after: { provider: 'amazon' },
          ip: request.ip,
        });
        await o.feedbackCleared(tenant, { provider: 'amazon', feedbackId: params.feedbackId });
      }
      return { status: 200, body: feedbackBody(done.row) };
    },

    getReviewRequests: async ({ tenant, query }) => {
      const filter = { companyId: query.company_id };
      await checkFilter(tenant, filter);
      const accounts = await o.reviews.accounts(tenant, filter, since());
      const recent = await o.reviews.recent(tenant, filter, 20);
      return {
        status: 200,
        body: {
          accounts: accounts.map(reviewBody),
          recent: recent.map((r) => ({
            channel_account_id: r.channelAccountId,
            order_id: r.orderId,
            order_ref: r.orderRef,
            result: r.result,
            at: r.at.toISOString(),
          })),
        },
      };
    },

    updateReviewRequests: async ({ params, body, tenant, session, request }) => {
      const read = async () => {
        const [account] = await o.reviews.accounts(
          tenant,
          { channelAccountId: params.accountId },
          since(),
        );
        return account ?? (await notFound());
      };
      const before = await read();
      const excludedSkus = [...new Set(body.excluded_skus)];
      await o.reviews.put(tenant, before, { enabled: body.enabled, excludedSkus }, now());
      await o.audit.record(tenant, {
        action: 'review_requests.changed',
        actor: { kind: 'user', userId: session.userId },
        entityId: params.accountId,
        before: { enabled: before.enabled, excluded_sku_count: before.excludedSkus.length },
        after: { enabled: body.enabled, excluded_sku_count: excludedSkus.length },
        ip: request.ip,
      });
      return { status: 200, body: reviewBody(await read()) };
    },
  };
}
