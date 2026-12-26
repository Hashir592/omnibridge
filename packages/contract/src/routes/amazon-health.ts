import { z } from 'zod';
import { pagedOf, pageQuery } from '../pages.ts';
import { defineRoute } from '../route.ts';

/*
 * M18 Amazon health, feedback and review requests (T-1802): one card per Amazon account (HLT-1,
 * HLT-6), its editable thresholds, the feedback list (CS-4) and review requests (CS-5). Amazon
 * only: eBay's figures have their own route and shape, so no answer can hold both (HLT-3, AT-22).
 * Returns are `listReturns` (ORD-7), with Amazon's as `amazon_return` rows.
 */

const At = z.iso.datetime();
const Day = z.iso.date();
const Count = z.number().int().min(0);

const healthTab = {
  auth: 'session',
  tab: 'account-health',
  adminOnly: false,
  companyScoped: true,
} as const;

const serviceTab = {
  auth: 'session',
  tab: 'customer-service',
  adminOnly: false,
  companyScoped: true,
} as const;

const byCompany = z.object({ company_id: z.uuid().optional() });

export const HealthBandSchema = z
  .enum(['good', 'at_risk', 'critical'])
  .meta({ id: 'AmazonHealthBand' });

/** HLT-1. The first four are rates in percent; policy violations is a count of open ones. */
export const AMAZON_METRICS = [
  'order_defect_rate',
  'late_shipment_rate',
  'cancel_rate',
  'valid_tracking_rate',
  'policy_violations',
] as const;
export const AmazonMetricKeySchema = z.enum(AMAZON_METRICS).meta({ id: 'AmazonMetricKey' });

/** A percentage with at most two decimals. */
const Percent = z.number().min(0).max(100).multipleOf(0.01);

const lowerIsBetter = (value: z.ZodNumber) =>
  z
    .object({ at_risk: value, critical: value })
    .strict()
    .refine((t) => t.at_risk <= t.critical, {
      message: 'at_risk must not be above critical',
      path: ['at_risk'],
    });

/**
 * Where each metric turns amber (`at_risk`) and red (`critical`). A metric that should stay low is
 * amber or red from that figure up; Valid Tracking Rate is amber or red below it.
 */
export const AmazonThresholdsSchema = z
  .object({
    order_defect_rate: lowerIsBetter(Percent),
    late_shipment_rate: lowerIsBetter(Percent),
    cancel_rate: lowerIsBetter(Percent),
    valid_tracking_rate: z
      .object({ at_risk: Percent, critical: Percent })
      .strict()
      .refine((t) => t.at_risk >= t.critical, {
        message: 'at_risk must not be below critical',
        path: ['at_risk'],
      }),
    policy_violations: lowerIsBetter(z.number().int().min(1).max(1000)),
  })
  .strict()
  .meta({ id: 'AmazonThresholds' });
export type AmazonThresholds = z.infer<typeof AmazonThresholdsSchema>;

/** HLT-7: an Estimate from OmniBridge's own merchant-fulfilled orders; Amazon's figure wins. */
export const AmazonRecoverySchema = z
  .object({
    /** Orders counted against the metric now that leave its window by `on`. */
    leaving: Count,
    /** London day the rate is green again, under `at_risk`, if nothing new goes wrong. */
    on: Day,
  })
  .meta({ id: 'AmazonRecovery' });

export const AmazonMetricSchema = z
  .object({
    key: AmazonMetricKeySchema,
    unit: z.enum(['percent', 'count']),
    /** Null when Amazon gives no figure, for example with no orders in the period. */
    value: z.number().min(0).nullable(),
    /** The days Amazon counted; null for open policy violations. */
    period: z.object({ from: Day, to: Day }).nullable(),
    band: HealthBandSchema.nullable(),
    /** The thresholds `band` was worked out from. */
    thresholds: z.object({ at_risk: z.number(), critical: z.number() }),
    /** Late Shipment Rate only, when it is amber or red and our own orders explain it. */
    recovery: AmazonRecoverySchema.nullable(),
  })
  .meta({ id: 'AmazonMetric' });

/** One seller feedback. The buyer's email in Amazon's report is never read into OmniBridge. */
export const AmazonFeedbackSchema = z
  .object({
    id: z.uuid(),
    channel_account_id: z.uuid(),
    company_id: z.uuid(),
    stars: z.number().int().min(1).max(5),
    left_on: Day,
    comment: z.string().nullable(),
    /**
     * The comment was deleted for good, on an erasure request or by an admin
     * (`clearAmazonFeedbackText`); the stars stay (DEL-4).
     */
    comment_removed: z.boolean(),
    order_ref: z.string(),
    /** Null when the order is older than OmniBridge's copy: show the reference without a link. */
    order_id: z.uuid().nullable(),
  })
  .meta({ id: 'AmazonFeedback' });

export const AmazonFeedbackSummarySchema = z
  .object({
    /**
     * Stars over 12 months, one decimal. Null when it cannot be known: Amazon documents its report
     * as neutral and negative feedback only, so with no 4 or 5 star rating in it there is no
     * average and no `positive`. Show a dash, never 0.
     */
    average_12m: z.number().min(1).max(5).nullable(),
    count_12m: Count,
    /** Positive is 4 or 5 stars, neutral 3, negative 1 or 2. */
    periods: z.array(
      z.object({
        period: z.enum(['30d', '90d', '12m']),
        positive: Count.nullable(),
        neutral: Count,
        negative: Count,
      }),
    ),
    /** The five newest. */
    recent: z.array(AmazonFeedbackSchema).max(5),
    updated_at: At.nullable(),
  })
  .meta({ id: 'AmazonFeedbackSummary' });

export const AmazonHealthCardSchema = z
  .object({
    channel_account_id: z.uuid(),
    company_id: z.uuid(),
    /** Null until the first report is in, like every figure below. */
    account_status: z.enum(['normal', 'at_risk', 'deactivated']).nullable(),
    /** Amazon's own account health rating, where the report has one. It gives no score. */
    rating: HealthBandSchema.nullable(),
    /** In the order of AMAZON_METRICS; empty until the first report is in. */
    metrics: z.array(AmazonMetricSchema),
    /** HLT-5: when the figures were read. */
    updated_at: At.nullable(),
    /** HLT-4: the last report could not be read, so the figures are older. */
    report_failed_at: At.nullable(),
    feedback: AmazonFeedbackSummarySchema,
  })
  .meta({ id: 'AmazonHealthCard' });

/** HLT-1, HLT-6: one card per Amazon account the user may see. */
export const getAmazonHealth = defineRoute({
  id: 'getAmazonHealth',
  method: 'GET',
  path: '/account-health/amazon',
  summary: 'Account health and seller feedback, one card per Amazon account',
  query: byCompany,
  responses: { 200: z.object({ accounts: z.array(AmazonHealthCardSchema) }) },
  ...healthTab,
});

/** The workspace's thresholds, and Amazon's published targets for "Reset to default". */
export const getAmazonThresholds = defineRoute({
  id: 'getAmazonThresholds',
  method: 'GET',
  path: '/account-health/amazon/thresholds',
  summary: 'Amazon health thresholds and their defaults',
  responses: {
    200: z
      .object({ thresholds: AmazonThresholdsSchema, defaults: AmazonThresholdsSchema })
      .meta({ id: 'AmazonThresholdSettings' }),
  },
  ...healthTab,
});

/** HLT-1: the whole form. Bands follow at once; a changed threshold raises no alert by itself. */
export const updateAmazonThresholds = defineRoute({
  id: 'updateAmazonThresholds',
  method: 'PUT',
  path: '/account-health/amazon/thresholds',
  summary: 'Change the Amazon health thresholds',
  body: AmazonThresholdsSchema,
  responses: { 200: AmazonThresholdsSchema },
  ...healthTab,
  adminOnly: true,
});

/** CS-4: every feedback in the last 12 months, newest first. Display only: Amazon has no reply API. */
export const listAmazonFeedback = defineRoute({
  id: 'listAmazonFeedback',
  method: 'GET',
  path: '/customer-service/amazon/feedback',
  summary: 'Amazon seller feedback, newest first (read-only)',
  query: pageQuery.extend({
    ...byCompany.shape,
    channel_account_id: z.uuid().optional(),
    rating: z.enum(['positive', 'neutral', 'negative']).optional(),
  }),
  responses: { 200: pagedOf(AmazonFeedbackSchema) },
  ...serviceTab,
});

/**
 * DEL-4: a buyer asks for their words to go and points at the feedback. The comment is deleted for
 * good, and no later report brings it back; the stars stay. Admins only; audited without the words.
 * It does not change Amazon's own page. Safe to send again: it answers the feedback as it is.
 */
export const clearAmazonFeedbackText = defineRoute({
  id: 'clearAmazonFeedbackText',
  method: 'POST',
  path: '/customer-service/amazon/feedback/:feedbackId/clear-text',
  summary: 'Delete the text of one Amazon feedback for good',
  params: z.object({ feedbackId: z.uuid() }),
  responses: { 200: AmazonFeedbackSchema },
  ...serviceTab,
  adminOnly: true,
});

export const ReviewRequestResultSchema = z
  .enum(['sent', 'not_eligible', 'error'])
  .meta({ id: 'ReviewRequestResult' });

export const ReviewRequestAccountSchema = z
  .object({
    channel_account_id: z.uuid(),
    company_id: z.uuid(),
    /** Off until an admin turns it on. */
    enabled: z.boolean(),
    /** Seller SKUs of this account; an order with any of them is never asked. */
    excluded_skus: z.array(z.string()),
    last_30_days: z.object({ sent: Count, not_eligible: Count, error: Count }),
  })
  .meta({ id: 'ReviewRequestAccount' });

/** CS-5: each Amazon account's switch and counts, and the 20 newest results. */
export const getReviewRequests = defineRoute({
  id: 'getReviewRequests',
  method: 'GET',
  path: '/customer-service/amazon/review-requests',
  summary: 'Amazon review requests: settings, counts and the newest results',
  query: byCompany,
  responses: {
    200: z
      .object({
        accounts: z.array(ReviewRequestAccountSchema),
        recent: z
          .array(
            z.object({
              channel_account_id: z.uuid(),
              order_id: z.uuid(),
              order_ref: z.string(),
              result: ReviewRequestResultSchema,
              at: At,
            }),
          )
          .max(20),
      })
      .meta({ id: 'ReviewRequests' }),
  },
  ...serviceTab,
});

/** CS-5: on or off, and the SKUs left out, for one account. The whole form; audited. */
export const updateReviewRequests = defineRoute({
  id: 'updateReviewRequests',
  method: 'PUT',
  path: '/customer-service/amazon/review-requests/:accountId',
  summary: 'Turn Amazon review requests on or off for an account',
  params: z.object({ accountId: z.uuid() }),
  body: z
    .object({
      enabled: z.boolean(),
      excluded_skus: z.array(z.string().trim().min(1).max(100)).max(500),
    })
    .strict(),
  responses: { 200: ReviewRequestAccountSchema },
  ...serviceTab,
  adminOnly: true,
});

export const amazonHealthRoutes = [
  getAmazonHealth,
  getAmazonThresholds,
  updateAmazonThresholds,
  listAmazonFeedback,
  clearAmazonFeedbackText,
  getReviewRequests,
  updateReviewRequests,
] as const;
