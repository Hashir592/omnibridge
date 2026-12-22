import type { amazonHealthRoutes } from '@omnibridge/contract';
import { pageOffset, pageResult, TOTAL_COUNT_CAP } from '@omnibridge/contract';
import {
  AMAZON_HEALTH_DEFAULTS,
  AMAZON_HEALTH_METRICS,
  amazonBand,
  ApiError,
  londonDate,
  type AmazonHealthThresholds,
  type TenantContext,
} from '@omnibridge/core';
import type {
  AmazonFeedbackCounts,
  AmazonFeedbackRow,
  AmazonHealthCardRow,
  AmazonHealthRepository,
  AuditLog,
  OrderReads,
} from '@omnibridge/db';
import type { Handlers } from './contract.ts';

/** What the Amazon health and feedback routes need (T-1802). Absent: they answer 404. */
export interface AmazonHealthOptions {
  health: Pick<AmazonHealthRepository, 'cards' | 'thresholds' | 'putThresholds' | 'listFeedback'>;
  reads: Pick<OrderReads, 'filterVisible'>;
  audit: Pick<AuditLog, 'record'>;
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
  order_ref: f.orderRef,
  order_id: f.orderId,
});

function cardBody(c: AmazonHealthCardRow, thresholds: AmazonHealthThresholds) {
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
              // HLT-7 is the second half of T-1802.
              recovery: null,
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
 * M18 health and feedback (T-1802): Amazon only, so eBay's figures are never beside them (HLT-3,
 * AT-22). Review requests (CS-5) are the second half of the task and still answer 404.
 */
export function amazonHealthHandlers(
  options?: AmazonHealthOptions,
): Handlers<typeof amazonHealthRoutes> {
  const reviewRequests = { getReviewRequests: notFound, updateReviewRequests: notFound };
  if (options === undefined) {
    return {
      getAmazonHealth: notFound,
      getAmazonThresholds: notFound,
      updateAmazonThresholds: notFound,
      listAmazonFeedback: notFound,
      ...reviewRequests,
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

  return {
    getAmazonHealth: async ({ tenant, query }) => {
      const filter = { companyId: query.company_id };
      await checkFilter(tenant, filter);
      const thresholds = await o.health.thresholds(tenant);
      const cards = await o.health.cards(tenant, filter, londonDate(now()));
      return { status: 200, body: { accounts: cards.map((c) => cardBody(c, thresholds)) } };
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

    ...reviewRequests,
  };
}
