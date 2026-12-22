/**
 * eBay seller standards (HLT-2, HLT-4): eBay's own levels, best first, and its three UK rates.
 * OmniBridge works out no score and no band of its own. Amazon's metrics are in amazon-health.ts
 * and never meet these (HLT-3).
 */
export const EBAY_SELLER_LEVELS = ['top_rated', 'above_standard', 'below_standard'] as const;
export type EbaySellerLevel = (typeof EBAY_SELLER_LEVELS)[number];

export const EBAY_STANDARD_METRICS = [
  'transaction_defect_rate',
  'cases_without_resolution',
  'late_delivery_rate',
] as const;
export type EbayStandardMetric = (typeof EBAY_STANDARD_METRICS)[number];

/**
 * How a level moved. Nothing before it (a first reading) or no figure before it: only a level
 * below standard is worth an alert.
 */
export function ebayLevelChange(
  before: EbaySellerLevel | null | undefined,
  after: EbaySellerLevel | null,
): 'worse' | 'better' | undefined {
  if (after === null || before === after) return undefined;
  if (before === null || before === undefined) {
    return after === 'below_standard' ? 'worse' : undefined;
  }
  return EBAY_SELLER_LEVELS.indexOf(after) > EBAY_SELLER_LEVELS.indexOf(before)
    ? 'worse'
    : 'better';
}

/** eBay evaluates around the 20th of the month it names (YYYY-MM). */
export const nextEbayEvaluation = (month: string | null): string | null =>
  month === null ? null : `${month}-20`;
