/** The words of the eBay health screen (HLT-2). eBay's own values only: no score and no band. */
import type { EbayMetric, EbayMetricKey, EbaySellerLevel, EbayStandards } from '../../auth/api.ts';

/** Always this order, whatever order the answer has. */
export const EBAY_METRIC_LABELS: ReadonlyArray<{ key: EbayMetricKey; label: string }> = [
  { key: 'transaction_defect_rate', label: 'Transaction defect rate' },
  { key: 'cases_without_resolution', label: 'Cases closed without seller resolution' },
  { key: 'late_delivery_rate', label: 'Late delivery rate' },
];

export const LEVEL_LABEL: Record<EbaySellerLevel, string> = {
  top_rated: 'Top Rated',
  above_standard: 'Above Standard',
  below_standard: 'Below Standard',
};

export const metricOf = (s: EbayStandards | null, key: EbayMetricKey): EbayMetric | undefined =>
  s?.metrics.find((m) => m.key === key);

const dayMonth = new Intl.DateTimeFormat('en-GB', {
  day: 'numeric',
  month: 'long',
  timeZone: 'UTC',
});

/** "Around 20 January": eBay evaluates near that day, not on it. */
export const aroundDay = (day: string): string =>
  `Around ${dayMonth.format(new Date(`${day}T00:00:00Z`))}`;
