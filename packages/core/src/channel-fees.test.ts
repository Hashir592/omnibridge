import { describe, expect, it } from 'vitest';
import { defaultFeeRule, feeAmounts, feeLabel, type FeeRule } from './channel-fees.ts';
import { pence, type Pence } from './money.ts';
import { transferReference, transferTotals, TRANSFER_VAT } from './transfers.ts';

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
const next = prng(20261224);
const p = (n: number): Pence => pence(BigInt(n));
/** Every small amount on both sides of zero, then random ones up to £10m. */
const AMOUNTS: Pence[] = [
  ...Array.from({ length: 2_001 }, (_, i) => p(i - 1_000)),
  ...Array.from({ length: 3_000 }, () => p(Math.floor((next() - 0.5) * 2_000_000_000))),
];
const INCLUDES: FeeRule = { treatment: 'uk_vat', includesVat: true };
const EXCLUDES: FeeRule = { treatment: 'uk_vat', includesVat: false };
const REVERSE: FeeRule = { treatment: 'reverse_charge', includesVat: null };
const NONE: FeeRule = { treatment: 'no_vat', includesVat: null };
const bad = (holds: (a: Pence) => boolean) =>
  AMOUNTS.filter((a) => !holds(a))
    .slice(0, 5)
    .map(String);

describe('the VAT of channel fees (FEE-2, FEE-3, ADR-112)', () => {
  it('[FEE-2][FIN-1] net + VAT is the gross to the penny, for every rule and both signs', () => {
    for (const rule of [INCLUDES, EXCLUDES, REVERSE, NONE, undefined]) {
      expect(
        bad((a) => {
          const f = feeAmounts(a, null, rule);
          return f.net + f.vat === f.gross && (rule === EXCLUDES ? f.net : f.gross) === a;
        }),
        JSON.stringify(rule),
      ).toEqual([]);
    }
  });

  it('[FEE-2] an amount that holds the VAT has a sixth of it as VAT; one without gets a fifth on top', () => {
    expect(feeAmounts(p(1_200), null, INCLUDES)).toMatchObject({ net: 1_000n, vat: 200n });
    expect(feeAmounts(p(1_000), null, EXCLUDES)).toMatchObject({ vat: 200n, gross: 1_200n });
    // Half up: 3p holds 0.5p of VAT.
    expect(feeAmounts(p(3), null, INCLUDES).vat).toBe(1n);
    expect(feeAmounts(p(2), null, INCLUDES).vat).toBe(0n);
  });

  it('[FEE-2] a fee given back undoes the VAT of the fee exactly', () => {
    for (const rule of [INCLUDES, EXCLUDES, REVERSE]) {
      expect(
        bad((a) => {
          const one = feeAmounts(a, null, rule);
          const back = feeAmounts(pence(0n - a), null, rule);
          return one.vat + back.vat === 0n && one.reverseChargeVat + back.reverseChargeVat === 0n;
        }),
      ).toEqual([]);
    }
  });

  it('[FEE-2] "the amount holds the VAT" never claims more than "it does not"', () => {
    expect(
      bad((a) => a < 0n || feeAmounts(a, null, INCLUDES).vat <= feeAmounts(a, null, EXCLUDES).vat),
    ).toEqual([]);
  });

  it('[FEE-2] the VAT the channel gives is used as it is, whatever the fee type says', () => {
    for (const rule of [INCLUDES, EXCLUDES, NONE, undefined]) {
      expect(feeAmounts(p(1_201), p(199), rule)).toEqual({
        treatment: 'uk_vat',
        source: 'channel',
        net: 1_002n,
        vat: 199n,
        gross: 1_201n,
        reverseChargeVat: 0n,
      });
    }
    expect(feeAmounts(p(500), p(0), INCLUDES)).toMatchObject({ source: 'channel', vat: 0n });
  });

  it('[FEE-2] a type nobody decided claims no VAT', () => {
    expect(bad((a) => feeAmounts(a, null, undefined).vat === 0n)).toEqual([]);
    expect(feeAmounts(p(999), null, undefined)).toMatchObject({
      source: 'undecided',
      treatment: null,
      reverseChargeVat: 0n,
    });
  });

  it('[FEE-3] a reverse charge is owed and claimed: it is never in the VAT or the gross', () => {
    const f = feeAmounts(p(1_000), null, REVERSE);
    expect(f).toMatchObject({ net: 1_000n, vat: 0n, gross: 1_000n, reverseChargeVat: 200n });
    // The channel's own 0 only confirms it.
    expect(feeAmounts(p(1_000), p(0), REVERSE)).toEqual(f);
  });

  it('[FEE-2] only fee types of Amazon that OmniBridge knows have a default, the lower claim', () => {
    expect(defaultFeeRule('amazon', 'Commission')).toEqual(INCLUDES);
    for (const code of ['SomethingNew', 'constructor', '__proto__', ''])
      expect(defaultFeeRule('amazon', code), code).toBeUndefined();
    expect(defaultFeeRule('ebay', 'FINAL_VALUE_FEE')).toBeUndefined();
    expect(defaultFeeRule('ebay', 'Commission')).toBeUndefined();
  });

  it('[FEE-1] every fee type has a readable name', () => {
    expect(feeLabel('amazon', 'Commission')).toBe('Referral fee');
    expect(feeLabel('amazon', 'FBAOverageFee')).toBe('FBA overage fee');
    expect(feeLabel('ebay', 'STORE_SUBSCRIPTION_FEE')).toBe('Store subscription fee');
    expect(feeLabel('ebay', '__')).toBe('Other fee');
  });
});

describe('transfers between companies (ICT-1, ICT-2, ADR-112 6)', () => {
  const lines = () =>
    Array.from({ length: 1 + Math.floor(next() * 50) }, () => ({
      net: p(1 + Math.floor(next() * 5_000_000)),
      vat: TRANSFER_VAT[Math.floor(next() * 3)] ?? 'internal',
    }));

  it('[ICT-2][VAT-3] VAT is rounded once per rate, not per line', () => {
    // 3 lines of 13p: 2.6p each. Per line that is 9p, once it is 7.8p, so 8p.
    const t = transferTotals([1, 2, 3].map(() => ({ net: p(13), vat: 'standard' as const })));
    expect(t).toMatchObject({ net: 39n, vat: 8n, gross: 47n });
  });

  it('[ICT-2][FIN-1] the groups add up to the lines and the totals, and only "standard" has VAT', () => {
    for (let i = 0; i < 2_000; i += 1) {
      const input = lines();
      const t = transferTotals(input);
      expect(t.net).toBe(input.reduce((a, l) => a + l.net, 0n));
      expect(t.gross).toBe(t.net + t.vat);
      const standard = t.groups.find((g) => g.treatment === 'standard');
      expect(t.vat).toBe(standard?.vat ?? 0n);
      if (standard !== undefined) expect(standard.vat).toBe((standard.net * 2n + 5n) / 10n);
    }
  });

  it('[ICT-1] nothing, and a line of nothing, is no transfer', () => {
    expect(() => transferTotals([])).toThrow(RangeError);
    expect(() => transferTotals([{ net: p(0), vat: 'zero' }])).toThrow(RangeError);
    expect(transferReference(7)).toBe('ICT-00007');
    expect(transferReference(123_456)).toBe('ICT-123456');
  });
});
