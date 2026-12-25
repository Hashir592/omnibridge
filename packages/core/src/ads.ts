import { divHalfUp } from './money.ts';

/** Amazon Ads (M19: ADS-1 to ADS-6, AD-1 to AD-6, ADR-116). Money is pence. */

export interface AdsSettings {
  /** AD-4: a search term that sold nothing is suggested from this spend, over this many days. */
  negativeMinSpend: bigint;
  negativeDays: number;
  /** AD-5: the days read again every day, and shown as Provisional. */
  provisionalDays: number;
  /** ADR-116 (15): a rule leaves an item it changed alone for this many days. */
  ruleWaitDays: number;
  /** ADR-116 (15): a run that wants more changes makes none. */
  ruleMaxChanges: number;
}

export const ADS_DEFAULTS: AdsSettings = {
  negativeMinSpend: 1_000n,
  negativeDays: 30,
  provisionalDays: 14,
  ruleWaitDays: 7,
  ruleMaxChanges: 100,
};

/** What reports add up to, over any days (AD-1). */
export interface AdsSums {
  impressions: number;
  clicks: number;
  spend: bigint;
  sales: bigint;
  orders: number;
  units: number;
}

/** Null where there is nothing to divide by: never 0, never infinity. */
export interface AdsMetrics extends AdsSums {
  /** Spend / sales. */
  acosBp: number | null;
  /** Sales / spend: 425 is 4.25. */
  roasHundredths: number | null;
  /** Clicks / impressions. */
  ctrBp: number | null;
  /** Spend / clicks. */
  cpc: bigint | null;
}

const ratio = (part: bigint, whole: bigint) => (whole === 0n ? null : divHalfUp(part, whole));
const numberOf = (value: bigint | null) => (value === null ? null : Number(value));

/** AD-1: always from the sums. The average of the days' own ratios is another number. */
export function adsMetrics(sums: AdsSums): AdsMetrics {
  const { impressions, clicks, spend, sales } = sums;
  return {
    ...sums,
    acosBp: numberOf(ratio(spend * 10_000n, sales)),
    roasHundredths: numberOf(ratio(sales * 100n, spend)),
    ctrBp: numberOf(ratio(BigInt(clicks) * 10_000n, BigInt(impressions))),
    cpc: ratio(spend, BigInt(clicks)),
  };
}
