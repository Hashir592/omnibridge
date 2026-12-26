import { describe, expect, it } from 'vitest';
import { adsMetrics, type AdsSums } from './ads.ts';

const NONE: AdsSums = { impressions: 0, clicks: 0, spend: 0n, sales: 0n, orders: 0, units: 0 };

describe('adsMetrics (AD-1)', () => {
  it('[AD-1] works ACOS, ROAS, CTR and CPC out of the sums, and keeps the sums', () => {
    const sums = {
      impressions: 20_000,
      clicks: 100,
      spend: 2_000n,
      sales: 8_500n,
      orders: 5,
      units: 6,
    };
    expect(adsMetrics(sums)).toEqual({
      ...sums,
      acosBp: 2_353, // 23.529 %
      roasHundredths: 425,
      ctrBp: 50,
      cpc: 20n,
    });
  });

  it('[AD-1] rounds half up, once', () => {
    expect(adsMetrics({ ...NONE, clicks: 2, spend: 5n }).cpc).toBe(3n);
    expect(adsMetrics({ ...NONE, clicks: 3, spend: 7n }).cpc).toBe(2n);
    // 0.5 of a basis point, and just under it.
    expect(adsMetrics({ ...NONE, clicks: 1, impressions: 20_000 }).ctrBp).toBe(1);
    expect(adsMetrics({ ...NONE, clicks: 1, impressions: 20_001 }).ctrBp).toBe(0);
    expect(adsMetrics({ ...NONE, spend: 1n, sales: 20_000n }).acosBp).toBe(1);
    expect(adsMetrics({ ...NONE, spend: 200n, sales: 1n }).roasHundredths).toBe(1);
  });

  it('[AD-1] has no ratio without something to divide by, and 0 is a real one', () => {
    expect(adsMetrics(NONE)).toEqual({
      ...NONE,
      acosBp: null,
      roasHundredths: null,
      ctrBp: null,
      cpc: null,
    });
    // Money spent and nothing sold: no ACOS, but a ROAS of 0.
    expect(adsMetrics({ ...NONE, impressions: 10, clicks: 1, spend: 50n })).toMatchObject({
      acosBp: null,
      roasHundredths: 0,
      ctrBp: 1_000,
      cpc: 50n,
    });
    // Sales and no spend, as when a click was free.
    expect(adsMetrics({ ...NONE, sales: 900n })).toMatchObject({ acosBp: 0, roasHundredths: null });
  });

  it('[AD-1] stays exact for sums no float could hold', () => {
    const spend = 9_007_199_254_740_993n;
    expect(adsMetrics({ ...NONE, clicks: 1, spend, sales: spend })).toMatchObject({
      cpc: spend,
      acosBp: 10_000,
      roasHundredths: 100,
    });
  });
});
