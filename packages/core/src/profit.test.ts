import { describe, expect, it } from 'vitest';
import {
  comparedRange,
  marginBp,
  orderProfitCard,
  profitMoney,
  profitRange,
  type OrderProfitInput,
} from './profit.ts';

/** A seeded generator (mulberry32), so a failing case is the same on every run. */
function prng(seed: number): (max: number) => number {
  let a = seed >>> 0;
  return (max) => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return Math.floor((((t ^ (t >>> 14)) >>> 0) / 4_294_967_296) * (max + 1));
  };
}

describe('the periods of Sales & Profit (T-2001)', () => {
  it('[PRF-3] every preset, seen from a day in the middle of a month', () => {
    const on = (period: Parameters<typeof profitRange>[0]) => profitRange(period, '2026-11-18');
    expect(on('today')).toEqual({ from: '2026-11-18', to: '2026-11-18' });
    expect(on('yesterday')).toEqual({ from: '2026-11-17', to: '2026-11-17' });
    expect(on('last_7_days')).toEqual({ from: '2026-11-12', to: '2026-11-18' });
    expect(on('last_30_days')).toEqual({ from: '2026-10-20', to: '2026-11-18' });
    expect(on('this_month')).toEqual({ from: '2026-11-01', to: '2026-11-18' });
    expect(on('last_month')).toEqual({ from: '2026-10-01', to: '2026-10-31' });
    expect(on('this_quarter')).toEqual({ from: '2026-10-01', to: '2026-11-18' });
  });

  it('[PRF-3] the presets over the turn of a year and into a leap day', () => {
    expect(profitRange('last_month', '2027-01-01')).toEqual({
      from: '2026-12-01',
      to: '2026-12-31',
    });
    expect(profitRange('yesterday', '2027-01-01').from).toBe('2026-12-31');
    expect(profitRange('this_quarter', '2027-01-01')).toEqual({
      from: '2027-01-01',
      to: '2027-01-01',
    });
    expect(profitRange('last_month', '2028-03-31')).toEqual({
      from: '2028-02-01',
      to: '2028-02-29',
    });
  });

  it('[PRF-3] the previous period is as long, and whole months come before whole months', () => {
    expect(comparedRange({ from: '2026-11-12', to: '2026-11-18' }, 'previous')).toEqual({
      from: '2026-11-05',
      to: '2026-11-11',
    });
    expect(comparedRange({ from: '2026-10-01', to: '2026-10-31' }, 'previous')).toEqual({
      from: '2026-09-01',
      to: '2026-09-30',
    });
  });

  it('[PRF-3] the same period last year has the same dates', () => {
    const lastYear = (from: string, to: string) => comparedRange({ from, to }, 'last_year');
    expect(lastYear('2026-11-12', '2026-11-18')).toEqual({ from: '2025-11-12', to: '2025-11-18' });
    // A leap day has no day of its own a year before.
    expect(lastYear('2028-02-29', '2028-02-29')).toEqual({ from: '2027-02-28', to: '2027-02-28' });
    expect(lastYear('2029-02-01', '2029-02-28')).toEqual({ from: '2028-02-01', to: '2028-02-28' });
    expect(lastYear('2026-12-20', '2027-01-05')).toEqual({ from: '2025-12-20', to: '2026-01-05' });
  });
});

describe('contribution profit (T-2001)', () => {
  it('[PRF-2] gross sales less refunds, VAT, fees, ad spend, COGS and labels', () => {
    const sums = {
      sales: { net: 10_000n, vat: 2_000n },
      refunds: { net: -1_000n, vat: -200n },
      fees: 1_500n,
      cogs: 3_000n,
      labels: 595n,
    };
    expect(profitMoney({ ...sums, adSpend: null })).toEqual({
      grossSales: 12_000n,
      refunds: 1_200n,
      outputVat: 1_800n,
      channelFees: 1_500n,
      adSpend: null,
      cogs: 3_000n,
      labelCost: 595n,
      // 12000 - 1200 - 1800 - 1500 - 3000 - 595
      contributionProfit: 3_905n,
      marginBp: 4_339, // 3905 / 9000
    });
    expect(profitMoney({ ...sums, adSpend: 905n })).toMatchObject({
      adSpend: 905n,
      contributionProfit: 3_000n,
      marginBp: 3_333,
    });
  });

  it('[PRF-1] the margin is on sales after VAT, half up, and there is none without sales', () => {
    expect(marginBp(1_343n, 4_747n)).toBe(2_829);
    expect(marginBp(1n, 20_000n)).toBe(1); // 0.5 of a basis point
    expect(marginBp(-500n, 1_000n)).toBe(-5_000);
    expect(marginBp(0n, 1_000n)).toBe(0);
    expect(marginBp(-300n, 0n)).toBeNull();
    // More refunded than sold: a share of that would have the wrong sign.
    expect(marginBp(-300n, -100n)).toBeNull();
  });
});

describe("the order's profit card (T-2001)", () => {
  const line = (exVat: bigint, vat: bigint) => ({ exVat, vat, incVat: exVat + vat });
  const order = (over: Partial<OrderProfitInput> = {}): OrderProfitInput => ({
    sales: { net: 4_747n, vat: 950n },
    fees: { net: 872n, vat: 174n },
    labels: [{ cost: 595n, rateBp: 2_000 }],
    cogs: [{ cost: 1_937n, rateBp: 2_000 }],
    ...over,
  });

  it('[PRF-6] the example of C4 gives the numbers of C4', () => {
    expect(orderProfitCard(order())).toEqual({
      sales: line(4_747n, 950n),
      channelFees: line(-872n, -174n),
      labelCost: line(-595n, -119n),
      cogs: line(-1_937n, -387n),
      profit: line(1_343n, 270n),
      marginBp: 2_829,
    });
    expect(orderProfitCard(order()).profit.incVat).toBe(1_613n);
  });

  it('[PRF-6] a row that is not known is null and the profit is without it', () => {
    expect(orderProfitCard(order({ fees: null, labels: [], cogs: [] }))).toEqual({
      sales: line(4_747n, 950n),
      channelFees: null,
      labelCost: null,
      cogs: null,
      profit: line(4_747n, 950n),
      marginBp: 10_000,
    });
  });

  it('[PRF-6] the VAT of a row is rounded once, not once per line', () => {
    // 3 x 0.4 pence of VAT: 1.2, not 0 + 0 + 0.
    const twos = [2n, 2n, 2n].map((cost) => ({ cost, rateBp: 2_000 }));
    const card = orderProfitCard(order({ cogs: twos, labels: twos }));
    expect(card.cogs).toEqual(line(-6n, -1n));
    expect(card.labelCost).toEqual(line(-6n, -1n));
    // Half a penny goes up; a zero rate adds nothing.
    const mixed = [
      { cost: 10n, rateBp: 500 },
      { cost: 900n, rateBp: 0 },
    ];
    expect(orderProfitCard(order({ cogs: mixed })).cogs).toEqual(line(-910n, -1n));
  });

  it('[PRF-6] profit inc VAT is profit ex VAT plus the net VAT, for 2,000 random orders', () => {
    const upTo = prng(20261225);
    const rates = [0, 500, 2_000];
    const some = (n: number) =>
      Array.from({ length: upTo(n) }, () => ({
        cost: BigInt(upTo(9_999)),
        rateBp: rates[upTo(2)] ?? 0,
      }));
    for (let run = 0; run < 2_000; run += 1) {
      const card = orderProfitCard({
        sales: { net: BigInt(upTo(20_000) - 5_000), vat: BigInt(upTo(4_000) - 1_000) },
        fees: upTo(3) === 0 ? null : { net: BigInt(upTo(3_000)), vat: BigInt(upTo(600)) },
        labels: some(3),
        cogs: some(5),
      });
      const rows = [card.sales, card.channelFees, card.labelCost, card.cogs].filter(
        (r) => r !== null,
      );
      for (const r of [...rows, card.profit]) expect(r.incVat).toBe(r.exVat + r.vat);
      const sum = (key: 'exVat' | 'vat' | 'incVat') => rows.reduce((s, r) => s + r[key], 0n);
      expect(card.profit).toEqual({
        exVat: sum('exVat'),
        vat: sum('vat'),
        incVat: sum('incVat'),
      });
    }
  });
});
