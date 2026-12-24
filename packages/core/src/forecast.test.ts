import { describe, expect, it } from 'vitest';
import {
  byUrgency,
  FORECAST_URGENCIES,
  FORECAST_VIEWS,
  forecastSku,
  guardModelInputs,
  inForecastView,
  ModelInputRefused,
  SOON_MARGIN_DAYS,
  type SkuDemand,
} from './forecast.ts';

/** One unit a day for 90 days or more; lead 10 + safety 5 = 15 days. */
const demand = (over: Partial<SkuDemand> = {}): SkuDemand => ({
  sku: 'SKU-1',
  sold7: 7,
  sold30: 30,
  sold90: 90,
  ageDays: 400,
  available: 20,
  leadDays: 10,
  safetyDays: 5,
  targetCoverDays: 30,
  ...over,
});

describe('velocity (FC-1)', () => {
  it('[FC-1] a worked example: velocities, cover, reorder point and suggested order', () => {
    // 14 / 7 = 2, 45 / 30 = 1.5, 90 / 90 = 1, so 0.5 x 2 + 0.3 x 1.5 + 0.2 x 1 = 1.65 a day.
    const result = forecastSku(
      demand({ sold7: 14, sold30: 45, sold90: 90, available: 34, targetCoverDays: 31 }),
    );
    expect(result).toMatchObject({
      sku: 'SKU-1',
      velocity7: 2,
      velocity30: 1.5,
      velocity90: 1,
      blendedVelocity: 1.7, // 1.65, half up
      daysOfCover: 20, // 34 / 1.65 = 20.6
      reorderPoint: 25, // 1.65 x 15 = 24.75
      suggestedOrder: 18, // 1.65 x 31 - 34 = 17.15
      low: false,
      urgency: 'soon',
    });
  });

  it.each([0, 3, 7])('[FC-1] a SKU aged %i days is divided by 7 in every window', (ageDays) => {
    const result = forecastSku(demand({ ageDays, sold7: 21, sold30: 21, sold90: 21 }));
    expect(result).toMatchObject({
      velocity7: 3,
      velocity30: 3,
      velocity90: 3,
      blendedVelocity: 3,
      daysOfCover: 6,
      reorderPoint: 45,
    });
  });

  it('[FC-1] a SKU aged 10 days is divided by 10 in the 30 and 90 day windows', () => {
    const result = forecastSku(demand({ ageDays: 10, sold7: 7, sold30: 20, sold90: 20 }));
    // 0.5 x 1 + 0.3 x 2 + 0.2 x 2 = 1.5
    expect(result).toMatchObject({
      velocity7: 1,
      velocity30: 2,
      velocity90: 2,
      blendedVelocity: 1.5,
    });
  });

  it('[FC-1] a SKU aged 45 days is divided by 45 in the 90 day window only', () => {
    const result = forecastSku(demand({ ageDays: 45, sold7: 7, sold30: 60, sold90: 90 }));
    expect(result).toMatchObject({
      velocity7: 1,
      velocity30: 2,
      velocity90: 2,
      blendedVelocity: 1.5,
    });
  });

  it.each([90, 91, 4_000])(
    '[FC-1] a SKU aged %i days is divided by the whole windows',
    (ageDays) => {
      const result = forecastSku(demand({ ageDays, sold7: 7, sold30: 60, sold90: 180 }));
      expect(result).toMatchObject({ velocity7: 1, velocity30: 2, velocity90: 2 });
    },
  );

  it('[FC-1] velocities are shown to 1 decimal, half up, from the exact value', () => {
    // 23 / 20 = 1.15, which floating point holds as 1.1499999999999999.
    const result = forecastSku(demand({ ageDays: 20, sold7: 1, sold30: 23, sold90: 25 }));
    expect(result).toMatchObject({ velocity7: 0.1, velocity30: 1.2, velocity90: 1.3 });
  });
});

describe('cover, reorder point and suggested order (FC-1)', () => {
  it('[FC-1][FC-2] no sales: no cover, never low, nothing to reorder', () => {
    const none = { sold7: 0, sold30: 0, sold90: 0 };
    expect(forecastSku(demand({ ...none, available: 0 }))).toEqual({
      sku: 'SKU-1',
      velocity7: 0,
      velocity30: 0,
      velocity90: 0,
      blendedVelocity: 0,
      daysOfCover: null,
      exactCover: null,
      reorderPoint: 0,
      suggestedOrder: 0,
      low: false,
      urgency: 'no_sales',
    });
    // 'no_sales' goes before 'needs_settings'.
    expect(forecastSku(demand({ ...none, leadDays: null })).urgency).toBe('no_sales');
  });

  it('[FC-1] sales only in the 90 day window still count', () => {
    const result = forecastSku(demand({ sold7: 0, sold30: 0, sold90: 45, available: 3 }));
    // 0.2 x 0.5 = 0.1 a day
    expect(result).toMatchObject({ blendedVelocity: 0.1, daysOfCover: 30, reorderPoint: 2 });
  });

  it('[FC-1][FC-2] nothing available is 0 days of cover', () => {
    expect(forecastSku(demand({ available: 0 }))).toMatchObject({
      daysOfCover: 0,
      suggestedOrder: 30,
      low: true,
      urgency: 'now',
    });
  });

  it('[FC-1][FC-2] oversold is 0 days of cover, and the order makes up for it', () => {
    expect(forecastSku(demand({ available: -4 }))).toMatchObject({
      daysOfCover: 0,
      suggestedOrder: 34,
      low: true,
      urgency: 'now',
    });
  });

  it('[FC-1] the suggested order is never below 0', () => {
    expect(forecastSku(demand({ available: 30 })).suggestedOrder).toBe(0);
    expect(forecastSku(demand({ available: 31 })).suggestedOrder).toBe(0);
    expect(forecastSku(demand({ available: 29 })).suggestedOrder).toBe(1);
  });

  it.each<Partial<SkuDemand>>([{ leadDays: null }, { safetyDays: null }])(
    '[FC-1][FC-2] without a lead time or safety days there is no reorder point: %o',
    (missing) => {
      expect(forecastSku(demand({ ...missing, available: 0 }))).toMatchObject({
        daysOfCover: 0,
        reorderPoint: null,
        suggestedOrder: 30,
        low: false,
        urgency: 'needs_settings',
      });
    },
  );

  it('[FC-1][FC-2] without target cover days only the suggested order is missing', () => {
    expect(forecastSku(demand({ targetCoverDays: null, available: 14 }))).toMatchObject({
      daysOfCover: 14,
      reorderPoint: 15,
      suggestedOrder: null,
      low: true,
      urgency: 'now',
    });
  });

  it('[FC-1] a setting of 0 days is a setting', () => {
    const result = forecastSku(demand({ leadDays: 0, safetyDays: 0, targetCoverDays: 0 }));
    expect(result).toMatchObject({ reorderPoint: 0, suggestedOrder: 0, low: false, urgency: 'ok' });
  });

  it('[FC-1][FC-2] whole results stay whole where floating point is off by one', () => {
    // 0.5 x 1/7 + 0.3 x 32/30 + 0.2 x 81/90 = 4/7 a day, so 14 days are exactly 8 units.
    const sales = { sold7: 1, sold30: 32, sold90: 81, leadDays: 10, safetyDays: 4 };
    const float = 0.5 * (1 / 7) + 0.3 * (32 / 30) + 0.2 * (81 / 90);
    expect(Math.ceil(float * 14)).toBe(9);
    expect(Math.floor(8 / float)).toBe(13);

    expect(forecastSku(demand({ ...sales, available: 8 }))).toMatchObject({
      daysOfCover: 14,
      reorderPoint: 8,
      low: false,
      urgency: 'soon',
    });
    expect(
      forecastSku(demand({ ...sales, available: 3, targetCoverDays: 14 })).suggestedOrder,
    ).toBe(5);
  });

  it('[FC-1] large numbers stay exact', () => {
    // 1,000,000,000 a day
    const result = forecastSku(
      demand({
        sold7: 7_000_000_000,
        sold30: 30_000_000_000,
        sold90: 90_000_000_000,
        available: Number.MAX_SAFE_INTEGER, // 9,007,199,254,740,991
        targetCoverDays: 9_007_200,
      }),
    );
    expect(result).toMatchObject({
      blendedVelocity: 1_000_000_000,
      daysOfCover: 9_007_199,
      reorderPoint: 15_000_000_000,
      suggestedOrder: 745_259_009,
    });
  });

  it.each<Partial<SkuDemand>>([
    { sold7: -1 },
    { sold30: 1.5 },
    { sold90: Number.NaN },
    { available: 0.5 },
    { ageDays: 7.5 },
    { leadDays: -1 },
    { safetyDays: 0.5 },
    { targetCoverDays: -30 },
  ])('[FC-1] a figure that cannot be right is refused: %o', (wrong) => {
    expect(() => forecastSku(demand(wrong))).toThrow(RangeError);
  });
});

describe('low stock and urgency (FC-2)', () => {
  it('[FC-2] cover of exactly lead + safety is not low; one unit less is', () => {
    expect(forecastSku(demand({ available: 15 }))).toMatchObject({ low: false, urgency: 'soon' });
    expect(forecastSku(demand({ available: 14 }))).toMatchObject({ low: true, urgency: 'now' });
  });

  it('[FC-2] a part of a day short is low', () => {
    // 29 / 2 = 14.5 days
    const result = forecastSku(demand({ sold7: 14, sold30: 60, sold90: 180, available: 29 }));
    expect(result).toMatchObject({ daysOfCover: 14, low: true });
  });

  it('[FC-2] "soon" ends at exactly 14 days above lead + safety', () => {
    expect(SOON_MARGIN_DAYS).toBe(14);
    expect(forecastSku(demand({ available: 28 }))).toMatchObject({ low: false, urgency: 'soon' });
    expect(forecastSku(demand({ available: 29 }))).toMatchObject({ low: false, urgency: 'ok' });
  });
});

describe('sorting by urgency (FC-2)', () => {
  const skus = (all: readonly SkuDemand[]): string[] =>
    all
      .map(forecastSku)
      .sort(byUrgency)
      .map((f) => f.sku);

  it('[FC-2] now, soon, needs settings, ok, no sales', () => {
    expect(
      skus([
        demand({ sku: 'none', sold7: 0, sold30: 0, sold90: 0, available: 0 }),
        demand({ sku: 'ok', available: 100 }),
        demand({ sku: 'unset', available: 0, leadDays: null }),
        demand({ sku: 'soon', available: 20 }),
        demand({ sku: 'now', available: 14 }),
      ]),
    ).toEqual(['now', 'soon', 'unset', 'ok', 'none']);
  });

  it('[FC-2] inside a group the exact cover counts, not the days shown', () => {
    const three = { sold7: 21, sold30: 90, sold90: 270 };
    const two = { sold7: 14, sold30: 60, sold90: 180 };
    const rows = [
      demand({ sku: 'A', ...three, available: 32 }), // 10 2/3
      demand({ sku: 'B', ...two, available: 21 }), // 10 1/2
      demand({ sku: 'C', ...three, available: 31 }), // 10 1/3
    ];
    expect(rows.map((r) => forecastSku(r).daysOfCover)).toEqual([10, 10, 10]);
    expect(skus(rows)).toEqual(['C', 'B', 'A']);
  });

  it('[FC-2] equal cover, and no sales, go by SKU code', () => {
    const none = { sold7: 0, sold30: 0, sold90: 0 };
    expect(
      skus([
        demand({ sku: 'N2', ...none, available: 1 }),
        demand({ sku: 'N1', ...none, available: 9 }),
        // 10 days each, from different fractions
        demand({ sku: 'C', available: 10 }),
        demand({ sku: 'A', sold7: 14, sold30: 60, sold90: 180, available: 20 }),
        demand({ sku: 'B', ageDays: 0, sold7: 21, sold30: 21, sold90: 21, available: 30 }),
      ]),
    ).toEqual(['A', 'B', 'C', 'N1', 'N2']);
    const same = forecastSku(demand());
    expect(byUrgency(same, forecastSku(demand()))).toBe(0);
  });
});

// ---- A second calculation ------------------------------------------------------------------------

/** A seeded generator (mulberry32), so a failing case is the same on every run. */
function prng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

/** A reduced fraction, worked out one step at a time; the module uses one common denominator. */
type Ratio = readonly [num: bigint, den: bigint];
const gcd = (a: bigint, b: bigint): bigint => (b === 0n ? (a < 0n ? -a : a) : gcd(b, a % b));
const ratio = (num: bigint, den: bigint): Ratio => {
  const by = gcd(num, den);
  return [num / by, den / by];
};
const whole = (n: number): Ratio => [BigInt(n), 1n];
const plus = (a: Ratio, b: Ratio): Ratio => ratio(a[0] * b[1] + b[0] * a[1], a[1] * b[1]);
const times = (a: Ratio, b: Ratio): Ratio => ratio(a[0] * b[0], a[1] * b[1]);
const less = (a: Ratio, b: Ratio): boolean => a[0] * b[1] < b[0] * a[1];

function secondBlend(d: SkuDemand): Ratio {
  const perDay = (sold: number, window: number): Ratio => {
    let days = window;
    if (d.ageDays < window) days = d.ageDays;
    if (days < 7) days = 7;
    return ratio(BigInt(sold), BigInt(days));
  };
  return plus(
    plus(times([1n, 2n], perDay(d.sold7, 7)), times([3n, 10n], perDay(d.sold30, 30))),
    times([1n, 5n], perDay(d.sold90, 90)),
  );
}

describe('against a second calculation (FC-1, FC-2)', () => {
  it('[FC-1][FC-2] 3,000 random SKUs give the same results in reduced fractions', () => {
    const next = prng(20261225);
    const upTo = (max: number): number => Math.floor(next() * (max + 1));
    const seen = { exact: 0, low: 0, soon: 0, ok: 0, none: 0 };

    for (let run = 0; run < 3_000; run += 1) {
      const [leadDays, safetyDays, targetCoverDays] = [upTo(40), upTo(14), upTo(90)];
      const most = next() < 0.1 ? 0 : 40;
      // Half of them sell whole units a day in each window, so that the limit is often whole too.
      const even = run % 4 > 1;
      const sold7 = even ? 7 * upTo(9) : upTo(most);
      const sold30 = even ? 30 * upTo(9) : sold7 + upTo(most);
      const sold90 = even ? 90 * upTo(9) : sold30 + upTo(most);
      const base = demand({
        ageDays: even ? 90 : upTo(120),
        sold7,
        sold30,
        sold90,
        leadDays,
        safetyDays,
        targetCoverDays,
      });
      const blend = secondBlend(base);
      const limit = leadDays + safetyDays;
      const atLimit = times(blend, whole(limit));
      // Every other time right around the limit, where a rounding error would show.
      const available =
        run % 2 === 0 ? upTo(200) - 20 : Number(atLimit[0] / atLimit[1]) + upTo(2) - 1;
      const d = { ...base, available };
      const got = forecastSku(d);

      // Rounded up: the first whole number that is not below the exact value.
      const isCeil = (n: number | null, exact: Ratio): boolean =>
        n !== null && !less(whole(n), exact) && less(whole(n - 1), exact);
      expect(isCeil(got.reorderPoint, atLimit)).toBe(true);
      const short = plus(times(blend, whole(targetCoverDays)), whole(-available));
      if (less(whole(0), short)) expect(isCeil(got.suggestedOrder, short)).toBe(true);
      else expect(got.suggestedOrder).toBe(0);

      if (blend[0] === 0n) {
        seen.none += 1;
        expect(got).toMatchObject({ daysOfCover: null, low: false, urgency: 'no_sales' });
        continue;
      }
      const cover = ratio(BigInt(Math.max(0, available)) * blend[1], blend[0]);
      const { daysOfCover } = got;
      expect(daysOfCover).not.toBeNull();
      if (daysOfCover === null) continue;
      expect(less(cover, whole(daysOfCover))).toBe(false);
      expect(less(cover, whole(daysOfCover + 1))).toBe(true);

      const low = less(cover, whole(limit));
      const soon = !low && less(cover, whole(limit + 14));
      expect(got.low).toBe(low);
      expect(got.urgency).toBe(low ? 'now' : soon ? 'soon' : 'ok');
      seen[low ? 'low' : soon ? 'soon' : 'ok'] += 1;
      if (limit > 0 && cover[0] === BigInt(limit) * cover[1]) seen.exact += 1;
    }
    // The run is only worth something if it met every case, the exactly-equal one too.
    for (const count of Object.values(seen)) expect(count).toBeGreaterThan(10);
  });
});

describe('the tabs of the list (FC-2)', () => {
  it('[FC-2] each shows its own urgencies', () => {
    const shown = (view: (typeof FORECAST_VIEWS)[number]) =>
      FORECAST_URGENCIES.filter((u) => inForecastView(view, u));
    expect(shown('now')).toEqual(['now']);
    expect(shown('reorder')).toEqual(['now', 'soon']);
    expect(shown('needs_settings')).toEqual(['needs_settings']);
    expect(shown('all')).toEqual(FORECAST_URGENCIES);
  });
});

describe('the guard for future models (FC-3)', () => {
  it.each(['ebay', 'eBay', 'EBAY', ' ebay', 'eBay \n', 'ebay_messages', 'from-eBay'])(
    '[FC-3] refuses an input of eBay origin: %j',
    (origin) => {
      expect(() => guardModelInputs([{ origins: [origin] }])).toThrow(ModelInputRefused);
    },
  );

  it('[FC-3] refuses all inputs when one of them has eBay among its origins', () => {
    const inputs = [{ origins: ['amazon'] }, { origins: ['website', 'manual', 'ebay'] }];
    expect(() => guardModelInputs(inputs)).toThrow(ModelInputRefused);
    expect(() => guardModelInputs(inputs)).toThrow(/input 1/);
  });

  it.each([{ origins: [] }, { origins: [''] }, { origins: ['amazon', '  '] }])(
    '[FC-3] refuses an input whose origin is not known: %j',
    (input) => {
      expect(() => guardModelInputs([{ origins: ['amazon'] }, input])).toThrow(ModelInputRefused);
    },
  );

  it('[FC-3] the error has a name of its own', () => {
    expect(new ModelInputRefused(0, 'why')).toBeInstanceOf(Error);
    expect(new ModelInputRefused(0, 'why').name).toBe('ModelInputRefused');
  });

  it('[FC-3] gives back anything else unchanged', () => {
    const inputs = [
      { origins: ['amazon'], sold: 3 },
      { origins: ['website', 'manual'], sold: 4 },
    ];
    expect(guardModelInputs(inputs)).toBe(inputs);
    expect(inputs).toEqual([
      { origins: ['amazon'], sold: 3 },
      { origins: ['website', 'manual'], sold: 4 },
    ]);
    expect(guardModelInputs([])).toEqual([]);
  });
});
