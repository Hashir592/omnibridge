import { describe, expect, it } from 'vitest';
import { calculatedVat, expenseAmounts } from './expense-vat.ts';
import { pence, type Pence } from './money.ts';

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

const RATES = [0, 500, 2000];
const next = prng(20261209);
/** Exhaustive small amounts, then random ones up to £10m, at the UK rates and random rates. */
const AMOUNTS: Pence[] = [
  ...Array.from({ length: 2_001 }, (_, i) => pence(BigInt(i))),
  ...Array.from({ length: 3_000 }, () => pence(BigInt(Math.floor(next() * 1_000_000_000)))),
];
const ANY_RATES = [...RATES, ...Array.from({ length: 20 }, () => Math.floor(next() * 10_001))];

const abs = (v: bigint) => (v < 0n ? -v : v);

/** Every sampled amount at every given rate for which the property fails (the first few). */
function failures(rates: readonly number[], holds: (amount: Pence, rateBp: number) => boolean) {
  const bad: string[] = [];
  for (const rateBp of rates) {
    for (const amount of AMOUNTS) {
      if (!holds(amount, rateBp)) bad.push(`${String(amount)}p at ${String(rateBp)}bp`);
    }
  }
  return bad.slice(0, 5);
}

describe('expense VAT sums (FIN-1, EXP-1, ADR-102 2)', () => {
  it('[FIN-1] gross = net + VAT exactly, in whole pence, for both bases and every rate', () => {
    for (const basis of ['inclusive', 'exclusive'] as const) {
      expect(
        failures(ANY_RATES, (amount, rateBp) => {
          const a = expenseAmounts({ basis, amount, rateBp });
          return (
            typeof a.net === 'bigint' &&
            a.gross === a.net + a.vat &&
            a.net >= 0n &&
            a.vat >= 0n &&
            (basis === 'inclusive' ? a.gross : a.net) === amount &&
            !a.vatEdited
          );
        }),
        basis,
      ).toEqual([]);
    }
  });

  it('[FIN-1] VAT-inclusive: VAT = round half up(gross × rate ÷ (10000 + rate))', () => {
    expect(
      failures(ANY_RATES, (gross, rateBp) => {
        const d = BigInt(10_000 + rateBp);
        const diff = 2n * (calculatedVat('inclusive', gross, rateBp) * d - gross * BigInt(rateBp));
        return diff > -d && diff <= d; // within half a penny, and a tie goes up
      }),
    ).toEqual([]);
  });

  it('[FIN-1] VAT-exclusive: VAT = round half up(net × rate ÷ 10000)', () => {
    expect(
      failures(ANY_RATES, (net, rateBp) => {
        const diff = calculatedVat('exclusive', net, rateBp) * 10_000n - net * BigInt(rateBp);
        return diff > -5_000n && diff <= 5_000n;
      }),
    ).toEqual([]);
  });

  it('[FIN-1] half-up at the exact half penny, never banker’s rounding', () => {
    expect(calculatedVat('exclusive', pence(10n), 500)).toBe(1n); // 0.5p
    expect(calculatedVat('exclusive', pence(30n), 500)).toBe(2n); // 1.5p
    expect(calculatedVat('exclusive', pence(50n), 500)).toBe(3n); // 2.5p
    expect(calculatedVat('inclusive', pence(1200n), 2000)).toBe(200n);
    expect(calculatedVat('inclusive', pence(1n), 2000)).toBe(0n);
    expect(calculatedVat('inclusive', pence(3n), 2000)).toBe(1n); // 0.5p
  });

  it('[FIN-1] the two bases agree within a penny on the same invoice', () => {
    expect(
      failures(RATES, (net, rateBp) => {
        const ex = expenseAmounts({ basis: 'exclusive', amount: net, rateBp });
        const inc = expenseAmounts({ basis: 'inclusive', amount: ex.gross, rateBp });
        return abs(inc.vat - ex.vat) <= 1n;
      }),
    ).toEqual([]);
  });

  it('[EXP-1] an edited VAT keeps the typed side and moves the other, still adding up', () => {
    const inc = expenseAmounts({
      basis: 'inclusive',
      amount: pence(1200n),
      rateBp: 2000,
      vat: pence(199n),
    });
    expect(inc).toEqual({ net: 1001n, vat: 199n, gross: 1200n, rateBp: 2000, vatEdited: true });
    const ex = expenseAmounts({
      basis: 'exclusive',
      amount: pence(1000n),
      rateBp: 2000,
      vat: pence(201n),
    });
    expect(ex).toEqual({ net: 1000n, vat: 201n, gross: 1201n, rateBp: 2000, vatEdited: true });
    // The calculated value typed back in is not an edit.
    expect(
      expenseAmounts({ basis: 'exclusive', amount: pence(1000n), rateBp: 2000, vat: pence(200n) })
        .vatEdited,
    ).toBe(false);
    for (const amount of AMOUNTS.slice(0, 500)) {
      const a = expenseAmounts({ basis: 'inclusive', amount, rateBp: 2000, vat: pence(0n) });
      expect(a.gross).toBe(a.net + a.vat);
    }
  });

  it('[FIN-1] refuses VAT above an inclusive gross, a rate outside 0 to 100%, or a negative amount', () => {
    expect(() =>
      expenseAmounts({ basis: 'inclusive', amount: pence(100n), rateBp: 2000, vat: pence(101n) }),
    ).toThrow(RangeError);
    expect(() => expenseAmounts({ basis: 'inclusive', amount: pence(100n), rateBp: -1 })).toThrow(
      RangeError,
    );
    expect(() =>
      expenseAmounts({ basis: 'exclusive', amount: pence(100n), rateBp: 10_001 }),
    ).toThrow(RangeError);
    expect(() => expenseAmounts({ basis: 'exclusive', amount: pence(-1n), rateBp: 0 })).toThrow(
      RangeError,
    );
    expect(() => expenseAmounts({ basis: 'exclusive', amount: pence(1n), rateBp: 12.5 })).toThrow(
      RangeError,
    );
  });
});
