import type { ProfitAndLoss } from '@omnibridge/db';
import { describe, expect, it } from 'vitest';
import { pnlTable } from './finance-reports.ts';

describe('the P&L export (T-1705)', () => {
  it('[XP-1][PRF-5] says how many order lines stand at a provisional VAT rate, when there are any', () => {
    const pnl = (linesWithProvisionalVat: number): ProfitAndLoss => ({
      from: '2026-11-01',
      to: '2026-11-30',
      companyIds: [],
      basis: 'cogs',
      before: null,
      figures: [],
      totals: { income: 0n, costOfSales: 0n, grossProfit: 0n, overheads: 0n, netProfit: 0n },
      totalsBefore: null,
      transfersRemoved: 0n,
      stockPurchasesLeftOut: 0n,
      stockRechargesLeftOut: { income: 0n, expense: 0n },
      carrierInvoicesLeftOut: 0n,
      adPayoutChargesLeftOut: 0n,
      adInvoicesLeftOut: 0n,
      linesWithoutCogs: 0,
      linesWithProvisionalVat,
    });
    const names = { company: () => '', account: () => ({ name: '', provider: '' }) };
    const last = (n: number) => pnlTable(pnl(n), names).rows.at(-1);
    expect(last(4)).toEqual(['Check', 'Order lines at a provisional VAT rate', '4', '']);
    expect(last(0)).toEqual(['Total', 'Net profit', '', '0.00']);
  });
});
