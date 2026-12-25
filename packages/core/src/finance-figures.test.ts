import { describe, expect, it } from 'vitest';
import {
  isLeftOut,
  journalsOf,
  PNL_LEFT_OUT_LINES,
  pnlTotals,
  settlementOf,
  VAT_CLAIMABLE_LINES,
  VAT_NET_LINES,
  VAT_PAYABLE_LINES,
  type JournalFigure,
  type PnlLine,
  type SettlementLine,
} from './finance-figures.ts';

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
const amount = () => BigInt(Math.floor((next() - 0.4) * 2_000_000));
const pick = <T>(all: readonly T[]): T => all[Math.floor(next() * all.length)] as T;

const PNL_LINES: readonly PnlLine[] = [
  'sales',
  'refunds',
  'transfer_income',
  'cogs',
  'stock_purchases',
  'channel_fees',
  'ad_spend',
  'labels',
  'expenses',
  'payroll',
  'transfer_expense',
];

describe('VAT settlement (VQ-2)', () => {
  it('[VQ-2] payable less claimable is the settlement; net sales are shown and never added', () => {
    const all: SettlementLine[] = [...VAT_PAYABLE_LINES, ...VAT_CLAIMABLE_LINES, ...VAT_NET_LINES];
    for (let run = 0; run < 500; run += 1) {
      const figures = Array.from({ length: 12 }, () => ({ line: pick(all), amount: amount() }));
      const { payable, claimable, settlement } = settlementOf(figures);
      expect(settlement).toBe(payable - claimable);
      const side = (lines: readonly SettlementLine[]) =>
        figures.filter((f) => lines.includes(f.line)).reduce((a, f) => a + f.amount, 0n);
      expect([payable, claimable]).toEqual([side(VAT_PAYABLE_LINES), side(VAT_CLAIMABLE_LINES)]);
    }
  });

  it('[VQ-2][FEE-3] a reverse charge is on both sides and changes nothing', () => {
    expect(
      settlementOf([
        { line: 'sales_vat', amount: 2_000n },
        { line: 'refunds_vat', amount: -500n },
        { line: 'reverse_charge_output_vat', amount: 300n },
        { line: 'reverse_charge_input_vat', amount: 300n },
        { line: 'sales_net_zero', amount: 99_999n },
      ]),
    ).toEqual({ payable: 1_800n, claimable: 300n, settlement: 1_500n });
  });
});

describe('profit and loss (PL-1)', () => {
  it('[PL-1] income less cost of sales less overheads, with no figure for what is not connected', () => {
    expect(
      pnlTotals([
        { line: 'sales', amount: 10_000n },
        { line: 'refunds', amount: -1_000n },
        { line: 'transfer_income', amount: 500n },
        { line: 'cogs', amount: 3_000n },
        { line: 'channel_fees', amount: 1_200n },
        { line: 'ad_spend', amount: null },
        { line: 'labels', amount: 300n },
        { line: 'expenses', amount: 700n },
        { line: 'payroll', amount: 2_000n },
        { line: 'transfer_expense', amount: 100n },
      ]),
    ).toEqual({
      income: 9_500n,
      costOfSales: 4_500n,
      grossProfit: 5_000n,
      overheads: 2_800n,
      netProfit: 2_200n,
    });
  });
});

describe('Xero journals (XP-2)', () => {
  const RECHARGES = ['stock_recharge_income', 'stock_recharge_expense'];
  const figures = (): JournalFigure[] =>
    Array.from({ length: 1 + Math.floor(next() * 25) }, () => {
      const line = pick([...PNL_LINES, ...PNL_LEFT_OUT_LINES]);
      const withVat = !['cogs', 'ad_spend', 'labels', 'payroll'].includes(line);
      return {
        month: pick(['2026-11', '2026-12']),
        line,
        account: line === 'sales' || line === 'refunds' ? pick(['Amazon', 'eBay']) : null,
        category:
          line === 'expenses' ||
          line === 'stock_purchases' ||
          line === 'carrier_invoices' ||
          line === 'ad_invoices'
            ? pick([
                { id: 'c1', name: 'Rent' },
                { id: 'c2', name: 'Stock purchases' },
              ])
            : null,
        net: amount(),
        vat: withVat ? amount() : 0n,
        reverseCharge: line === 'channel_fees' ? amount() : 0n,
      };
    });

  it('[XP-2] debits equal credits in every journal, whatever the figures', () => {
    for (let run = 0; run < 1_000; run += 1) {
      for (const j of journalsOf(figures(), { from: '2026-11-01', to: '2026-12-15' }, 'cogs')) {
        expect(j.lines.reduce((sum, l) => sum + l.amount, 0n)).toBe(0n);
        expect(j.lines.length).toBeGreaterThan(1);
        expect(j.lines.every((l) => l.amount !== 0n)).toBe(true);
      }
    }
  });

  it('[XP-2][AT-21] the journals hold the profit of the P&L, and the VAT behind it', () => {
    const INCOME: string[] = ['sales', 'refunds', 'transfer_income', 'stock_recharge_income'];
    const BALANCE = [
      'stock',
      'vat_output',
      'vat_input',
      'channel_clearing',
      'creditors',
      'payroll_clearing',
      'transfer_clearing',
    ];
    for (const basis of ['cogs', 'purchases'] as const)
      for (let run = 0; run < 300; run += 1) {
        // As the P&L leaves them out: stock purchases on one basis, COGS on the other. A stock
        // recharge has its own line on the COGS basis only (ADR-115).
        const all = figures().filter(
          (f) => basis === 'cogs' || (f.line !== 'cogs' && !RECHARGES.includes(f.line)),
        );
        const lines = journalsOf(all, { from: '2026-11-01', to: '2026-12-31' }, basis).flatMap(
          (j) => j.lines,
        );
        const profit = lines
          .filter((l) => !(l.account.kind === 'line' && BALANCE.includes(l.account.line)))
          .reduce((sum, l) => sum - l.amount, 0n);
        const inPnl = all.flatMap(({ line, net }) =>
          (basis === 'cogs' && line === 'stock_purchases') || isLeftOut(line)
            ? []
            : [{ line, amount: net }],
        );
        expect(profit).toBe(pnlTotals(inPnl).netProfit);
        const vat = (line: string) =>
          lines
            .filter((l) => l.account.kind === 'line' && l.account.line === line)
            .reduce((sum, l) => sum + l.amount, 0n);
        const owed = all.filter((f) => INCOME.includes(f.line)).reduce((sum, f) => sum + f.vat, 0n);
        const claimed = all
          .filter((f) => !INCOME.includes(f.line))
          .reduce((sum, f) => sum + f.vat, 0n);
        const reverse = all.reduce((sum, f) => sum + f.reverseCharge, 0n);
        expect(vat('vat_output')).toBe(-owed - reverse);
        expect(vat('vat_input')).toBe(claimed + reverse);
      }
  });

  it('[PL-2][XP-2] a carrier invoice brings its VAT only; a stock recharge moves stock, not profit', () => {
    const figure = (line: JournalFigure['line']): JournalFigure => ({
      month: '2026-11',
      line,
      account: null,
      category: line === 'carrier_invoices' ? { id: 'c1', name: 'Postage & carriage' } : null,
      net: 1_000n,
      vat: 200n,
      reverseCharge: 0n,
    });
    const range = { from: '2026-11-01', to: '2026-11-30' };
    const of = (line: JournalFigure['line']) =>
      journalsOf([figure(line)], range, 'cogs').flatMap((j) =>
        j.lines.map((l) => [l.account.kind === 'line' ? l.account.line : l.account.name, l.amount]),
      );
    // The labels' own journal owes the carrier the net already.
    expect(of('carrier_invoices')).toEqual([
      ['vat_input', 200n],
      ['creditors', -200n],
    ]);
    expect(of('stock_recharge_income')).toEqual([
      ['stock', -1_000n],
      ['vat_output', -200n],
      ['transfer_clearing', 1_200n],
    ]);
    expect(of('stock_recharge_expense')).toEqual([
      ['stock', 1_000n],
      ['vat_input', 200n],
      ['transfer_clearing', -1_200n],
    ]);
  });

  it('[XP-2] one journal per month and subject, dated the last day the range has of the month', () => {
    const journals = journalsOf(
      [
        {
          month: '2026-11',
          line: 'sales',
          account: 'Amazon',
          category: null,
          net: 10_000n,
          vat: 2_000n,
          reverseCharge: 0n,
        },
        {
          month: '2026-12',
          line: 'expenses',
          account: null,
          category: { id: 'c1', name: 'Rent' },
          net: 500n,
          vat: 100n,
          reverseCharge: 0n,
        },
      ],
      { from: '2026-11-01', to: '2026-12-15' },
      'cogs',
    );
    expect(journals).toEqual([
      {
        date: '2026-11-30',
        subject: 'Sales',
        lines: [
          {
            account: { kind: 'line', line: 'sales' },
            description: 'Sales: Amazon',
            amount: -10_000n,
          },
          {
            account: { kind: 'line', line: 'vat_output' },
            description: 'VAT on sales',
            amount: -2_000n,
          },
          {
            account: { kind: 'line', line: 'channel_clearing' },
            description: 'Sales: Amazon',
            amount: 12_000n,
          },
        ],
      },
      {
        date: '2026-12-15',
        subject: 'Expenses',
        lines: [
          {
            account: { kind: 'category', id: 'c1', name: 'Rent' },
            description: 'Rent',
            amount: 500n,
          },
          {
            account: { kind: 'line', line: 'vat_input' },
            description: 'VAT on expenses',
            amount: 100n,
          },
          { account: { kind: 'line', line: 'creditors' }, description: 'Expenses', amount: -600n },
        ],
      },
    ]);
  });
});
