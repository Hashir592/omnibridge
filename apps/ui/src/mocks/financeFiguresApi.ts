/**
 * MSW mock of the M17 finance routes (T-1701, T-1702), for the T-0330 screens. It answers as the
 * server does (packages/contract/src/routes/finance-sources.ts and finance-figures.ts): only the
 * user's companies, admin-only writes, 409s for a filed period, a changed version and changed
 * figures. Synthetic data only; the books are in financeFigures.ts.
 */
import { HttpResponse, http } from 'msw/http';
import { addDays, addMonths, todayLondon } from '../lib/dates.ts';
import type {
  ChannelInvoiceVat,
  ChannelVat,
  FeeType,
  FeeTypeDecision,
  FinanceSettings,
  FinanceSource,
  PnlFigure,
  PnlRowsLine,
  Transfer,
  TransferCreate,
  TransferDetail,
  TransferUpdate,
  VatCycle,
  VatFigure,
  VatLine,
  VatPeriod,
  VatSettlement,
  XeroAccounts,
  XeroAccountsUpdate,
  XeroLine,
} from '../routes/finance/figures-api.ts';
import {
  accountOf,
  accounts,
  books,
  countedByMonth,
  cycles,
  fees,
  feeTypes,
  filings,
  invoices,
  lineSums,
  payoutRows,
  payouts,
  resetFigures,
  transfers,
  type BookRow,
} from './financeFigures.ts';
import { mockCosts } from './financeApi.ts';
import { uid } from './ids.ts';
import { ago, DAY, HOUR } from './random.ts';
import { channelOn, currentSession } from './session.ts';

const problem = (status: number, code: string, detail?: string) =>
  HttpResponse.json(
    { type: 'about:blank', title: 'Error', status, code, ...(detail ? { detail } : {}) },
    { status, headers: { 'content-type': 'application/problem+json' } },
  );
const notFound = () => problem(404, 'not_found');
const forbidden = () => problem(403, 'forbidden');
const periodFiled = () =>
  problem(
    409,
    'period_filed',
    'That day is in a VAT period that was filed. A bill in it can still be marked paid or unpaid, get notes and get another file. For anything else, an admin can unlock the period.',
  );
const versionConflict = () =>
  problem(409, 'version_conflict', 'Somebody else changed this first. Load it again.');

const params = (request: Request) => new URL(request.url).searchParams;
const isAdmin = () => currentSession().user.isAdmin;
const mayUse = (companyId: string) => currentSession().companies.some((c) => c.id === companyId);
const now = () => new Date().toISOString();
const me = () => currentSession().user.name;

function paged<T>(rows: T[], p: URLSearchParams) {
  const limit = [20, 50, 100].includes(Number(p.get('limit'))) ? Number(p.get('limit')) : 50;
  const page = Math.max(1, Number(p.get('page') ?? 1) || 1);
  return {
    items: rows.slice((page - 1) * limit, page * limit),
    page,
    limit,
    total: rows.length,
    totalCapped: false,
  };
}
const scoped = <T extends { company_id: string }>(rows: T[], p: URLSearchParams) =>
  rows.filter(
    (x) => mayUse(x.company_id) && (!p.get('company_id') || x.company_id === p.get('company_id')),
  );
const is = (p: URLSearchParams, key: string, value: string | null | undefined) =>
  !p.get(key) || p.get(key) === value;
const within = (p: URLSearchParams, day: string | null) =>
  (!p.get('from') && !p.get('to')) ||
  (day !== null && day >= (p.get('from') ?? '') && day <= (p.get('to') ?? '9999'));
const sumOf = <T>(rows: T[], pick: (r: T) => number) => rows.reduce((s, r) => s + pick(r), 0);
/** A copy without these fields, as a list has fewer than a record. */
function without<T extends object, K extends keyof T>(row: T, ...keys: K[]): Omit<T, K> {
  const copy = { ...row };
  for (const k of keys) Reflect.deleteProperty(copy, k);
  return copy;
}
const csv = (text: string) =>
  new HttpResponse(new Blob([text]), { headers: { 'content-type': 'text/csv' } });

/* ---------- VAT periods ---------- */

const CYCLE_START: Record<Exclude<VatCycle, 'monthly'>, number> = {
  stagger_1: 1,
  stagger_2: 2,
  stagger_3: 3,
};
/** The period of a company's cycle that a day is in. */
function periodAt(cycle: VatCycle, day: string): { from: string; to: string } {
  const first = `${day.slice(0, 7)}-01`;
  const month = Number(day.slice(5, 7));
  const into = cycle === 'monthly' ? 0 : (month - CYCLE_START[cycle] + 12) % 3;
  const from = addMonths(first, -into);
  return { from, to: addDays(addMonths(from, cycle === 'monthly' ? 1 : 3), -1) };
}
const filingKey = (companyId: string, from: string) => `${companyId}|${from}`;
const isFiled = (companyId: string, from: string) =>
  filings.get(filingKey(companyId, from))?.[0]?.action === 'filed';
/** VQ-3: whether a day of a company is in a filed period. */
function dayFiled(companyId: string, day: string): boolean {
  const c = cycles.get(companyId);
  return c !== undefined && isFiled(companyId, periodAt(c.cycle, day).from);
}

const ORDER: VatLine[] = [
  'sales_vat',
  'refunds_vat',
  'transfers_output_vat',
  'reverse_charge_output_vat',
  'expenses_vat',
  'fees_vat',
  'channel_invoices_vat',
  'transfers_input_vat',
  'reverse_charge_input_vat',
  'sales_net_zero',
  'sales_net_no_vat',
  'sales_net_marketplace',
];
const PAYABLE = new Set(ORDER.slice(0, 4));
const CLAIMABLE = new Set(ORDER.slice(4, 9));
const vatAmount = (r: BookRow) => (r.vat_line?.startsWith('sales_net') ? r.net_pence : r.vat_pence);
const vatDay = (r: BookRow) => r.counted_on ?? r.dated_on;

function vatFigures(rows: BookRow[], whole: boolean) {
  const figures = ORDER.flatMap((line) =>
    (line === 'sales_vat' ? [2_000, 500] : [null]).flatMap((rate_bp): VatFigure[] => {
      const of = rows.filter((r) => r.vat_line === line && r.rate_bp === rate_bp);
      return of.length === 0 && !whole
        ? []
        : [
            {
              line,
              rate_bp,
              amount_pence: sumOf(of, vatAmount),
              derived: of.some((r) => r.derived),
            },
          ];
    }),
  );
  const side = (lines: Set<VatLine>) =>
    sumOf(
      figures.filter((f) => lines.has(f.line)),
      (f) => f.amount_pence,
    );
  const payable_pence = side(PAYABLE);
  const claimable_pence = side(CLAIMABLE);
  return {
    figures,
    payable_pence,
    claimable_pence,
    settlement_pence: payable_pence - claimable_pence,
  };
}
const vatRowsOf = (companyId: string, from: string, to: string) =>
  books().filter(
    (r) =>
      r.company_id === companyId && r.vat_line !== null && vatDay(r) >= from && vatDay(r) <= to,
  );

function vatPeriod(companyId: string, from: string, to: string): VatPeriod {
  const last = filings.get(filingKey(companyId, from))?.[0];
  const filed = last?.action === 'filed';
  return {
    company_id: companyId,
    from,
    to,
    due_on: addDays(addMonths(addDays(to, 1), 1), 6),
    state: filed ? 'filed' : to >= todayLondon() ? 'running' : 'open',
    filed_at: filed ? last.at : null,
    filed_by_name: filed ? last.user_name : null,
    settlement_pence: vatFigures(vatRowsOf(companyId, from, to), true).settlement_pence,
  };
}

function periodsOf(companyId: string): VatPeriod[] {
  const { cycle } = cycles.get(companyId) as { cycle: VatCycle };
  const out: VatPeriod[] = [];
  let day = todayLondon();
  for (let i = 0; i < (cycle === 'monthly' ? 12 : 5); i++) {
    const { from, to } = periodAt(cycle, day);
    out.push(vatPeriod(companyId, from, to));
    day = addDays(from, -1);
  }
  return out;
}

/** Stands for the figures: another figure, another key. */
/** As the server's: the figures and what there is to check. */
function keyOf(figures: VatFigure[], checks: VatSettlement['checks']): string {
  let h = 0x811c9dc5;
  let out = '';
  const text = JSON.stringify([figures, checks]);
  while (out.length < 64) {
    for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 0x01000193) >>> 0;
    out += h.toString(16).padStart(8, '0');
  }
  return out;
}

function settlement(companyId: string, from: string, to: string): VatSettlement {
  const rows = vatRowsOf(companyId, from, to);
  const all = vatFigures(rows, true);
  const { cycle } = cycles.get(companyId) as { cycle: VatCycle };
  const own = periodAt(cycle, from);
  const period = own.from === from && own.to === to ? vatPeriod(companyId, from, to) : null;
  const undecided = new Set(
    fees()
      .filter(
        (f) =>
          f.company_id === companyId &&
          f.vat_source === 'undecided' &&
          f.charged_on >= from &&
          f.charged_on <= to,
      )
      .map((f) => f.fee_type.id),
  ).size;
  const checks = {
    undecided_fee_types: undecided,
    provisional_order_lines: period?.state === 'open' && companyId === 'co_1' ? 4 : 0,
    late_rows: rows.filter((r) => r.counted_on !== null).length,
  };
  return {
    company_id: companyId,
    from,
    to,
    ...all,
    period,
    figures_key: keyOf(all.figures, checks),
    from_filing: period?.state === 'filed',
    accounts: accounts
      .filter((a) => a.companyId === companyId && rows.some((r) => r.channel_account_id === a.id))
      .sort((a, b) => a.name.localeCompare(b.name))
      .map((a) => ({
        channel_account_id: a.id,
        ...vatFigures(
          rows.filter((r) => r.channel_account_id === a.id),
          false,
        ),
      })),
    checks,
    history: filings.get(filingKey(companyId, from)) ?? [],
  };
}

/* ---------- P&L ---------- */

const PNL_ORDER: PnlRowsLine[] = [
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
const LEFT_OUT = new Set<string>([
  'stock_recharge_income',
  'stock_recharge_expense',
  'carrier_invoices',
]);

let settings: Omit<FinanceSettings, 'channel_vat'>;
let channelVat: ChannelVat[];
let xeroCodes: Map<string, string>;

/** The rows of a P&L; what the companies charged each other falls out when both are in it. */
function pnlBooks(p: URLSearchParams, from: string, to: string) {
  const ids = currentSession()
    .companies.map((c) => c.id)
    .filter((id) => is(p, 'company_id', id));
  const rows = books().filter(
    (r) =>
      r.pnl_line !== null &&
      ids.includes(r.company_id) &&
      r.dated_on >= from &&
      r.dated_on <= to &&
      channelOn(accountOf(r.channel_account_id)?.channel ?? 'amazon'),
  );
  const both = (r: BookRow) => {
    const t = transfers.find((x) => r.source.kind === 'transfer' && x.id === r.source.id);
    return t !== undefined && ids.includes(t.from_company_id) && ids.includes(t.to_company_id);
  };
  // On the purchases basis a recharge is a transfer like any other (PL-2).
  const line = (r: BookRow): PnlRowsLine | null =>
    settings.cost_basis === 'purchases' && r.pnl_line === 'stock_recharge_income'
      ? 'transfer_income'
      : settings.cost_basis === 'purchases' && r.pnl_line === 'stock_recharge_expense'
        ? 'transfer_expense'
        : r.pnl_line;
  const all = rows.map((r) => ({ ...r, pnl_line: line(r), amount_pence: r.pnl_pence }));
  const removed = (r: (typeof all)[number]) =>
    both(r) && (r.pnl_line === 'transfer_income' || r.pnl_line === 'transfer_expense');
  return {
    ids,
    rows: all.filter((r) => !removed(r)),
    removed: sumOf(
      all.filter((r) => removed(r) && r.pnl_line === 'transfer_income'),
      (r) => r.pnl_pence,
    ),
  };
}

type Figure = Omit<PnlFigure, 'before_pence'>;
function pnlFigures(rows: BookRow[]): Figure[] {
  const other = settings.cost_basis === 'cogs' ? 'stock_purchases' : 'cogs';
  const out = new Map<string, Figure>();
  for (const line of PNL_ORDER)
    if (!['sales', 'refunds', 'expenses', other].includes(line))
      out.set(`${line}|`, {
        line: line as Figure['line'],
        channel_account_id: null,
        category: null,
        amount_pence: line === 'ad_spend' ? null : 0,
      });
  const { expenses } = mockCosts();
  for (const r of rows) {
    const line = r.pnl_line as PnlRowsLine;
    if (line === other || LEFT_OUT.has(line)) continue;
    const account = line === 'sales' || line === 'refunds' ? r.channel_account_id : null;
    const category =
      line === 'expenses'
        ? (expenses.find((e) => e.category.id === r.category_id)?.category ?? null)
        : null;
    const key = `${line}|${account ?? category?.id ?? ''}`;
    const had = out.get(key);
    out.set(key, {
      line: line as Figure['line'],
      channel_account_id: account,
      category,
      amount_pence: (had?.amount_pence ?? 0) + r.pnl_pence,
    });
  }
  const name = (f: Figure) => accountOf(f.channel_account_id)?.name ?? f.category?.name ?? '';
  return [...out.values()].sort(
    (a, b) =>
      PNL_ORDER.indexOf(a.line) - PNL_ORDER.indexOf(b.line) || name(a).localeCompare(name(b)),
  );
}
const INCOME = new Set(['sales', 'refunds', 'transfer_income']);
const OVERHEAD = new Set(['expenses', 'payroll', 'transfer_expense']);
function pnlTotals(figures: Figure[]) {
  const sum = (ok: (line: string) => boolean) =>
    sumOf(
      figures.filter((f) => ok(f.line)),
      (f) => f.amount_pence ?? 0,
    );
  const income_pence = sum((l) => INCOME.has(l));
  const overheads_pence = sum((l) => OVERHEAD.has(l));
  const cost_of_sales_pence = sum((l) => !INCOME.has(l) && !OVERHEAD.has(l));
  const gross_profit_pence = income_pence - cost_of_sales_pence;
  return {
    income_pence,
    cost_of_sales_pence,
    gross_profit_pence,
    overheads_pence,
    net_profit_pence: gross_profit_pence - overheads_pence,
  };
}
/** Whole months before whole months; else as many days. */
function rangeBefore(from: string, to: string) {
  const whole = from.endsWith('-01') && addDays(to, 1).endsWith('-01');
  const end = addDays(from, -1);
  if (!whole) {
    const days = (Date.parse(to) - Date.parse(from)) / DAY;
    return { from: addDays(end, -days), to: end };
  }
  const next = addDays(to, 1);
  const months =
    (Number(next.slice(0, 4)) - Number(from.slice(0, 4))) * 12 +
    Number(next.slice(5, 7)) -
    Number(from.slice(5, 7));
  return { from: addMonths(from, -months), to: end };
}

/** One page of the rows behind a figure, with the figure itself. */
function figureRows(rows: BookRow[], p: URLSearchParams, amount: (r: BookRow) => number) {
  const shown = [...rows].sort((a, b) => b.dated_on.localeCompare(a.dated_on));
  return HttpResponse.json({
    ...paged(
      shown.map((r) => ({
        ...without(r, 'vat_line', 'rate_bp', 'pnl_line', 'pnl_pence', 'category_id'),
        amount_pence: amount(r),
      })),
      p,
    ),
    total_pence: sumOf(rows, amount),
  });
}

/* ---------- transfers ---------- */

const summary = (t: TransferDetail): Transfer =>
  without(t, 'lines', 'vat_groups', 'pdf_versions', 'history');
/** ICT-1: somebody without one of the two companies does not see it. */
const visible = (t: TransferDetail) => mayUse(t.from_company_id) && mayUse(t.to_company_id);
const transferOf = (id: unknown) => transfers.find((t) => t.id === id && visible(t));
const sidesFiled = (t: Pick<Transfer, 'from_company_id' | 'to_company_id'>, day: string) =>
  dayFiled(t.from_company_id, day) || dayFiled(t.to_company_id, day);
let made = 0;
const byRef = new Map<string, string>();

function write(
  t: TransferDetail,
  action: TransferDetail['history'][number]['action'],
  reason: string | null,
  changes: TransferDetail['history'][number]['changes'] = [],
): void {
  t.updated_at = now();
  t.history = [
    { at: t.updated_at, action, version: t.version, user_name: me(), reason, changes },
    ...t.history,
  ];
}

/* ---------- Xero ---------- */

const XERO: XeroLine[] = [
  'sales',
  'refunds',
  'channel_fees',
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
];
const categoriesInUse = () => [
  ...new Map(mockCosts().expenses.map((e) => [e.category.id, e.category])).values(),
];
const xeroOf = (companyId: string): XeroAccounts => ({
  company_id: companyId,
  lines: XERO.map((line) => ({ line, code: xeroCodes.get(`${companyId}|${line}`) ?? null })),
  categories: categoriesInUse()
    .sort((a, b) => a.name.localeCompare(b.name))
    .map((c) => ({
      category_id: c.id,
      name: c.name,
      code: xeroCodes.get(`${companyId}|${c.id}`) ?? null,
    })),
});

export function resetFinanceFigures(): void {
  resetFigures();
  settings = { cost_basis: 'cogs', stock_recharge_suggestions: true, xero_journals: true };
  channelVat = accounts.map((a) => ({
    channel_account_id: a.id,
    company_id: a.companyId,
    accounting: 'seller_accounts_for_vat',
    since: null,
    next: null,
  }));
  xeroCodes = new Map(XERO.map((line, i) => [`co_1|${line}`, String(200 + i * 10)]));
  for (const c of categoriesInUse())
    if (c.name !== 'Other') xeroCodes.set(`co_1|${c.id}`, `4${String(xeroCodes.size)}`);
  // Two filed quarters, one unlocked again and one open (VQ-3).
  const past = (n: number) => {
    let day = todayLondon();
    for (let i = 0; i < n; i++) day = addDays(periodAt('stagger_1', day).from, -1);
    return periodAt('stagger_1', day);
  };
  for (const company of ['co_1', 'co_2', 'co_3'])
    for (const n of [2, 3, 4]) {
      const { from, to } = past(n);
      const settlement_pence = vatFigures(vatRowsOf(company, from, to), true).settlement_pence;
      const filed = {
        at: `${addDays(to, 24)}T10:20:00.000Z`,
        action: 'filed' as const,
        user_name: 'Sam Admin',
        reason: null,
        settlement_pence,
      };
      filings.set(
        filingKey(company, from),
        n === 2 && company === 'co_1'
          ? [
              {
                at: ago(9 * DAY),
                action: 'unlocked',
                user_name: 'Sam Admin',
                reason: 'A supplier invoice for June was missing',
                settlement_pence,
              },
              filed,
            ]
          : [filed],
      );
    }
  // Channel invoices: one that agrees, one that is £4.10 higher, one in a filed period.
  const counted = countedByMonth();
  const month = (back: number) => addMonths(`${todayLondon().slice(0, 7)}-01`, -back).slice(0, 7);
  for (const [back, more] of [
    [1, 0],
    [2, 410],
    [9, 0],
  ] as const) {
    const key = `ca_1|${month(back)}`;
    invoices.set(key, (counted.get(key) ?? 0) + more);
  }
}
resetFinanceFigures();

const SOURCES: Array<[account: string, state: FinanceSource['state'], days: number | null]> = [
  ['ca_1', 'working', 400],
  ['ca_2', 'working', 400],
  ['ca_3', 'reconnect', 400],
  ['ca_5', 'not_ready', null],
  ['ca_6', 'reading_history', null],
];

function feeTypeView(t: FeeType): FeeType {
  const own = fees().filter((f) => f.fee_type.id === t.id && mayUse(f.company_id));
  return {
    ...t,
    fee_count: own.length,
    gross_pence: sumOf(own, (f) => f.gross_pence),
    last_charged_on:
      own
        .map((f) => f.charged_on)
        .sort()
        .at(-1) ?? null,
  };
}

export const financeFigureHandlers = [
  http.get('*/api/finance/sources', ({ request }) => {
    const p = params(request);
    const items = SOURCES.map(([id, state, days]): FinanceSource => {
      const a = accountOf(id) as (typeof accounts)[number];
      return {
        channel_account_id: id,
        company_id: a.companyId,
        provider: a.channel as FinanceSource['provider'],
        state,
        history_from: days === null ? null : addDays(todayLondon(), -days),
        last_read_at: state === 'not_ready' ? null : ago((state === 'reconnect' ? 74 : 2) * HOUR),
      };
    });
    return HttpResponse.json({ items: scoped(items, p) });
  }),

  http.get('*/api/finance/fees', ({ request }) => {
    const p = params(request);
    const rows = scoped(fees(), p)
      .filter(
        (f) =>
          is(p, 'channel_account_id', f.channel_account_id) &&
          is(p, 'fee_type_id', f.fee_type.id) &&
          is(p, 'order_id', f.order?.id) &&
          is(p, 'vat_source', f.vat_source) &&
          within(p, f.charged_on),
      )
      .sort((a, b) => b.charged_on.localeCompare(a.charged_on));
    return HttpResponse.json({
      ...paged(rows, p),
      totals: {
        net_pence: sumOf(rows, (f) => f.net_pence),
        vat_pence: sumOf(rows, (f) => f.vat_pence),
        gross_pence: sumOf(rows, (f) => f.gross_pence),
        reverse_charge_vat_pence: sumOf(rows, (f) => f.reverse_charge_vat_pence),
      },
    });
  }),
  http.get('*/api/finance/fee-types', () =>
    HttpResponse.json({
      items: [...feeTypes]
        .sort(
          (a, b) =>
            Number(a.treatment !== null) - Number(b.treatment !== null) ||
            a.label.localeCompare(b.label),
        )
        .map(feeTypeView),
      undecided: feeTypes.filter((t) => t.treatment === null).length,
    }),
  ),
  http.put('*/api/finance/fee-types/:id', async ({ params: path, request }) => {
    if (!isAdmin()) return forbidden();
    const t = feeTypes.find((x) => x.id === path.id);
    if (!t) return notFound();
    const b = (await request.json()) as FeeTypeDecision;
    t.treatment = b.treatment;
    t.amount_includes_vat = 'amount_includes_vat' in b ? b.amount_includes_vat : null;
    t.decided_by = 'admin';
    t.decided_at = now();
    return HttpResponse.json(feeTypeView(t));
  }),

  http.get('*/api/finance/channel-invoices', ({ request }) => {
    const p = params(request);
    const rows = [...countedByMonth()]
      .map(([key, counted]): ChannelInvoiceVat => {
        const [account, month] = key.split('|') as [string, string];
        const company_id = accountOf(account)?.companyId ?? '';
        const entered = invoices.get(key) ?? null;
        return {
          channel_account_id: account,
          company_id,
          month,
          counted_vat_pence: counted,
          invoice_vat_pence: entered,
          difference_pence: entered === null ? null : entered - counted,
          filed: dayFiled(company_id, `${month}-01`),
        };
      })
      .filter((r) => is(p, 'channel_account_id', r.channel_account_id))
      .sort(
        (a, b) =>
          b.month.localeCompare(a.month) ||
          a.channel_account_id.localeCompare(b.channel_account_id),
      );
    return HttpResponse.json(paged(scoped(rows, p), p));
  }),
  http.put('*/api/finance/channel-invoices/:account/:month', async ({ params: path, request }) => {
    if (!isAdmin()) return forbidden();
    const account = accountOf(String(path.account));
    const month = String(path.month);
    if (!account || !mayUse(account.companyId)) return notFound();
    if (dayFiled(account.companyId, `${month}-01`)) return periodFiled();
    const { invoice_vat_pence: pence } = (await request.json()) as {
      invoice_vat_pence: number | null;
    };
    const key = `${account.id}|${month}`;
    if (pence === null) invoices.delete(key);
    else invoices.set(key, pence);
    const counted = countedByMonth().get(key) ?? 0;
    return HttpResponse.json({
      channel_account_id: account.id,
      company_id: account.companyId,
      month,
      counted_vat_pence: counted,
      invoice_vat_pence: pence,
      difference_pence: pence === null ? null : pence - counted,
      filed: false,
    } satisfies ChannelInvoiceVat);
  }),

  http.get('*/api/finance/payouts', ({ request }) => {
    const p = params(request);
    const rows = scoped(payouts, p)
      .filter((x) => is(p, 'channel_account_id', x.channel_account_id) && within(p, x.paid_on))
      .sort((a, b) => (b.paid_on ?? '9999').localeCompare(a.paid_on ?? '9999'));
    const total = (
      k:
        | 'gross_sales_pence'
        | 'refunds_pence'
        | 'fees_pence'
        | 'fee_vat_pence'
        | 'reserves_pence'
        | 'other_pence'
        | 'unexplained_pence'
        | 'net_paid_pence',
    ) => sumOf(rows, (x) => x[k]);
    return HttpResponse.json({
      ...paged(rows, p),
      totals: {
        gross_sales_pence: total('gross_sales_pence'),
        refunds_pence: total('refunds_pence'),
        fees_pence: total('fees_pence'),
        fee_vat_pence: total('fee_vat_pence'),
        reserves_pence: total('reserves_pence'),
        other_pence: total('other_pence'),
        unexplained_pence: total('unexplained_pence'),
        net_paid_pence: total('net_paid_pence'),
      },
    });
  }),
  http.get('*/api/finance/payouts/:id', ({ params: path, request }) => {
    const p = params(request);
    const payout = payouts.find((x) => x.id === path.id && mayUse(x.company_id));
    if (!payout) return notFound();
    return HttpResponse.json({
      payout,
      rows: paged(
        payoutRows(payout).filter((r) => is(p, 'kind', r.kind)),
        p,
      ),
    });
  }),

  http.get('*/api/finance/transfers', ({ request }) => {
    const p = params(request);
    const seen = transfers.filter(visible);
    const rows = seen
      .filter(
        (t) =>
          (!p.get('company_id') ||
            [t.from_company_id, t.to_company_id].includes(p.get('company_id') ?? '')) &&
          (p.get('state')
            ? t.state === p.get('state')
            : t.state === 'draft' || t.state === 'posted') &&
          is(p, 'type', t.type) &&
          within(p, t.transfer_date),
      )
      .sort((a, b) => b.transfer_date.localeCompare(a.transfer_date));
    return HttpResponse.json({
      ...paged(rows.map(summary), p),
      drafts: seen.filter((t) => t.state === 'draft').length,
    });
  }),
  http.post('*/api/finance/transfers', async ({ request }) => {
    const b = (await request.json()) as TransferCreate;
    const again = transferOf(byRef.get(b.client_ref));
    if (again) return HttpResponse.json(again, { status: 201 });
    if (!mayUse(b.from_company_id) || !mayUse(b.to_company_id)) return notFound();
    if (sidesFiled(b, b.transfer_date)) return periodFiled();
    const { client_ref, ...rest } = b;
    const at = now();
    const t: TransferDetail = {
      id: uid(`transfer_new_${String(++made)}`),
      reference: `ICT-2026-${String(7 + made).padStart(4, '0')}`,
      state: 'posted',
      ...rest,
      ...lineSums(b.lines),
      version: 1,
      created_at: at,
      updated_at: at,
      pdf_versions: [{ version: 1, created_at: at }],
      history: [],
    };
    write(t, 'created', null);
    byRef.set(client_ref, t.id);
    transfers.unshift(t);
    return HttpResponse.json(t, { status: 201 });
  }),
  http.get('*/api/finance/transfers/:id', ({ params: path }) => {
    const t = transferOf(path.id);
    return t ? HttpResponse.json(t) : notFound();
  }),
  http.patch('*/api/finance/transfers/:id', async ({ params: path, request }) => {
    if (!isAdmin()) return forbidden();
    const t = transferOf(path.id);
    if (!t) return notFound();
    const { expected_version, reason, ...patch } = (await request.json()) as TransferUpdate;
    if (expected_version !== t.version) return versionConflict();
    if (sidesFiled(t, t.transfer_date) || sidesFiled(t, patch.transfer_date ?? t.transfer_date))
      return periodFiled();
    const before = { ...t };
    Object.assign(t, patch, lineSums(patch.lines ?? t.lines));
    t.version += 1;
    if (t.state === 'posted')
      t.pdf_versions = [{ version: t.version, created_at: now() }, ...t.pdf_versions];
    const changes = (['type', 'transfer_date', 'description', 'net_pence'] as const).flatMap(
      (field) =>
        before[field] === t[field]
          ? []
          : [{ field, before: String(before[field]), after: String(t[field]) }],
    );
    write(t, 'edited', reason, changes);
    return HttpResponse.json(t);
  }),
  http.post('*/api/finance/transfers/:id/delete', async ({ params: path, request }) => {
    if (!isAdmin()) return forbidden();
    const t = transferOf(path.id);
    if (!t) return notFound();
    const b = (await request.json()) as { expected_version: number; reason: string };
    if (b.expected_version !== t.version) return versionConflict();
    if (sidesFiled(t, t.transfer_date)) return periodFiled();
    t.state = 'deleted';
    t.version += 1;
    write(t, 'deleted', b.reason);
    return HttpResponse.json(t);
  }),
  http.post('*/api/finance/transfers/:id/decision', async ({ params: path, request }) => {
    if (!isAdmin()) return forbidden();
    const t = transferOf(path.id);
    if (!t || t.state !== 'draft') return notFound();
    const b = (await request.json()) as { expected_version: number; decision: string };
    if (b.expected_version !== t.version) return versionConflict();
    if (b.decision === 'confirm') {
      if (sidesFiled(t, t.transfer_date)) return periodFiled();
      t.state = 'posted';
      t.reference = `ICT-2026-${String(7 + ++made).padStart(4, '0')}`;
      t.pdf_versions = [{ version: t.version, created_at: now() }];
      write(t, 'confirmed', null);
    } else {
      t.state = 'dismissed';
      write(t, 'dismissed', null);
    }
    return HttpResponse.json(t);
  }),
  http.get('*/api/finance/transfers/:id/pdf/:version', ({ params: path }) =>
    transferOf(path.id)?.pdf_versions.some((v) => v.version === Number(path.version))
      ? new HttpResponse(new Blob(['%PDF-1.4 synthetic']), {
          headers: { 'content-type': 'application/pdf' },
        })
      : notFound(),
  ),

  http.get('*/api/finance/vat/companies/:id/periods', ({ params: path }) => {
    const id = String(path.id);
    const c = cycles.get(id);
    if (!c || !mayUse(id)) return notFound();
    return HttpResponse.json({
      company_id: id,
      cycle: c.cycle,
      cycle_confirmed: c.confirmed,
      vat_number: id === 'co_3' ? null : `GB${id === 'co_1' ? '100400010' : '137491113'}`,
      items: periodsOf(id),
    });
  }),
  http.put('*/api/finance/vat/companies/:id/cycle', async ({ params: path, request }) => {
    if (!isAdmin()) return forbidden();
    const id = String(path.id);
    if (!mayUse(id) || !cycles.has(id)) return notFound();
    const last = periodsOf(id).find((x) => x.state === 'filed');
    const { cycle } = (await request.json()) as { cycle: VatCycle };
    cycles.set(id, { cycle, confirmed: true });
    return HttpResponse.json({
      cycle,
      cycle_confirmed: true,
      applies_from: last ? addDays(last.to, 1) : periodAt(cycle, todayLondon()).from,
    });
  }),
  http.get('*/api/finance/vat/companies/:id/settlement', ({ params: path, request }) => {
    const id = String(path.id);
    const p = params(request);
    if (!mayUse(id)) return notFound();
    return HttpResponse.json(settlement(id, p.get('from') ?? '', p.get('to') ?? ''));
  }),
  http.get('*/api/finance/vat/companies/:id/rows', ({ params: path, request }) => {
    const id = String(path.id);
    const p = params(request);
    if (!mayUse(id)) return notFound();
    return figureRows(
      vatRowsOf(id, p.get('from') ?? '', p.get('to') ?? '').filter(
        (r) =>
          r.vat_line === p.get('line') &&
          is(p, 'rate_bp', r.rate_bp === null ? null : String(r.rate_bp)) &&
          is(p, 'channel_account_id', r.channel_account_id),
      ),
      p,
      vatAmount,
    );
  }),
  http.post('*/api/finance/vat/companies/:id/file', async ({ params: path, request }) => {
    if (!isAdmin()) return forbidden();
    const id = String(path.id);
    if (!mayUse(id)) return notFound();
    const b = (await request.json()) as { from: string; to: string; figures_key: string };
    const s = settlement(id, b.from, b.to);
    if (s.period?.state !== 'open')
      return problem(409, 'conflict', 'This period is not over yet, or it is filed already.');
    if (s.figures_key !== b.figures_key)
      return problem(
        409,
        'figures_changed',
        'The figures changed since you looked. Check the new ones first.',
      );
    filings.set(filingKey(id, b.from), [
      {
        at: now(),
        action: 'filed',
        user_name: me(),
        reason: null,
        settlement_pence: s.settlement_pence,
      },
      ...s.history,
    ]);
    return HttpResponse.json(settlement(id, b.from, b.to));
  }),
  http.post('*/api/finance/vat/companies/:id/unlock', async ({ params: path, request }) => {
    if (!isAdmin()) return forbidden();
    const id = String(path.id);
    if (!mayUse(id)) return notFound();
    const b = (await request.json()) as { from: string; to: string; reason: string };
    const s = settlement(id, b.from, b.to);
    if (s.period?.state !== 'filed') return problem(409, 'conflict', 'This period is not filed.');
    filings.set(filingKey(id, b.from), [
      {
        at: now(),
        action: 'unlocked',
        user_name: me(),
        reason: b.reason,
        settlement_pence: s.settlement_pence,
      },
      ...s.history,
    ]);
    return HttpResponse.json(settlement(id, b.from, b.to));
  }),

  http.get('*/api/finance/profit-and-loss', ({ request }) => {
    const p = params(request);
    const from = p.get('from') ?? '';
    const to = p.get('to') ?? '';
    const { ids, rows, removed } = pnlBooks(p, from, to);
    const figures = pnlFigures(rows);
    const before = p.get('compare') === 'true' ? rangeBefore(from, to) : null;
    const old = before ? pnlFigures(pnlBooks(p, before.from, before.to).rows) : null;
    const key = (f: Figure) => `${f.line}|${f.channel_account_id ?? f.category?.id ?? ''}`;
    const all = [
      ...figures,
      ...(old ?? [])
        .filter((o) => !figures.some((f) => key(f) === key(o)))
        .map((o) => ({ ...o, amount_pence: 0 })),
    ].sort((a, b) => PNL_ORDER.indexOf(a.line) - PNL_ORDER.indexOf(b.line));
    const side = (ok: (line: string) => boolean): PnlFigure[] =>
      all
        .filter((f) => ok(f.line))
        .map((f) => ({
          ...f,
          before_pence:
            old === null || f.line === 'ad_spend'
              ? null
              : (old.find((o) => key(o) === key(f))?.amount_pence ?? 0),
        }));
    const left = (line: PnlRowsLine) =>
      sumOf(
        rows.filter((r) => r.pnl_line === line),
        (r) => r.pnl_pence,
      );
    const cogs = settings.cost_basis === 'cogs';
    return HttpResponse.json({
      company_ids: ids,
      basis: settings.cost_basis,
      from,
      to,
      before,
      income: side((l) => INCOME.has(l)),
      cost_of_sales: side((l) => !INCOME.has(l) && !OVERHEAD.has(l)),
      overheads: side((l) => OVERHEAD.has(l)),
      totals: pnlTotals(figures),
      totals_before: old && pnlTotals(old),
      transfers_removed_pence: removed,
      stock_purchases_left_out_pence: cogs ? left('stock_purchases') : 0,
      stock_recharges_left_out: {
        income_pence: left('stock_recharge_income'),
        expense_pence: left('stock_recharge_expense'),
      },
      carrier_invoices_left_out_pence: left('carrier_invoices'),
      ad_payout_charges_left_out_pence: 0,
      ad_invoices_left_out_pence: 0,
      lines_without_cogs: cogs && rows.length > 0 && ids.includes('co_1') ? 3 : 0,
      lines_with_provisional_vat: rows.length > 0 && ids.includes('co_1') ? 4 : 0,
    });
  }),
  http.get('*/api/finance/profit-and-loss/rows', ({ request }) => {
    const p = params(request);
    const { rows } = pnlBooks(p, p.get('from') ?? '', p.get('to') ?? '');
    return figureRows(
      rows.filter(
        (r) =>
          r.pnl_line === p.get('line') &&
          is(p, 'channel_account_id', r.channel_account_id) &&
          is(p, 'category_id', r.category_id),
      ),
      p,
      (r) => r.pnl_pence,
    );
  }),

  http.get('*/api/finance/reports/:report', ({ params: path, request }) => {
    const p = params(request);
    return csv(
      `report,from,to\n${String(path.report)},${p.get('from') ?? ''},${p.get('to') ?? ''}\n`,
    );
  }),
  http.get('*/api/finance/expense-attachments', ({ request }) => {
    const p = params(request);
    const files = scoped(mockCosts().expenses, p).filter(
      (e) => within(p, e.invoice_date) && e.attachments.some((a) => a.state === 'clean'),
    );
    return files.length === 0
      ? notFound()
      : new HttpResponse(new Blob(['PK synthetic']), {
          headers: { 'content-type': 'application/zip' },
        });
  }),
  http.get('*/api/finance/xero/companies/:id/accounts', ({ params: path }) =>
    mayUse(String(path.id)) ? HttpResponse.json(xeroOf(String(path.id))) : notFound(),
  ),
  http.patch('*/api/finance/xero/companies/:id/accounts', async ({ params: path, request }) => {
    const id = String(path.id);
    if (!isAdmin()) return forbidden();
    if (!mayUse(id)) return notFound();
    const b = (await request.json()) as XeroAccountsUpdate;
    const set = (key: string, code: string | null) =>
      code === null ? xeroCodes.delete(`${id}|${key}`) : xeroCodes.set(`${id}|${key}`, code);
    for (const l of b.lines ?? []) set(l.line, l.code);
    for (const c of b.categories ?? []) set(c.category_id, c.code);
    return HttpResponse.json(xeroOf(id));
  }),
  http.get('*/api/finance/xero/companies/:id/journals', ({ params: path }) => {
    const id = String(path.id);
    if (!mayUse(id)) return notFound();
    if (!settings.xero_journals)
      return problem(409, 'conflict', 'Xero journals are off in the finance settings.');
    const x = xeroOf(id);
    const missing = [
      ...x.lines.filter((l) => l.code === null).map((l) => l.line),
      ...x.categories.filter((c) => c.code === null).map((c) => c.name),
    ];
    return missing.length > 0
      ? problem(422, 'account_codes_missing', `Set the account code for: ${missing.join(', ')}.`)
      : csv('*Narration,*Date\n');
  }),

  http.get('*/api/finance/settings', () =>
    HttpResponse.json({
      ...settings,
      channel_vat: channelVat.filter((c) => mayUse(c.company_id)),
    }),
  ),
  http.patch('*/api/finance/settings', async ({ request }) => {
    if (!isAdmin()) return forbidden();
    settings = { ...settings, ...((await request.json()) as Partial<typeof settings>) };
    return HttpResponse.json({ ...settings, channel_vat: channelVat });
  }),
  http.put('*/api/finance/settings/channel-vat/:id', async ({ params: path, request }) => {
    if (!isAdmin()) return forbidden();
    const c = channelVat.find((x) => x.channel_account_id === path.id && mayUse(x.company_id));
    if (!c) return notFound();
    const b = (await request.json()) as { accounting: ChannelVat['accounting']; from: string };
    if (dayFiled(c.company_id, b.from)) return periodFiled();
    if (b.from > todayLondon()) c.next = b;
    else Object.assign(c, { accounting: b.accounting, since: b.from, next: null });
    return HttpResponse.json(c);
  }),
];
