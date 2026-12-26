/** Words and small sums for the Finance II screens (T-0330). Every figure comes from the server. */
import { addDays, addMonths, formatUkDate, monthLabel, todayLondon } from '../../lib/dates.ts';
import { formatPence } from '../../lib/format.ts';
import type { StatusTone } from '../../kit/Badge.tsx';
import type {
  DayRange,
  FeeTreatment,
  FeeType,
  FinanceReport,
  FinanceSource,
  Payout,
  PayoutRow,
  PnlFigure,
  PnlRowsLine,
  ProfitAndLoss,
  TransferCreate,
  TransferDetail,
  TransferState,
  TransferType,
  TransferVat,
  VatAccounting,
  VatFigure,
  VatLine,
  VatPeriod,
  VatSettlement,
  XeroLine,
} from './figures-api.ts';
import { penceToPounds } from '../catalogue/rules.ts';
import { poundsToPence, type Errors, type FormResult } from './rules.ts';

/* ---------- ranges of days ---------- */

export const RANGES = ['this_month', 'last_quarter', 'last_12_months', 'custom'] as const;
/** What the address says; nothing is last month. */
export type RangeName = (typeof RANGES)[number];
export interface RangeSearch {
  range?: RangeName | undefined;
  from?: string | undefined;
  to?: string | undefined;
}
export const RANGE_LABEL: Record<RangeName | 'last_month', string> = {
  last_month: 'Last month',
  this_month: 'This month',
  last_quarter: 'Last 3 months',
  last_12_months: 'Last 12 months',
  custom: 'Custom',
};
/** The longest range one report or P&L covers. */
export const RANGE_MAX_DAYS = 731;

const DAY = /^\d{4}-\d{2}-\d{2}$/;
/** The range part of an address, without anything the server would refuse to read. */
export function rangeSearch(s: Record<string, unknown>): RangeSearch {
  const range = RANGES.find((r) => r === s.range);
  const out: RangeSearch = range ? { range } : {};
  for (const k of ['from', 'to'] as const) {
    const v = s[k];
    if (typeof v === 'string' && DAY.test(v)) out[k] = v;
  }
  return out;
}

/** The days an address asks for: whole months, or the two typed days. */
export function rangeDays(s: RangeSearch, today = todayLondon()): DayRange {
  const first = `${today.slice(0, 7)}-01`;
  if (s.range === 'custom')
    return { from: s.from ?? addMonths(first, -1), to: s.to ?? addDays(first, -1) };
  if (s.range === 'this_month') return { from: first, to: today };
  const back = s.range === 'last_quarter' ? 3 : s.range === 'last_12_months' ? 12 : 1;
  return { from: addMonths(first, -back), to: addDays(first, -1) };
}

/** Why a range cannot be asked for, in words; null when it can. */
export function rangeProblem({ from, to }: DayRange): string | null {
  if (to < from) return 'The last day is before the first.';
  const days = (Date.parse(to) - Date.parse(from)) / 86_400_000 + 1;
  return days > RANGE_MAX_DAYS
    ? `Choose at most ${String(RANGE_MAX_DAYS)} days, which is two years.`
    : null;
}

/** "October 2026" for a whole month, else "01/10/2026 to 12/10/2026". */
export function rangeText({ from, to }: DayRange): string {
  const whole = from.endsWith('-01') && addDays(addMonths(from, 1), -1) === to;
  return whole ? monthLabel(from) : `${formatUkDate(from)} to ${formatUkDate(to)}`;
}

/* ---------- where the figures come from ---------- */

/** What a source's state means for the figures; null when there is nothing to say. */
export function sourceNote(
  s: FinanceSource,
  readAt: (iso: string) => string,
): { tone: StatusTone; text: string; connect?: true } | null {
  const last = s.last_read_at ? ` Last read ${readAt(s.last_read_at)}.` : '';
  switch (s.state) {
    case 'working':
      return null;
    case 'reading_history':
      return {
        tone: 'info',
        text: `Its history is still being read${s.history_from ? ` (from ${formatUkDate(s.history_from)} so far)` : ''}, so figures are not complete yet.`,
      };
    case 'reconnect':
      return {
        tone: 'warning',
        text: `Connect it again to read new figures.${last}`,
        connect: true,
      };
    case 'failing':
      return { tone: 'warning', text: `The last read failed. OmniBridge tries again.${last}` };
    case 'not_ready':
      return {
        tone: 'neutral',
        text: 'OmniBridge is still being set up for this channel. There is nothing you need to do.',
      };
  }
}

/* ---------- fees (FEE-2) ---------- */

export const TREATMENT_LABEL: Record<FeeTreatment, string> = {
  uk_vat: 'UK VAT at 20%',
  reverse_charge: 'Reverse charge',
  no_vat: 'No VAT',
};
/** How a fee type is counted, in words. */
export function feeTypeText(t: Pick<FeeType, 'treatment' | 'amount_includes_vat'>): string {
  if (t.treatment === null) return 'Not decided';
  if (t.treatment !== 'uk_vat') return TREATMENT_LABEL[t.treatment];
  return `UK VAT, ${t.amount_includes_vat ? 'inside the amount' : 'added on top'}`;
}
export const lateText = (countedOn: string): string =>
  `Late: counts from ${formatUkDate(countedOn)}`;

/* ---------- payouts ---------- */

export const PAYOUT_STATE: Record<Payout['state'], { tone: StatusTone; label: string }> = {
  open: { tone: 'info', label: 'Still changing' },
  on_its_way: { tone: 'info', label: 'On its way' },
  paid: { tone: 'success', label: 'Paid' },
  failed: { tone: 'danger', label: 'Failed' },
};
export const PAYOUT_KIND: Record<PayoutRow['kind'], string> = {
  sale: 'Sale',
  refund: 'Refund',
  fee: 'Fee',
  reserve: 'Reserve',
  other: 'Other',
};

/* ---------- transfers (ICT-1 to ICT-4) ---------- */

export const TRANSFER_TYPE: Record<TransferType, string> = {
  fulfilment_service: 'Fulfilment service',
  overhead_recharge: 'Overhead recharge',
  stock_recharge: 'Stock recharge',
  other: 'Other',
};
export const TRANSFER_VAT: Record<TransferVat, string> = {
  standard: 'Standard 20%',
  zero: 'Zero 0%',
  internal: 'Internal transfer, no VAT',
};
export const TRANSFER_STATE: Record<TransferState, { tone: StatusTone; label: string }> = {
  draft: { tone: 'info', label: 'Waiting for a decision' },
  posted: { tone: 'success', label: 'Posted' },
  deleted: { tone: 'neutral', label: 'Deleted' },
  dismissed: { tone: 'neutral', label: 'Dismissed' },
};
export const TRANSFER_ACTION: Record<TransferDetail['history'][number]['action'], string> = {
  suggested: 'Suggested',
  created: 'Created',
  edited: 'Edited',
  confirmed: 'Confirmed',
  dismissed: 'Dismissed',
  deleted: 'Deleted',
};

export interface LineForm {
  description: string;
  net: string;
  vat: TransferVat;
}
export interface TransferForm {
  type: TransferType;
  date: string | null;
  from: string | null;
  to: string | null;
  description: string;
  lines: LineForm[];
}
export const EMPTY_LINE: LineForm = { description: '', net: '', vat: 'standard' };

type TransferBody = Omit<TransferCreate, 'client_ref'>;
/** The most the lines of one transfer may add up to, as the server says. */
const MAX_TRANSFER_PENCE = 1_000_000_000;
/** The body of a transfer. VAT is never sent: the server works it out once per rate. */
export function transferBody(f: TransferForm): FormResult<TransferBody> {
  const errors: Errors = {};
  if (!f.from) errors.from_company_id = 'Choose the company that charges';
  if (!f.to) errors.to_company_id = 'Choose the company that pays';
  else if (f.to === f.from) errors.to_company_id = 'Choose another company';
  if (!f.date) errors.transfer_date = 'Enter the date';
  if (!f.description.trim()) errors.description = 'Say what it is for';
  const lines = f.lines.map((l, i) => {
    const net = poundsToPence(l.net);
    if (!l.description.trim()) errors[`lines.${String(i)}.description`] = 'Describe the line';
    if (net === null || net === 0)
      errors[`lines.${String(i)}.net_pence`] = 'Enter an amount, like 120.00';
    return { description: l.description.trim(), net_pence: net ?? 0, vat_treatment: l.vat };
  });
  if (lines.reduce((sum, l) => sum + l.net_pence, 0) > MAX_TRANSFER_PENCE)
    errors.lines = 'The lines can be at most £10,000,000 together';
  return Object.keys(errors).length > 0
    ? { ok: false, errors }
    : {
        ok: true,
        body: {
          type: f.type,
          transfer_date: f.date ?? '',
          from_company_id: f.from ?? '',
          to_company_id: f.to ?? '',
          description: f.description.trim(),
          lines,
        },
      };
}

/**
 * Whether the transfer the server answered with is the one that was sent. It is not when an earlier
 * try was saved without an answer: the server then gives that one back, with its own values.
 */
export function isAsSent(t: TransferDetail, sent: TransferBody): boolean {
  return (
    t.type === sent.type &&
    t.transfer_date === sent.transfer_date &&
    t.from_company_id === sent.from_company_id &&
    t.to_company_id === sent.to_company_id &&
    t.description === sent.description &&
    t.lines.length === sent.lines.length &&
    sent.lines.every((l, i) => {
      const got = t.lines[i];
      return (
        got?.description === l.description &&
        got.net_pence === l.net_pence &&
        got.vat_treatment === l.vat_treatment
      );
    })
  );
}

/* ---------- amounts that can be negative ---------- */

/** "-4.10" to -410; null when it is not an amount. */
export function signedPence(text: string): number | null {
  const m = /^\s*([-−])?(.*)$/s.exec(text);
  const pence = poundsToPence(m?.[2] ?? '');
  return pence === null ? null : m?.[1] && pence !== 0 ? -pence : pence;
}
/** -410 to "-4.10", for a field. */
export const signedPounds = (pence: number): string =>
  `${pence < 0 ? '-' : ''}${penceToPounds(Math.abs(pence))}`;

/** A changed value in words: money in pounds, a date the UK way, a type or a line's VAT by name. */
export function changeText(field: string, value: string | null): string {
  if (value === null || value === '') return 'none';
  if (field.endsWith('_pence') && /^-?\d+$/.test(value)) return formatPence(Number(value));
  if (/^\d{4}-\d{2}-\d{2}$/.test(value)) return formatUkDate(value);
  if (field === 'type') return (TRANSFER_TYPE as Record<string, string>)[value] ?? value;
  // The server keeps each line as "description: net pence (VAT choice)".
  if (field === 'lines')
    return value
      .split('\n')
      .map((l) =>
        l.replace(
          /: (\d+) \((standard|zero|internal)\)$/,
          (_, net: string, vat: TransferVat) =>
            ` ${formatPence(Number(net))} (${TRANSFER_VAT[vat]})`,
        ),
      )
      .join(', ');
  return value;
}

/* ---------- VAT (VQ-1 to VQ-4) ---------- */

export const PERIOD_STATE: Record<VatPeriod['state'], { tone: StatusTone; label: string }> = {
  running: { tone: 'info', label: 'Still running' },
  open: { tone: 'warning', label: 'Ready to file' },
  filed: { tone: 'success', label: 'Filed and locked' },
};
const VAT_LINE: Record<VatLine, string> = {
  sales_vat: 'VAT on sales',
  refunds_vat: 'VAT on refunds',
  transfers_output_vat: 'VAT charged to our other companies',
  reverse_charge_output_vat: 'Reverse charge, owed',
  expenses_vat: 'VAT on expenses',
  fees_vat: 'VAT on channel fees',
  channel_invoices_vat: 'Difference to the channels’ own invoices',
  transfers_input_vat: 'VAT charged by our other companies',
  reverse_charge_input_vat: 'Reverse charge, claimed',
  sales_net_zero: 'Zero-rated sales, 0%',
  sales_net_no_vat: 'Sales with no VAT',
  sales_net_marketplace: 'Sales the marketplace accounts for',
};
export const vatLineText = (f: Pick<VatFigure, 'line' | 'rate_bp'>): string =>
  f.rate_bp === null ? VAT_LINE[f.line] : `${VAT_LINE[f.line]} at ${String(f.rate_bp / 100)}%`;
const VAT_NOTE: Partial<Record<VatLine, string>> = {
  reverse_charge_output_vat: 'Owed and claimed at once, so it changes nothing to pay',
  channel_invoices_vat:
    'What a channel’s invoice says above or below the VAT counted from its fees',
};
export const vatLineNote = (line: VatLine): string | undefined => VAT_NOTE[line];
const PAYABLE: ReadonlySet<VatLine> = new Set<VatLine>([
  'sales_vat',
  'refunds_vat',
  'transfers_output_vat',
  'reverse_charge_output_vat',
]);
export type VatSide = 'payable' | 'claimable' | 'information';
export const vatSide = (line: VatLine): VatSide =>
  PAYABLE.has(line) ? 'payable' : line.startsWith('sales_net') ? 'information' : 'claimable';
/** VQ-2: positive is owed, negative comes back. */
export const settlementText = (pence: number): string =>
  pence > 0 ? 'To pay to HMRC' : pence < 0 ? 'To get back from HMRC' : 'Nothing to pay';

/** The period to show first: the oldest one waiting to be filed, else the one running now. */
export function periodToShow(items: readonly VatPeriod[]): VatPeriod | undefined {
  return items.findLast((p) => p.state === 'open') ?? items[0];
}

/* ---------- P&L (PL-1 to PL-3) ---------- */

export const PNL_LINE: Record<PnlRowsLine, string> = {
  sales: 'Sales',
  refunds: 'Refunds',
  transfer_income: 'Charged to our other companies',
  cogs: 'Cost of the products sold',
  stock_purchases: 'Stock purchases',
  channel_fees: 'Channel fees',
  ad_spend: 'Advertising',
  labels: 'Shipping labels',
  expenses: 'Expenses',
  payroll: 'Payroll',
  transfer_expense: 'Charged by our other companies',
  stock_recharge_income: 'Stock recharged to our other companies',
  stock_recharge_expense: 'Stock recharged by our other companies',
  carrier_invoices: 'Carrier invoices for labels',
  ad_payout_charges: 'Advert charges in payouts',
  ad_invoices: 'Amazon’s invoices for adverts',
};
export const figureKey = (f: Pick<PnlFigure, 'line' | 'channel_account_id' | 'category'>): string =>
  `${f.line}|${f.channel_account_id ?? f.category?.id ?? ''}`;

/* ---------- reports, codes and settings (XP-1, XP-2, FIN-5) ---------- */

export const REPORTS: Array<{ id: FinanceReport; label: string; text: string }> = [
  { id: 'payouts', label: 'Payouts', text: 'What each channel paid, with sales, refunds and fees' },
  { id: 'vat', label: 'VAT', text: 'The settlement line by line, with the rows behind it' },
  { id: 'expenses', label: 'Expenses register', text: 'Every bill, with the name of its file' },
  { id: 'payroll', label: 'Payroll', text: 'Payroll cost by month and employee' },
  { id: 'transfers', label: 'Transfers', text: 'What the companies charged each other' },
  { id: 'profit-and-loss', label: 'Profit and loss', text: 'Income, costs and profit' },
];
export const XERO_LINE: Record<XeroLine, string> = {
  sales: 'Sales',
  refunds: 'Refunds',
  channel_fees: 'Channel fees',
  ad_spend: 'Advertising',
  cogs: 'Cost of goods sold',
  stock: 'Stock',
  labels: 'Shipping labels',
  payroll: 'Payroll cost',
  transfer_income: 'Transfer income',
  transfer_expense: 'Transfer cost',
  vat_output: 'VAT owed',
  vat_input: 'VAT claimed',
  channel_clearing: 'Channel clearing',
  creditors: 'Creditors',
  payroll_clearing: 'Payroll clearing',
  transfer_clearing: 'Transfer clearing',
};
export const VAT_ACCOUNTING: Record<VatAccounting, string> = {
  seller_accounts_for_vat: 'We account for the VAT',
  marketplace_accounts_for_vat: 'The marketplace accounts for the VAT',
};

/* ---------- what a P&L leaves out, and where its income went ---------- */

export interface LeftOut {
  key: string;
  label: string;
  why: string;
  pence: number;
  /** The rows behind it; without one the amount is only an explanation. */
  line?: PnlRowsLine;
}
const WHY_RECHARGE =
  'A stock recharge moves stock between companies. Its cost counts when the items are sold.';
const WHY_ADS = 'What the adverts cost counts already, under Advertising.';
/** Every amount a P&L leaves out, each with where the cost is counted instead. Add a line here. */
export function leftOut(d: ProfitAndLoss): LeftOut[] {
  const lines: LeftOut[] = [
    {
      key: 'stock',
      line: 'stock_purchases',
      label: PNL_LINE.stock_purchases,
      why: 'Their cost counts when the items are sold, under Cost of the products sold.',
      pence: d.stock_purchases_left_out_pence,
    },
    {
      key: 'recharge-income',
      line: 'stock_recharge_income',
      label: PNL_LINE.stock_recharge_income,
      why: WHY_RECHARGE,
      pence: d.stock_recharges_left_out.income_pence,
    },
    {
      key: 'recharge-expense',
      line: 'stock_recharge_expense',
      label: PNL_LINE.stock_recharge_expense,
      why: WHY_RECHARGE,
      pence: d.stock_recharges_left_out.expense_pence,
    },
    {
      key: 'carrier',
      line: 'carrier_invoices',
      label: PNL_LINE.carrier_invoices,
      why: 'The price of each label counts already, under Shipping labels.',
      pence: d.carrier_invoices_left_out_pence,
    },
    {
      key: 'ad-charges',
      line: 'ad_payout_charges',
      label: PNL_LINE.ad_payout_charges,
      why: WHY_ADS,
      pence: d.ad_payout_charges_left_out_pence,
    },
    {
      key: 'ad-invoices',
      line: 'ad_invoices',
      label: PNL_LINE.ad_invoices,
      why: WHY_ADS,
      pence: d.ad_invoices_left_out_pence,
    },
    {
      key: 'transfers',
      label: 'Transfers between your companies',
      why: 'One company’s income is the other’s cost, so combined they are taken out on both sides.',
      pence: d.transfers_removed_pence,
    },
  ];
  return lines.filter((l) => l.pence !== 0);
}

/**
 * The parts of the income, largest cost first and profit last. Null when there is no income, a loss,
 * or a part below zero: a bar cannot show those honestly.
 */
export function whereIncomeWent(
  d: ProfitAndLoss,
): Array<{ label: string; pence: number; profit?: true }> | null {
  if (d.totals.income_pence <= 0 || d.totals.net_profit_pence < 0) return null;
  const by = new Map<string, number>();
  for (const f of [...d.cost_of_sales, ...d.overheads])
    if (f.amount_pence !== null)
      by.set(PNL_LINE[f.line], (by.get(PNL_LINE[f.line]) ?? 0) + f.amount_pence);
  const costs = [...by].filter(([, pence]) => pence !== 0).sort((a, b) => b[1] - a[1]);
  if (costs.some(([, pence]) => pence < 0)) return null;
  // Five shades of grey can be told apart, so with six costs or more the smallest go together.
  const own = costs.length > 5 ? 4 : 5;
  const rest = costs.slice(own).reduce((s, [, pence]) => s + pence, 0);
  return [
    ...costs.slice(0, own).map(([label, pence]) => ({ label, pence })),
    ...(rest > 0 ? [{ label: 'Other costs', pence: rest }] : []),
    ...(d.totals.net_profit_pence > 0
      ? [{ label: 'Net profit', pence: d.totals.net_profit_pence, profit: true as const }]
      : []),
  ];
}

// ---- Filing (VQ-3) -----------------------------------------------------------------------------

export type FilingNews = 'figures' | 'checks' | 'others';
type Filed = Pick<VatSettlement, 'figures' | 'accounts' | 'checks'>;
/**
 * What is new in a settlement that is not the one the admin saw: an amount, a number of the checks,
 * or only which fee types and order lines those count.
 */
export function filingNews(now: Filed, seen: Filed): FilingNews {
  const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
  if (!same(now.figures, seen.figures) || !same(now.accounts, seen.accounts)) return 'figures';
  const keys = Object.keys(now.checks) as Array<keyof Filed['checks']>;
  return keys.some((k) => now.checks[k] !== seen.checks[k]) ? 'checks' : 'others';
}
