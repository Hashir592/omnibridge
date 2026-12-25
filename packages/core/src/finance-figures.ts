import { monthEnd, type DayRange } from './vat-periods.ts';

/*
 * What the VAT settlement (VQ-2), the P&L (PL-1) and the Xero journals (XP-2) add up, apart from
 * where the figures come from. Whole pence, signed.
 */

/** Output VAT. `refunds_vat` is negative, so the side is a plain sum. */
export const VAT_PAYABLE_LINES = [
  'sales_vat',
  'refunds_vat',
  'transfers_output_vat',
  'reverse_charge_output_vat',
] as const;
export const VAT_CLAIMABLE_LINES = [
  'expenses_vat',
  'fees_vat',
  'channel_invoices_vat',
  'transfers_input_vat',
  'reverse_charge_input_vat',
] as const;
/** Shown, never added. */
export const VAT_NET_LINES = [
  'sales_net_zero',
  'sales_net_no_vat',
  'sales_net_marketplace',
] as const;
export type SettlementLine =
  | (typeof VAT_PAYABLE_LINES)[number]
  | (typeof VAT_CLAIMABLE_LINES)[number]
  | (typeof VAT_NET_LINES)[number];

const holds = (lines: readonly string[], line: string): boolean => lines.includes(line);

export interface VatTotals {
  payable: bigint;
  claimable: bigint;
  /** payable - claimable. Positive: owed to HMRC. */
  settlement: bigint;
}

export function settlementOf(
  figures: readonly { line: SettlementLine; amount: bigint }[],
): VatTotals {
  let [payable, claimable] = [0n, 0n];
  for (const f of figures) {
    if (holds(VAT_PAYABLE_LINES, f.line)) payable += f.amount;
    if (holds(VAT_CLAIMABLE_LINES, f.line)) claimable += f.amount;
  }
  return { payable, claimable, settlement: payable - claimable };
}

/** Refunds are negative; a cost is positive. */
export const PNL_INCOME_LINES = ['sales', 'refunds', 'transfer_income'] as const;
export const PNL_COST_LINES = [
  'cogs',
  'stock_purchases',
  'channel_fees',
  'ad_spend',
  'labels',
] as const;
export const PNL_OVERHEAD_LINES = ['expenses', 'payroll', 'transfer_expense'] as const;
export type PnlLine =
  | (typeof PNL_INCOME_LINES)[number]
  | (typeof PNL_COST_LINES)[number]
  | (typeof PNL_OVERHEAD_LINES)[number];

/** ADR-115, ADR-116 (11): costs and income a P&L names but never adds. */
export const PNL_LEFT_OUT_LINES = [
  'stock_recharge_income',
  'stock_recharge_expense',
  'carrier_invoices',
  'ad_payout_charges',
  'ad_invoices',
] as const;
export type PnlLeftOutLine = (typeof PNL_LEFT_OUT_LINES)[number];
export type PnlRowsLine = PnlLine | PnlLeftOutLine;

export const isLeftOut = (line: PnlRowsLine): line is PnlLeftOutLine =>
  holds(PNL_LEFT_OUT_LINES, line);

/** PL-2: product cost from the items sold, or from stock purchases. */
export type CostBasis = 'cogs' | 'purchases';

export interface PnlTotals {
  income: bigint;
  costOfSales: bigint;
  grossProfit: bigint;
  overheads: bigint;
  netProfit: bigint;
}

/** A figure of null is not connected yet and adds nothing. */
export function pnlTotals(figures: readonly { line: PnlLine; amount: bigint | null }[]): PnlTotals {
  let [income, costOfSales, overheads] = [0n, 0n, 0n];
  for (const { line, amount } of figures) {
    if (amount === null) continue;
    if (holds(PNL_INCOME_LINES, line)) income += amount;
    else if (holds(PNL_COST_LINES, line)) costOfSales += amount;
    else overheads += amount;
  }
  const grossProfit = income - costOfSales;
  return { income, costOfSales, grossProfit, overheads, netProfit: grossProfit - overheads };
}

// ---- Xero manual journals (XP-2) -----------------------------------------------------------------

/** The accounts of the journals, besides one per expense category. */
export const XERO_LINES = [
  'sales',
  'refunds',
  'channel_fees',
  'ad_spend',
  'cogs',
  'stock',
  'labels',
  'payroll',
  'transfer_income',
  'transfer_expense',
  'vat_output',
  'vat_input',
  'channel_clearing',
  'creditors',
  'payroll_clearing',
  'transfer_clearing',
] as const;
export type XeroLine = (typeof XERO_LINES)[number];

/** One line of the P&L for one month, with the VAT that belongs to it. */
export interface JournalFigure {
  /** YYYY-MM */
  month: string;
  line: PnlRowsLine;
  /** The channel account's name, for sales and refunds. */
  account: string | null;
  category: { id: string; name: string } | null;
  net: bigint;
  /** Owed on income, claimed on a cost. */
  vat: bigint;
  /** FEE-3: owed and claimed at once. */
  reverseCharge: bigint;
}

export type JournalAccount =
  { kind: 'line'; line: XeroLine } | { kind: 'category'; id: string; name: string };

export interface Journal {
  date: string;
  subject: string;
  /** A debit is positive, a credit negative; together they are 0. */
  lines: { account: JournalAccount; description: string; amount: bigint }[];
}

interface Subject {
  subject: string;
  vatText: string;
  /** Where the money goes or comes from. */
  against: XeroLine;
  lines: readonly PnlRowsLine[];
}

const SUBJECTS: readonly Subject[] = [
  {
    subject: 'Sales',
    vatText: 'VAT on sales',
    against: 'channel_clearing',
    lines: ['sales', 'refunds'],
  },
  {
    subject: 'Channel fees',
    vatText: 'VAT on channel fees',
    against: 'channel_clearing',
    lines: ['channel_fees'],
  },
  {
    subject: 'Advertising',
    vatText: 'VAT on advertising',
    against: 'channel_clearing',
    lines: ['ad_spend', 'ad_payout_charges'],
  },
  { subject: 'Cost of goods sold', vatText: '', against: 'stock', lines: ['cogs'] },
  { subject: 'Shipping labels', vatText: '', against: 'creditors', lines: ['labels'] },
  {
    subject: 'Expenses',
    vatText: 'VAT on expenses',
    against: 'creditors',
    lines: ['stock_purchases', 'expenses', 'carrier_invoices', 'ad_invoices'],
  },
  { subject: 'Payroll', vatText: '', against: 'payroll_clearing', lines: ['payroll'] },
  {
    subject: 'Transfers to other companies',
    vatText: 'VAT on transfers',
    against: 'transfer_clearing',
    lines: ['transfer_income', 'stock_recharge_income'],
  },
  {
    subject: 'Transfers from other companies',
    vatText: 'VAT on transfers',
    against: 'transfer_clearing',
    lines: ['transfer_expense', 'stock_recharge_expense'],
  },
];

const LINE_TEXT: Partial<Record<PnlRowsLine, string>> = { sales: 'Sales', refunds: 'Refunds' };

const COST_ELSEWHERE = ['carrier_invoices', 'ad_payout_charges', 'ad_invoices'];
const RECHARGE_LINES = ['stock_recharge_income', 'stock_recharge_expense'];
/** What the company is owed or paid for; the rest is a cost. */
const isIncome = (line: PnlRowsLine) =>
  holds(PNL_INCOME_LINES, line) || line === 'stock_recharge_income';

/**
 * On the COGS basis what is bought for stock goes to the stock account, which COGS takes from; a
 * stock recharge is such a purchase, and for the other company stock that left (PL-2).
 */
function accountOf(f: JournalFigure, basis: CostBasis): JournalAccount {
  if ((f.line === 'stock_purchases' && basis === 'cogs') || holds(RECHARGE_LINES, f.line))
    return { kind: 'line', line: 'stock' };
  if (f.line === 'ad_payout_charges') return { kind: 'line', line: 'ad_spend' };
  if (f.category !== null) return { kind: 'category', ...f.category };
  if (!holds(XERO_LINES, f.line)) throw new RangeError(`no account for the line ${f.line}`);
  return { kind: 'line', line: f.line as XeroLine };
}

/** One journal per month and subject, dated the last day the range has of that month. */
export function journalsOf(
  figures: readonly JournalFigure[],
  range: DayRange,
  basis: CostBasis,
): Journal[] {
  const out: Journal[] = [];
  for (const month of [...new Set(figures.map((f) => f.month))].sort()) {
    const end = monthEnd(`${month}-01`);
    for (const s of SUBJECTS) {
      const mine = figures
        .filter((f) => f.month === month && s.lines.includes(f.line))
        // PL-2, ADR-116 (11): the journal of the labels or the adverts holds this cost already, so
        // only its VAT is left.
        .map((f) => (holds(COST_ELSEWHERE, f.line) ? { ...f, net: 0n } : f));
      const sums = new Map<string, Journal['lines'][number]>();
      const add = (account: JournalAccount, description: string, amount: bigint) => {
        const key = JSON.stringify([account, description]);
        const had = sums.get(key);
        sums.set(key, { account, description, amount: (had?.amount ?? 0n) + amount });
      };
      const line = (l: XeroLine): JournalAccount => ({ kind: 'line', line: l });
      for (const f of mine) {
        const income = isIncome(f.line);
        const sign = income ? -1n : 1n;
        const what =
          f.account === null
            ? (f.category?.name ?? s.subject)
            : `${LINE_TEXT[f.line] ?? s.subject}: ${f.account}`;
        add(accountOf(f, basis), what, sign * f.net);
        add(line(income ? 'vat_output' : 'vat_input'), s.vatText, sign * f.vat);
        add(line('vat_input'), 'Reverse charge', f.reverseCharge);
        add(line('vat_output'), 'Reverse charge', -f.reverseCharge);
      }
      // Last: what the money did, per account for sales and in one sum for the rest.
      for (const f of mine) {
        const income = isIncome(f.line);
        const what =
          f.account === null ? s.subject : `${LINE_TEXT[f.line] ?? s.subject}: ${f.account}`;
        add(line(s.against), what, (income ? 1n : -1n) * (f.net + f.vat));
      }
      const lines = [...sums.values()].filter((l) => l.amount !== 0n);
      if (lines.length > 0) {
        out.push({ date: end < range.to ? end : range.to, subject: s.subject, lines });
      }
    }
  }
  return out;
}
