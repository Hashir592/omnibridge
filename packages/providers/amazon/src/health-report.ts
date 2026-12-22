import { defineParser } from '@omnibridge/provider-kit';
import { z } from 'zod';
import { UK_MARKETPLACE_ID } from './apis.ts';

/*
 * The report GET_V2_SELLER_PERFORMANCE_REPORT (HLT-1), from Amazon's published schema
 * accountHealthReport-2020-11-18.json. Amazon may change it, so a field that is not where it was
 * fails the parser (HLT-4) and never becomes a wrong figure.
 */

const Range = z.object({
  reportingDateRange: z.object({
    reportingDateFrom: z.string().regex(/^\d{4}-\d{2}-\d{2}/),
    reportingDateTo: z.string().regex(/^\d{4}-\d{2}-\d{2}/),
  }),
});
const Count = z.number().int().min(0);
const Rate = z.number().min(0);

const ByOrders = Range.extend({ orderCount: Count, rate: Rate.optional() });
const Defects = Range.extend({ orderCount: Count, orderWithDefects: z.object({ count: Count }) });
const Violations = z.object({ defectsCount: Count });

/** The policy counts Seller Central adds up as policy violations. */
const POLICY = {
  listingPolicyViolations: Violations,
  productAuthenticityCustomerComplaints: Violations,
  productConditionCustomerComplaints: Violations,
  productSafetyCustomerComplaints: Violations,
  receivedIntellectualPropertyComplaints: Violations,
  restrictedProductPolicyViolations: Violations,
  suspectedIntellectualPropertyViolations: Violations,
  foodAndProductSafetyIssues: Violations,
  otherPolicyViolations: Violations,
};

const Metrics = z.object({
  lateShipmentRate: ByOrders,
  orderDefectRate: z.object({ mfn: Defects, afn: Defects }),
  validTrackingRate: Range.extend({ shipmentCount: Count, rate: Rate.optional() }),
  /** The schema's name; its own example has `prefulfillmentCancelRate`. */
  preFulfillmentCancellationRate: ByOrders,
  accountHealthRating: z.object({ ahrStatus: z.string() }).optional(),
  ...POLICY,
});

const PerMarketplace = z.array(z.looseObject({ marketplaceId: z.string() }));

/** The whole report: a row per marketplace. */
/** Stored with each reading (PRD 11.1). */
export const HEALTH_PARSER_VERSION = 1;

const HealthReportV1 = defineParser(
  'amazon',
  'seller_performance',
  HEALTH_PARSER_VERSION,
  z.object({ accountStatuses: PerMarketplace, performanceMetrics: PerMarketplace }),
);

/** The UK's two rows, which must both be there. */
const UkHealthV1 = defineParser(
  'amazon',
  'seller_performance_uk',
  1,
  z.object({
    account: z.object({ status: z.enum(['NORMAL', 'AT_RISK', 'DEACTIVATED']) }),
    metrics: Metrics,
  }),
);

export interface AmazonMetricReading {
  /** Percent to two decimals, or a count; null when there was nothing to measure. */
  value: number | null;
  from: string | null;
  to: string | null;
}

export interface AmazonHealthReading {
  status: 'normal' | 'at_risk' | 'deactivated';
  rating: 'good' | 'at_risk' | 'critical' | null;
  metrics: Record<
    | 'order_defect_rate'
    | 'late_shipment_rate'
    | 'cancel_rate'
    | 'valid_tracking_rate'
    | 'policy_violations',
    AmazonMetricReading
  >;
}

const STATUS = { NORMAL: 'normal', AT_RISK: 'at_risk', DEACTIVATED: 'deactivated' } as const;
/** GREAT and WARNED are published. Any other word is left out: a guess could show a wrong colour. */
const RATING = new Map([
  ['GREAT', 'good'],
  ['WARNED', 'at_risk'],
] as const satisfies [string, string][]);

const percent = (rate: number) => Math.round(rate * 10_000) / 100;

const reading = (range: z.infer<typeof Range>, value: number | null): AmazonMetricReading => ({
  value,
  from: range.reportingDateRange.reportingDateFrom.slice(0, 10),
  to: range.reportingDateRange.reportingDateTo.slice(0, 10),
});

const rated = (m: z.infer<typeof Range> & { rate?: number | undefined }, of: number) =>
  reading(m, of === 0 || m.rate === undefined ? null : percent(m.rate));

/** The report's text, which is JSON; text that is not fails the parser like any other change. */
export function parseHealthReport(text: string): AmazonHealthReading {
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    body = undefined;
  }
  const report = HealthReportV1.parse(body);
  const uk = (rows: z.infer<typeof PerMarketplace>) =>
    rows.find((r) => r.marketplaceId === UK_MARKETPLACE_ID);
  const row = uk(report.performanceMetrics);
  const { account, metrics: m } = UkHealthV1.parse({
    account: uk(report.accountStatuses),
    metrics: row && {
      ...row,
      preFulfillmentCancellationRate:
        row['preFulfillmentCancellationRate'] ?? row['prefulfillmentCancelRate'],
    },
  });
  // Amazon counts merchant- and Amazon-fulfilled orders apart; the account has one rate.
  const { mfn, afn } = m.orderDefectRate;
  const orders = mfn.orderCount + afn.orderCount;
  const defects = mfn.orderWithDefects.count + afn.orderWithDefects.count;
  const policy = (Object.keys(POLICY) as (keyof typeof POLICY)[]).reduce(
    (sum, key) => sum + m[key].defectsCount,
    0,
  );
  return {
    status: STATUS[account.status],
    rating:
      (RATING as ReadonlyMap<string, 'good' | 'at_risk'>).get(
        m.accountHealthRating?.ahrStatus ?? '',
      ) ?? null,
    metrics: {
      order_defect_rate: reading(mfn, orders === 0 ? null : percent(defects / orders)),
      late_shipment_rate: rated(m.lateShipmentRate, m.lateShipmentRate.orderCount),
      cancel_rate: rated(
        m.preFulfillmentCancellationRate,
        m.preFulfillmentCancellationRate.orderCount,
      ),
      valid_tracking_rate: rated(m.validTrackingRate, m.validTrackingRate.shipmentCount),
      policy_violations: { value: policy, from: null, to: null },
    },
  };
}
