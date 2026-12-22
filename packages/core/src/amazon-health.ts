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
