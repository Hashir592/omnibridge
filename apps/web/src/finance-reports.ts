import {
  formatPounds,
  pence,
  PNL_COST_LINES,
  PNL_INCOME_LINES,
  PNL_OVERHEAD_LINES,
  toCsv,
  VAT_CLAIMABLE_LINES,
  VAT_PAYABLE_LINES,
  type Journal,
  type JournalAccount,
  type PnlLine,
  type SettlementLine,
  type XeroLine,
} from '@omnibridge/core';
import type {
  ExpenseFileRow,
  ExpenseRow,
  PayoutRow,
  PayrollRow,
  ProfitAndLoss,
  RegisterRow,
  VatPeriodFigures,
  XeroJournals,
} from '@omnibridge/db';
import { UTF8_BOM } from './audit-csv.ts';
import { day, TYPE_LABEL, VAT_LABEL } from './transfer-pdf.ts';

/*
 * The accountant's files (T-1702, XP-1, XP-2): what the lists and the settlement hold, as CSV.
 * Dates are DD/MM/YYYY and money is pounds with two decimals, so a spreadsheet reads both.
 */

export interface Names {
  company: (id: string) => string;
  account: (id: string) => { name: string; provider: string };
}

type Row = readonly string[];
export interface Table {
  header: Row;
  rows: Row[];
}

const money = (value: bigint) => formatPounds(pence(value));
const date = (d: string | null) => (d === null ? '' : day(d));
const rate = (bp: number | null) => (bp === null ? '' : `${String(bp / 100)}%`);

export const csv = ({ header, rows }: Table): Buffer =>
  Buffer.from(UTF8_BOM + toCsv(header, rows), 'utf8');

export function payoutTable(payouts: readonly PayoutRow[], names: Names): Table {
  return {
    header: [
      'payout_id',
      'company',
      'channel',
      'channel_account',
      'period_from',
      'period_to',
      'gross_sales',
      'refunds',
      'fees',
      'fee_vat_included',
      'reserves',
      'other',
      'unexplained',
      'net_paid',
      'date_paid',
    ],
    rows: payouts.map((p) => {
      const { name, provider } = names.account(p.channelAccountId);
      return [
        p.payoutRef,
        names.company(p.companyId),
        provider,
        name,
        date(p.periodFrom),
        date(p.periodTo),
        ...[p.grossSales, p.refunds, p.fees, p.feeVat].map(money),
        ...[p.reserves, p.other, p.unexplained, p.net].map(money),
        date(p.paidOn),
      ];
    }),
  };
}

const VAT_TEXT: Record<SettlementLine, string> = {
  sales_vat: 'VAT on sales',
  refunds_vat: 'VAT on refunds',
  transfers_output_vat: 'VAT on transfers to other companies',
  reverse_charge_output_vat: 'Reverse charge on channel fees (owed)',
  expenses_vat: 'VAT on expenses',
  fees_vat: 'VAT on channel fees',
  channel_invoices_vat: 'Difference to the channels’ VAT invoices',
  transfers_input_vat: 'VAT on transfers from other companies',
  reverse_charge_input_vat: 'Reverse charge on channel fees (claimed)',
  sales_net_zero: 'Net sales at 0%',
  sales_net_no_vat: 'Net sales without VAT',
  sales_net_marketplace: 'Net sales where the marketplace accounts for the VAT',
};
const has = (lines: readonly string[], line: string) => lines.includes(line);

/** XP-1 (2): every line of the settlement, and its three sums, for each period. */
export function vatTable(periods: readonly VatPeriodFigures[]): Table {
  return {
    header: [
      'company',
      'period_from',
      'period_to',
      'figures_from',
      'figures_to',
      'status',
      'section',
      'line',
      'vat_rate',
      'amount',
    ],
    rows: periods.flatMap((p) => {
      const head = [
        p.companyName,
        date(p.period.from),
        date(p.period.to),
        date(p.counted.from),
        date(p.counted.to),
        { running: 'Not over yet', open: 'Not filed', filed: 'Filed' }[p.state],
      ];
      return [
        ...p.figures.map((f) => [
          ...head,
          has(VAT_PAYABLE_LINES, f.line)
            ? 'Owed'
            : has(VAT_CLAIMABLE_LINES, f.line)
              ? 'Claimed'
              : 'For information',
          VAT_TEXT[f.line],
          rate(f.rateBp),
          money(f.amount),
        ]),
        [...head, 'Total', 'VAT owed', '', money(p.payable)],
        [...head, 'Total', 'VAT claimed', '', money(p.claimable)],
        [...head, 'Total', 'To pay (negative: repaid by HMRC)', '', money(p.settlement)],
      ];
    }),
  };
}

const EXTENSION: Record<ExpenseFileRow['contentType'], string> = {
  'application/pdf': 'pdf',
  'image/png': 'png',
  'image/jpeg': 'jpg',
};

/** The name of a file in the ZIP: day, supplier, and the end of its ID, so no two are the same. */
export function attachmentName(f: ExpenseFileRow): string {
  const supplier = f.supplier
    .normalize('NFKD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .slice(0, 40)
    .replace(/^-|-$/g, '');
  const name = supplier === '' ? 'supplier' : supplier;
  return `${f.invoiceDate}_${name}_${f.id.slice(-12)}.${EXTENSION[f.contentType]}`;
}

/** XP-1 (3). Notes are free text, so they stay in OmniBridge. */
export function expenseTable(
  expenses: readonly ExpenseRow[],
  files: readonly ExpenseFileRow[],
  names: Names,
): Table {
  const byExpense = Map.groupBy(files, (f) => f.expenseId);
  return {
    header: [
      'company',
      'supplier',
      'supplier_vat_number',
      'category',
      'invoice_date',
      'due_date',
      'invoice_number',
      'net',
      'vat_rate',
      'vat',
      'total',
      'status',
      'paid_date',
      'attachments',
    ],
    rows: expenses.map((e) => [
      names.company(e.companyId),
      e.supplier.name,
      e.supplierVatNumber ?? '',
      e.category.name,
      date(e.invoiceDate),
      date(e.dueDate),
      e.invoiceNumber ?? '',
      money(e.net),
      rate(e.vatRateBp),
      money(e.vat),
      money(e.gross),
      e.status === 'paid' ? 'Paid' : 'Unpaid',
      date(e.paidDate),
      (byExpense.get(e.id) ?? []).map(attachmentName).join(' '),
    ]),
  };
}

/** XP-1 (4): one row per employee and month, then the company's total for the month. */
export function payrollTable(records: readonly PayrollRow[], names: Names): Table {
  const month = (m: string) => m.split('-').reverse().join('/');
  const groups = Map.groupBy(records, (r) => `${r.month} ${r.companyId}`);
  const sum = (rows: readonly PayrollRow[], of: (r: PayrollRow) => bigint) =>
    money(rows.reduce((total, r) => total + of(r), 0n));
  return {
    header: [
      'company',
      'month',
      'employee_reference',
      'employee',
      'payment_date',
      'total_cost',
      'net_paid',
      'provider_reference',
    ],
    rows: [...groups]
      .sort(([a], [b]) => (a < b ? -1 : 1))
      .flatMap(([, rows]) => {
        const [first] = rows;
        if (first === undefined) return [];
        const head = [names.company(first.companyId), month(first.month)];
        return [
          ...rows.map((r) => [
            ...head,
            r.employee.reference,
            r.employee.name,
            date(r.paymentDate),
            money(r.totalCost),
            money(r.netPaid),
            r.providerReference ?? '',
          ]),
          [
            ...head,
            '',
            'Total',
            '',
            sum(rows, (r) => r.totalCost),
            sum(rows, (r) => r.netPaid),
            '',
          ],
        ];
      }),
  };
}

const HIDDEN = 'Another company';

/**
 * XP-1 (5): a row per line. VAT is rounded once per transfer (FIN-1), so the transfer's own sums
 * are on its first row only and the column still adds up.
 */
export function transferTable(transfers: readonly RegisterRow[], names: Names): Table {
  const company = (id: string | null) => (id === null ? HIDDEN : names.company(id));
  return {
    header: [
      'reference',
      'date',
      'type',
      'from_company',
      'to_company',
      'description',
      'line',
      'line_net',
      'line_vat_treatment',
      'transfer_net',
      'transfer_vat',
      'transfer_total',
      'times_edited',
    ],
    rows: transfers.flatMap((t) =>
      (t.lines ?? [null]).map((line, i) => [
        t.reference,
        date(t.date),
        TYPE_LABEL[t.type],
        company(t.fromCompanyId),
        company(t.toCompanyId),
        t.description ?? '',
        line?.description ?? '',
        line === null ? '' : money(line.net),
        line === null ? '' : VAT_LABEL[line.vat],
        ...(i === 0 ? [t.net, t.vat, t.net + t.vat].map(money) : ['', '', '']),
        t.edits === null ? '' : String(t.edits),
      ]),
    ),
  };
}

const PNL_TEXT: Record<PnlLine, string> = {
  sales: 'Sales',
  refunds: 'Refunds',
  transfer_income: 'Transfers to other companies',
  cogs: 'Cost of goods sold',
  stock_purchases: 'Stock purchases',
  channel_fees: 'Channel fees',
  ad_spend: 'Advertising',
  labels: 'Shipping labels',
  expenses: 'Expenses',
  payroll: 'Payroll',
  transfer_expense: 'Transfers from other companies',
};

/**
 * XP-1 (6): the P&L as the page shows it, and under it what it leaves out (PL-2) and how many order
 * lines stand at a provisional VAT rate (PRF-5), if any.
 */
export function pnlTable(pnl: ProfitAndLoss, names: Names): Table {
  const section = (title: string, lines: readonly string[]) =>
    pnl.figures
      .filter((f) => lines.includes(f.line))
      .map((f) => [
        title,
        PNL_TEXT[f.line],
        f.channelAccountId === null
          ? (f.category?.name ?? '')
          : names.account(f.channelAccountId).name,
        f.amount === null ? 'Not connected' : money(f.amount),
      ]);
  const total = (title: string, amount: bigint) => ['Total', title, '', money(amount)];
  const t = pnl.totals;
  const leftOut: [string, bigint][] = [
    ['Stock purchases', pnl.stockPurchasesLeftOut],
    ['Stock recharges to other companies', pnl.stockRechargesLeftOut.income],
    ['Stock recharges from other companies', pnl.stockRechargesLeftOut.expense],
    ['Carrier invoices for labels', pnl.carrierInvoicesLeftOut],
    ['Advert charges in payouts', pnl.adPayoutChargesLeftOut],
    ['Amazon’s invoices for adverts', pnl.adInvoicesLeftOut],
  ];
  return {
    header: ['section', 'line', 'detail', 'amount'],
    rows: [
      ...section('Income', PNL_INCOME_LINES),
      total('Income', t.income),
      ...section('Cost of sales', PNL_COST_LINES),
      total('Cost of sales', t.costOfSales),
      total('Gross profit', t.grossProfit),
      ...section('Overheads', PNL_OVERHEAD_LINES),
      total('Overheads', t.overheads),
      total('Net profit', t.netProfit),
      ...leftOut.flatMap(([what, amount]) =>
        amount === 0n ? [] : [['Left out', what, '', money(amount)]],
      ),
      ...(pnl.linesWithProvisionalVat === 0
        ? []
        : [
            [
              'Check',
              'Order lines at a provisional VAT rate',
              String(pnl.linesWithProvisionalVat),
              '',
            ],
          ]),
    ],
  };
}

const XERO_TEXT: Record<XeroLine, string> = {
  ...PNL_TEXT,
  stock: 'Stock',
  vat_output: 'VAT on sales',
  vat_input: 'VAT on purchases',
  channel_clearing: 'Channel clearing',
  creditors: 'Creditors',
  payroll_clearing: 'Payroll clearing',
  transfer_clearing: 'Transfer clearing',
};

/**
 * XP-2: Xero's own import file for manual journals. The VAT is on its own account lines, so every
 * line is "No VAT" and Xero adds none. Names the accounts in use without a code instead.
 */
export function xeroTable({
  company,
  journals,
  codes,
}: XeroJournals): Table | { missing: string[] } {
  const lineCodes = new Map(codes.lines.map((l) => [l.line, l.code]));
  const categoryCodes = new Map(codes.categories.map((c) => [c.id, c.code]));
  const code = (a: JournalAccount) =>
    (a.kind === 'line' ? lineCodes.get(a.line) : categoryCodes.get(a.id)) ?? null;
  const missing = new Set<string>();
  const narration = (j: Journal) =>
    `${j.subject} ${j.date.slice(5, 7)}/${j.date.slice(0, 4)}, ${company}`;
  const rows = journals.flatMap((j) =>
    j.lines.map((l) => {
      const accountCode = code(l.account);
      if (accountCode === null)
        missing.add(l.account.kind === 'line' ? XERO_TEXT[l.account.line] : l.account.name);
      return [
        narration(j),
        day(j.date),
        l.description,
        accountCode ?? '',
        'No VAT',
        money(l.amount),
      ];
    }),
  );
  if (missing.size > 0) return { missing: [...missing] };
  return {
    header: [
      '*Narration',
      '*Date',
      'Description',
      '*AccountCode',
      '*TaxRate',
      '*Amount',
      'TrackingName1',
      'TrackingOption1',
      'TrackingName2',
      'TrackingOption2',
    ],
    rows: rows.map((r) => [...r, '', '', '', '']),
  };
}
