import { describe, expect, it } from 'vitest';
import { addDays } from './recurrence.ts';
import {
  rangeBefore,
  VAT_CYCLES,
  vatDueOn,
  vatPeriodOf,
  vatPeriods,
  type VatCycleHistory,
} from './vat-periods.ts';

const always = (current: VatCycleHistory['current']): VatCycleHistory => ({ past: [], current });

describe('VAT periods (VQ-1)', () => {
  it('[VQ-1] each stagger ends its quarters in its own months, and monthly ends every month', () => {
    const of = (cycle: VatCycleHistory['current'], day: string) => vatPeriodOf(always(cycle), day);
    expect(of('stagger_1', '2026-12-24')).toEqual({ from: '2026-10-01', to: '2026-12-31' });
    expect(of('stagger_1', '2026-03-31')).toEqual({ from: '2026-01-01', to: '2026-03-31' });
    expect(of('stagger_2', '2026-12-24')).toEqual({ from: '2026-11-01', to: '2027-01-31' });
    expect(of('stagger_2', '2026-04-30')).toEqual({ from: '2026-02-01', to: '2026-04-30' });
    expect(of('stagger_3', '2026-12-24')).toEqual({ from: '2026-12-01', to: '2027-02-28' });
    expect(of('stagger_3', '2028-02-29')).toEqual({ from: '2027-12-01', to: '2028-02-29' });
    expect(of('monthly', '2028-02-10')).toEqual({ from: '2028-02-01', to: '2028-02-29' });
  });

  it('[VQ-1] a new cycle starts the day after the last filed period, with a short first period', () => {
    const history: VatCycleHistory = {
      past: [{ until: '2026-03-31', cycle: 'stagger_1' }],
      current: 'stagger_2',
    };
    expect(vatPeriods(history, '2026-01-05', '2026-08-01')).toEqual([
      { from: '2026-01-01', to: '2026-03-31' },
      { from: '2026-04-01', to: '2026-04-30' },
      { from: '2026-05-01', to: '2026-07-31' },
      { from: '2026-08-01', to: '2026-10-31' },
    ]);
  });

  it('[VQ-1] every day is in exactly one period, whatever cycles there were', () => {
    for (const first of VAT_CYCLES)
      for (const second of VAT_CYCLES)
        for (const current of VAT_CYCLES) {
          const history: VatCycleHistory = {
            past: [
              { until: vatPeriodOf(always(first), '2026-05-15').to, cycle: first },
              { until: '2027-05-31', cycle: second },
            ],
            current,
          };
          const all = vatPeriods(history, '2026-01-01', '2028-12-31');
          for (const [i, p] of all.entries()) {
            expect(p.from <= p.to).toBe(true);
            const next = all[i + 1];
            if (next !== undefined) expect(next.from).toBe(addDays(p.to, 1));
            expect(vatPeriodOf(history, p.from)).toEqual(p);
            expect(vatPeriodOf(history, p.to)).toEqual(p);
          }
        }
  });

  it('[VQ-1] a return is due 1 month and 7 days after the period ends', () => {
    expect(vatDueOn('2026-12-31')).toBe('2027-02-07');
    expect(vatDueOn('2027-01-31')).toBe('2027-03-07');
    expect(vatDueOn('2027-02-28')).toBe('2027-04-07');
  });

  it('[PL-1] compares whole months with the whole months before, other ranges by length', () => {
    const before = (from: string, to: string) => rangeBefore({ from, to });
    expect(before('2026-03-01', '2026-03-31')).toEqual({ from: '2026-02-01', to: '2026-02-28' });
    expect(before('2026-10-01', '2026-12-31')).toEqual({ from: '2026-07-01', to: '2026-09-30' });
    expect(before('2026-01-01', '2026-12-31')).toEqual({ from: '2025-01-01', to: '2025-12-31' });
    expect(before('2026-12-10', '2026-12-16')).toEqual({ from: '2026-12-03', to: '2026-12-09' });
    expect(before('2026-12-01', '2026-12-01')).toEqual({ from: '2026-11-30', to: '2026-11-30' });
  });
});
