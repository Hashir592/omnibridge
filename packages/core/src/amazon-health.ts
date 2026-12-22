/*
 * The bands of Amazon's account health metrics (HLT-1). One place, used by web for the card and by
 * the worker for the alerts (HLT-4), so the two never disagree.
 */

export const AMAZON_HEALTH_METRICS = [
  'order_defect_rate',
  'late_shipment_rate',
  'cancel_rate',
  'valid_tracking_rate',
  'policy_violations',
] as const;
export type AmazonHealthMetric = (typeof AMAZON_HEALTH_METRICS)[number];
export type AmazonHealthBand = 'good' | 'at_risk' | 'critical';

/** Percent, or a count for policy violations; null when Amazon gives no figure. */
export type AmazonMetricValues = Record<AmazonHealthMetric, number | null>;
export type AmazonHealthThresholds = Record<
  AmazonHealthMetric,
  { at_risk: number; critical: number }
>;

/**
 * Red is Amazon's own published target (policy violations have none: 5 is ours). Amber is ours: a
 * warning before the target is missed.
 */
export const AMAZON_HEALTH_DEFAULTS: AmazonHealthThresholds = {
  order_defect_rate: { at_risk: 0.8, critical: 1 },
  late_shipment_rate: { at_risk: 3.2, critical: 4 },
  cancel_rate: { at_risk: 2, critical: 2.5 },
  valid_tracking_rate: { at_risk: 96, critical: 95 },
  policy_violations: { at_risk: 1, critical: 5 },
};

/** Valid Tracking Rate is bad below its thresholds; every other metric from them up. */
export function amazonBand(
  metric: AmazonHealthMetric,
  value: number | null,
  thresholds: AmazonHealthThresholds,
): AmazonHealthBand | null {
  if (value === null) return null;
  const { at_risk: amber, critical: red } = thresholds[metric];
  const past = (limit: number) =>
    metric === 'valid_tracking_rate' ? value < limit : value >= limit;
  return past(red) ? 'critical' : past(amber) ? 'at_risk' : 'good';
}

export interface AmazonBandChange {
  metric: AmazonHealthMetric;
  from: AmazonHealthBand;
  to: AmazonHealthBand;
}

/**
 * HLT-4: the metrics whose band differs from the reading before, both by today's thresholds, so
 * that changing a threshold is never an alert. A first figure is compared with good.
 */
export function amazonBandChanges(
  before: AmazonMetricValues | undefined,
  after: AmazonMetricValues,
  thresholds: AmazonHealthThresholds,
): AmazonBandChange[] {
  return AMAZON_HEALTH_METRICS.flatMap((metric) => {
    const from = amazonBand(metric, before?.[metric] ?? null, thresholds) ?? 'good';
    const to = amazonBand(metric, after[metric], thresholds);
    return to === null || from === to ? [] : [{ metric, from, to }];
  });
}

const addDays = (day: string, n: number) =>
  new Date(Date.parse(`${day}T00:00:00.000Z`) + n * 86_400_000).toISOString().slice(0, 10);

/**
 * ORD-7, an Estimate: Amazon gives 72 hours to answer an A-to-z claim and does not say when it was
 * opened. The daily report may be a day behind it, so this is 2 days from the day it was first seen.
 */
export const atozAnswerBy = (seenOn: string): string => addDays(seenOn, 2);

/**
 * HLT-7, an Estimate: the day the Late Shipment Rate is green again if nothing more ships late, and
 * how many late orders have left Amazon's window by then. Our own late orders give the shape and
 * Amazon's rate the size, with as many orders a day as now. Null when the rate is green, when we
 * hold none of the late orders, or when the day has passed (an old reading).
 */
export function lateShipmentRecovery(input: {
  value: number | null;
  /** The days Amazon counted. */
  period: { from: string; to: string };
  /** The day each of our late orders was due, within the period. */
  lateDays: readonly string[];
  thresholds: AmazonHealthThresholds;
  readOn: string;
  today: string;
}): { leaving: number; on: string } | null {
  const { value, period, thresholds } = input;
  const good = (rate: number) => amazonBand('late_shipment_rate', rate, thresholds) === 'good';
  const late = input.lateDays.filter((d) => d >= period.from && d <= period.to);
  if (value === null || good(value) || late.length === 0) return null;
  for (let days = 1; addDays(period.from, days - 1) <= period.to; days += 1) {
    const left = late.filter((d) => d >= addDays(period.from, days)).length;
    if (!good((value * left) / late.length)) continue;
    const on = addDays(input.readOn, days);
    return on < input.today ? null : { leaving: late.length - left, on };
  }
  return null;
}
