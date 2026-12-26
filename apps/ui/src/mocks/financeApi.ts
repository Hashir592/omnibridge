/**
 * MSW mock of the M16 finance routes (T-1601), for the T-0322 screens. It follows the contract in
 * packages/contract/src/routes/finance.ts and answers as the server does (ADR-102): company-scoped
 * lists, the typed reason of EXP-4, files readable only once scanned, all-or-nothing imports, and
 * bank details for admins only. Synthetic data only.
 */
import { IMPORT_COLUMNS, IMPORT_MAX_ROWS, type components } from '@omnibridge/contract/client';
import { HttpResponse, http } from 'msw/http';
import type {
  Employee,
  EmployeeCreate,
  EmployeeUpdate,
  Expense,
  ExpenseAttachment,
  ExpenseCategory,
  ExpenseCreate,
  ExpenseDetail,
  ExpenseImportInput,
  ExpenseImportPreview,
  ExpenseImportRow,
  ExpenseMoney,
  ExpenseUpdate,
  FinanceHistoryEntry,
  PayrollRecord,
  PayrollRecordCreate,
  PayrollRecordUpdate,
  RecurringExpense,
  RecurringExpenseCreate,
  RecurringExpenseUpdate,
  Supplier,
  SupplierBankDetails,
} from '../auth/api.ts';
import { addDays, addMonths, todayLondon } from '../lib/dates.ts';
import { calculatedVat, nameKey, poundsToPence, sums } from '../routes/finance/rules.ts';
import { parseRate } from '../routes/catalogue/rules.ts';
import { companies } from './data.ts';
import { uid } from './ids.ts';
import { DAY, ago, rng } from './random.ts';
import { currentSession } from './session.ts';

type NamedChoice = components['schemas']['NamedRefChoice'];
type StoredExpense = Omit<Expense, 'attachment_count' | 'overdue'> & {
  attachments: ExpenseAttachment[];
  history: FinanceHistoryEntry[];
};

/** EXP-4: where costs go by default; the same company as the /companies mock. */
const PURCHASING = 'co_1';

let seq = 0;
const newId = (kind: string) => uid(`finance_${kind}_new_${String(++seq)}`);
const now = () => new Date().toISOString();

let categories: ExpenseCategory[] = [];
let suppliers: Supplier[] = [];
let bank = new Map<string, SupplierBankDetails>();
let expenses: StoredExpense[] = [];
let recurring: RecurringExpense[] = [];
let employees: Employee[] = [];
let payroll: PayrollRecord[] = [];

const CATEGORIES = [
  'Stock purchases',
  'Rent',
  'Utilities',
  'Packaging & consumables',
  'Postage & carriage',
  'Software & subscriptions',
  'Professional fees',
  'Other',
];
const SUPPLIERS: Array<[name: string, category: string, rateBp: number]> = [
  ['Brightwell Ltd', 'Stock purchases', 2000],
  ['Calder & Finch', 'Stock purchases', 2000],
  ['Otterly Imports', 'Stock purchases', 0],
  ['Unit 4 Lettings', 'Rent', 2000],
  ['Northgrid Energy', 'Utilities', 500],
  ['BoxRight Packaging', 'Packaging & consumables', 2000],
  ['Parcel Hub Supplies', 'Postage & carriage', 2000],
  ['Ledgerly', 'Software & subscriptions', 2000],
  ['Shelfware Cloud', 'Software & subscriptions', 2000],
  ['Ashby & Co Accountants', 'Professional fees', 2000],
  ['City Print Shop', 'Other', 2000],
];

const named = (x: { id: string; name: string }) => ({ id: x.id, name: x.name });
const money = (m: ExpenseMoney) => {
  const s = sums(m.basis, m.amount_pence, m.vat_rate_bp, m.vat_pence ?? null);
  return {
    basis: m.basis,
    net_pence: s.net,
    vat_pence: s.vat,
    gross_pence: s.gross,
    vat_rate_bp: m.vat_rate_bp,
    vat_edited: s.vat !== s.calculated,
  };
};
const entry = (
  action: FinanceHistoryEntry['action'],
  over: Partial<FinanceHistoryEntry> = {},
): FinanceHistoryEntry => ({
  at: now(),
  action,
  user_name: currentSession().user.name,
  reason: null,
  changes: [],
  ...over,
});
const file = (
  key: string,
  filename: string,
  state: ExpenseAttachment['state'],
  uploaded: string,
): ExpenseAttachment => ({
  id: uid(`finance_file_${key}`),
  filename,
  content_type: filename.endsWith('.pdf') ? 'application/pdf' : 'image/jpeg',
  size_bytes: 184_320,
  state,
  uploaded_at: uploaded,
});

export function resetFinanceMock(): void {
  const r = rng(5_2026);
  const today = todayLondon();
  categories = [
    ...CATEGORIES.map((name) => ({ id: uid(`finance_cat_${name}`), name, system: false })),
    ...['Payroll', 'Intercompany'].map((name) => ({
      id: uid(`finance_cat_${name}`),
      name,
      system: true,
    })),
  ];
  suppliers = SUPPLIERS.map(([name], i) => ({
    id: uid(`finance_sup_${String(i)}`),
    name,
    vat_number: i % 3 === 2 ? null : `GB${String(100_200_300 + i * 7_919)}`,
    has_bank_details: i < 3,
    created_at: ago((300 - i) * DAY),
  }));
  bank = new Map(
    suppliers.slice(0, 3).map((s, i) => [
      s.id,
      {
        account_name: s.name,
        // Synthetic: not a real sort code or account.
        sort_code: `0000${String(10 + i)}`,
        account_number: `0000000${String(i + 1)}`,
        iban: null,
      },
    ]),
  );
  const supplierAt = (i: number) => suppliers[i] as Supplier;
  const category = (name: string) => categories.find((c) => c.name === name) as ExpenseCategory;

  expenses = Array.from({ length: 64 }, (_, i): StoredExpense => {
    const at = r.int(0, SUPPLIERS.length - 1);
    const [, cat, rate] = SUPPLIERS[at] as (typeof SUPPLIERS)[number];
    const daysAgo = Math.floor((i / 64) * 120);
    const date = addDays(today, -daysAgo);
    const paid = daysAgo > 35 ? !r.chance(0.06) : r.chance(0.45);
    const net = cat === 'Stock purchases' ? r.int(40_000, 680_000) : r.int(1_500, 185_000);
    const created = ago(daysAgo * DAY);
    const other = r.chance(0.25);
    const companyId = other ? r.pick(companies.slice(1)).id : PURCHASING;
    return {
      id: uid(`finance_exp_${String(i)}`),
      company_id: companyId,
      supplier: named(supplierAt(at)),
      category: named(category(cat)),
      invoice_date: date,
      due_date: r.chance(0.8) ? addDays(date, 30) : null,
      ...money({ basis: 'exclusive', amount_pence: net, vat_rate_bp: rate }),
      invoice_number: r.chance(0.9) ? `INV-${String(10_000 + i * 37)}` : null,
      supplier_vat_number: supplierAt(at).vat_number,
      status: paid ? 'paid' : 'unpaid',
      paid_date: paid ? addDays(date, Math.min(daysAgo, r.int(2, 28))) : null,
      notes: i === 0 ? 'Second half of the autumn order.' : null,
      carrier_invoice: false,
      ad_invoice: false,
      recurring_id: null,
      created_at: created,
      updated_at: created,
      attachments:
        i === 0
          ? [
              file('0a', 'invoice-10000.pdf', 'clean', created),
              file('0b', 'delivery-note.jpg', 'scanning', created),
              file('0c', 'statement.pdf', 'infected', created),
              file('0d', 'old-scan.pdf', 'scan_failed', created),
            ]
          : r.chance(0.7)
            ? [file(String(i), `invoice-${String(10_000 + i * 37)}.pdf`, 'clean', created)]
            : [],
      history: [
        entry('created', {
          at: created,
          user_name: 'Sam Admin',
          reason: other ? 'Bought for this company only' : null,
        }),
      ],
    };
  });

  // ADR-115: one bill from the carrier for labels bought in OmniBridge.
  const carrier = expenses.find((e) => e.category.name === 'Postage & carriage');
  if (carrier) carrier.carrier_invoice = true;

  const template = (
    i: number,
    at: number,
    pence: number,
    over: Partial<RecurringExpense>,
  ): RecurringExpense => ({
    id: uid(`finance_rec_${String(i)}`),
    company_id: PURCHASING,
    supplier: named(supplierAt(at)),
    category: named(category(SUPPLIERS[at]?.[1] ?? 'Other')),
    ...money({ basis: 'inclusive', amount_pence: pence, vat_rate_bp: SUPPLIERS[at]?.[2] ?? 2000 }),
    invoice_number: null,
    supplier_vat_number: supplierAt(at).vat_number,
    notes: null,
    carrier_invoice: false,
    ad_invoice: false,
    frequency: 'monthly',
    start_date: addMonths(`${today.slice(0, 7)}-01`, -8),
    end_date: null,
    due_after_days: 14,
    auto_paid: false,
    state: 'active',
    next_date: addMonths(`${today.slice(0, 7)}-01`, 1),
    created_at: ago(240 * DAY),
    updated_at: ago(30 * DAY),
    ...over,
  });
  recurring = [
    template(0, 3, 222_000, {}),
    template(1, 7, 3_588, { auto_paid: true, due_after_days: null }),
    template(2, 4, 26_250, { frequency: 'quarterly', company_id: 'co_2' }),
    template(3, 8, 11_988, { state: 'paused', frequency: 'yearly' }),
    template(4, 10, 4_800, {
      state: 'ended',
      next_date: null,
      end_date: addMonths(today, -1),
    }),
  ];

  employees = (
    [
      ['Asha Example', 'E-001', 'Warehouse lead', 'onsite', 'co_1', true],
      ['Ben Sample', 'E-002', 'Packer', 'onsite', 'co_1', true],
      ['Carys Placeholder', 'E-003', 'Listings editor', 'remote', 'co_2', true],
      ['Dev Specimen', 'E-004', 'Packer', 'onsite', 'co_1', false],
    ] as const
  ).map(([name, reference, role, work_mode, company_id, active], i) => ({
    id: uid(`finance_emp_${String(i)}`),
    company_id,
    name,
    reference,
    role,
    work_mode,
    start_date: addDays(today, -700 + i * 90),
    end_date: active ? null : addDays(today, -40),
    active,
    created_at: ago(400 * DAY),
    updated_at: ago(40 * DAY),
  }));
  // Keep the three established payroll examples and add an older month to the list.
  payroll = employees
    .filter((e) => e.active)
    .flatMap((e, i) =>
      [1, 2, 3, 12].map((back): PayrollRecord => {
        const month = addMonths(`${today.slice(0, 7)}-01`, -back).slice(0, 7);
        return {
          id: uid(`finance_pay_${String(i)}_${String(back)}`),
          company_id: e.company_id,
          employee: { id: e.id, name: e.name, reference: e.reference },
          month,
          payment_date: `${month}-28`,
          total_cost_pence: 245_000 - i * 18_500,
          net_paid_pence: 198_000 - i * 15_200,
          provider_reference: `PR-${month}-${String(i + 1)}`,
          created_at: ago(back * 30 * DAY),
          updated_at: ago(back * 30 * DAY),
        };
      }),
    );
  // Recent starters are visible in Employees before their first pay run.
  for (let i = 1; i <= 8; i++) {
    const n = String(i);
    employees.push({
      id: uid('finance_starter_' + n),
      company_id: 'co_2',
      name: 'PIIMARK-Starter ' + n,
      reference: 'S-00' + n,
      role: 'Packer',
      work_mode: 'onsite',
      start_date: today,
      end_date: null,
      active: true,
      created_at: ago(DAY),
      updated_at: ago(DAY),
    });
  }
}
resetFinanceMock();

/** The expenses and payroll the Finance II figures count (financeFigures.ts). */
export const mockCosts = () => ({ expenses, payroll });

/* ---------- answers ---------- */

const problem = (status: number, code: string, detail?: string) =>
  HttpResponse.json(
    { type: 'about:blank', title: 'Error', status, code, ...(detail ? { detail } : {}) },
    { status, headers: { 'content-type': 'application/problem+json' } },
  );
const invalid = (path: string, message: string) =>
  HttpResponse.json(
    {
      type: 'about:blank',
      title: 'Bad Request',
      status: 400,
      code: 'validation_failed',
      errors: [{ location: 'body', path, message }],
    },
    { status: 400 },
  );
const notFound = () => problem(404, 'not_found');
const noBody = () => new HttpResponse(null, { status: 204 });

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

const hasTab = () => currentSession().tabs.includes('finance');
const mayUse = (companyId: string) => currentSession().companies.some((c) => c.id === companyId);
/** Rows of the user's permitted companies, or of the one asked for (TEN-5, invariant 4). */
const scoped = <T extends { company_id: string }>(rows: T[], p: URLSearchParams) =>
  rows.filter(
    (x) => mayUse(x.company_id) && (!p.get('company_id') || x.company_id === p.get('company_id')),
  );
const starts = (text: string | null, q: string) => (text ?? '').toLowerCase().startsWith(q);
const query = (request: Request) => new URL(request.url).searchParams;

const overdue = (e: StoredExpense) =>
  e.status === 'unpaid' && e.due_date !== null && e.due_date < todayLondon();
function view(e: StoredExpense): Expense {
  const row: Partial<StoredExpense> = { ...e };
  delete row.attachments;
  delete row.history;
  return {
    ...(row as Omit<StoredExpense, 'attachments' | 'history'>),
    attachment_count: e.attachments.length,
    overdue: overdue(e),
  };
}
const detail = (e: StoredExpense): ExpenseDetail => ({
  ...view(e),
  attachments: e.attachments,
  // A company the reader may not see is never named (S3's rule on the history).
  history: [...e.history].reverse().map((h) => ({
    ...h,
    changes: h.changes.map((c) =>
      c.field === 'company_id'
        ? {
            ...c,
            before: c.before && (mayUse(c.before) ? c.before : 'another company'),
            after: c.after && (mayUse(c.after) ? c.after : 'another company'),
          }
        : c,
    ),
  })),
});
const expenseOf = (id: unknown) => expenses.find((e) => e.id === id && mayUse(e.company_id));

const SYSTEM = 'Payroll and Intercompany are kept by OmniBridge. Choose another category.';

/** EXP-2: an existing name (any case) is the existing one; a new one is added. */
function supplierFor(c: NamedChoice): { id: string; name: string } | null {
  if ('id' in c) return suppliers.find((s) => s.id === c.id) ?? null;
  let s = suppliers.find((x) => nameKey(x.name) === nameKey(c.name));
  if (!s) {
    s = {
      id: newId('sup'),
      name: c.name.trim(),
      vat_number: null,
      has_bank_details: false,
      created_at: now(),
    };
    suppliers.push(s);
  }
  return named(s);
}
function categoryFor(c: NamedChoice): ExpenseCategory {
  const found = categories.find((x) =>
    'id' in c ? x.id === c.id : nameKey(x.name) === nameKey(c.name),
  );
  if (found) return found;
  const made = { id: newId('cat'), name: 'name' in c ? c.name.trim() : 'Other', system: false };
  categories.push(made);
  return made;
}

/** The checks an expense and a recurring entry share; a Response is the refusal. */
function costOf(b: {
  company_id?: string;
  reason?: string;
  supplier: NamedChoice;
  category: NamedChoice;
  money: ExpenseMoney;
}) {
  const company = b.company_id ?? PURCHASING;
  if (!mayUse(company)) return invalid('company_id', 'Choose the company.');
  const known = categories.find((x) =>
    'id' in b.category ? x.id === b.category.id : nameKey(x.name) === nameKey(b.category.name),
  );
  if (known?.system) return invalid('category', SYSTEM);
  if (b.money.basis === 'inclusive' && (b.money.vat_pence ?? 0) > b.money.amount_pence)
    return invalid('money.vat_pence', 'The VAT is more than the total.');
  if (company !== PURCHASING && (b.reason ?? '').trim().length < 10)
    return problem(
      422,
      'reason_required',
      'Say why this is booked to a company other than the purchasing company.',
    );
  const supplier = supplierFor(b.supplier);
  if (!supplier) return invalid('supplier', 'Choose the supplier.');
  return {
    company_id: company,
    supplier,
    category: named(categoryFor(b.category)),
    ...money(b.money),
  };
}

const text = (v: string | number | boolean | null | undefined) =>
  v === null || v === undefined ? null : String(v);

const HISTORY_FIELDS = [
  'company_id',
  'invoice_date',
  'due_date',
  'net_pence',
  'vat_pence',
  'gross_pence',
  'vat_rate_bp',
  'vat_edited',
  'invoice_number',
  'supplier_vat_number',
  'status',
  'paid_date',
  'notes',
] as const;

/** Applies a change and writes its history line, as the server does (FIN-3). */
function change(
  e: StoredExpense,
  patch: Partial<StoredExpense>,
  action: FinanceHistoryEntry['action'],
  reason: string | null = null,
) {
  const changes: FinanceHistoryEntry['changes'] = [];
  for (const k of ['supplier', 'category'] as const) {
    const next = patch[k];
    if (next && next.name !== e[k].name)
      changes.push({ field: k, before: e[k].name, after: next.name });
  }
  for (const k of HISTORY_FIELDS) {
    if (k in patch && text(patch[k]) !== text(e[k]))
      changes.push({
        field: k === 'invoice_date' ? 'date' : k,
        before: text(e[k]),
        after: text(patch[k]),
      });
  }
  Object.assign(e, patch, { updated_at: now() });
  e.history.push(entry(action, { reason, changes }));
}

const orNull = <T>(v: T | undefined): T | null => v ?? null;

/* ---------- import (IMP-1 to IMP-3) ---------- */

/** RFC 4180 in small; null when a quote never closes. Each row keeps the line it starts on. */
function table(source: string, delimiter: string) {
  const rows: Array<{ line: number; cells: string[] }> = [];
  let cells: string[] = [];
  let cell = '';
  let quoted = false;
  let line = 1;
  let start = 1;
  const endRow = () => {
    cells.push(cell);
    if (cells.some((c) => c.trim() !== '')) rows.push({ line: start, cells });
    cells = [];
    cell = '';
    start = line;
  };
  for (let i = 0; i < source.length; i++) {
    const ch = source.charAt(i);
    if (ch === '\n') line += 1;
    if (quoted) {
      if (ch !== '"') cell += ch;
      else if (source.charAt(i + 1) === '"') {
        cell += '"';
        i += 1;
      } else quoted = false;
    } else if (ch === '"') quoted = true;
    else if (ch === delimiter) {
      cells.push(cell);
      cell = '';
    } else if (ch === '\n') endRow();
    else if (ch !== '\r') cell += ch;
  }
  if (quoted) return null;
  endRow();
  return rows;
}

const REQUIRED = [
  'company',
  'supplier',
  'invoice_date',
  'category',
  'amount',
  'amount_includes_vat',
  'vat_rate',
  'status',
];
const LONGEST: Record<string, number> = {
  supplier: 200,
  supplier_vat_number: 20,
  invoice_number: 100,
  category: 200,
  description: 2_000,
};

function importDay(value: string): string | undefined {
  const uk = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(value);
  const iso = uk
    ? `${uk[3] ?? ''}-${(uk[2] ?? '').padStart(2, '0')}-${(uk[1] ?? '').padStart(2, '0')}`
    : value;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(iso)) return undefined;
  const d = new Date(`${iso}T00:00:00Z`);
  return Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== iso ? undefined : iso;
}

function importRow(line: number, cells: Map<string, string>, kept: boolean) {
  const errors: ExpenseImportRow['errors'] = [];
  const cell = (c: string) => (cells.get(c) ?? '').trim();
  const fail = (code: string, column: string) => {
    errors.push({ code, column });
  };
  const read = <T>(column: string, code: string, parse: (v: string) => T | undefined): T | null => {
    const value = cell(column);
    if (value === '') {
      if (REQUIRED.includes(column)) fail('required', column);
      return null;
    }
    if (value.length > (LONGEST[column] ?? Infinity)) fail('too_long', column);
    const parsed = parse(value);
    if (parsed === undefined) fail(code, column);
    return parsed ?? null;
  };
  const asText = (v: string) => v;
  const company = read('company', '', asText) ?? '';
  const companyId =
    currentSession().companies.find((c) => nameKey(c.tradingName) === nameKey(company))?.id ?? null;
  if (company && !companyId) fail('unknown_company', 'company');
  const supplier = read('supplier', '', asText) ?? '';
  const vatNumber = read('supplier_vat_number', '', asText);
  const invoiceNumber = read('invoice_number', '', asText);
  const invoiceDate = read('invoice_date', 'invalid_date', importDay);
  const dueDate = read('due_date', 'invalid_date', importDay);
  const category = read('category', '', asText) ?? '';
  if (categories.some((c) => c.system && nameKey(c.name) === nameKey(category)))
    fail('system_category', 'category');
  const description = read('description', '', asText);
  const pence = (v: string) => poundsToPence(v) ?? undefined;
  const amount = read('amount', 'invalid_amount', pence);
  const flag = read('amount_includes_vat', 'invalid_flag', (v) =>
    /^y(es)?$/i.test(v) ? 'inclusive' : /^no?$/i.test(v) ? 'exclusive' : undefined,
  );
  const rate = read('vat_rate', 'invalid_rate', (v) => parseRate(v) ?? undefined);
  const typedVat = read('vat_amount', 'invalid_amount', pence);
  const status = read('status', 'invalid_status', (v) =>
    v.toLowerCase() === 'paid' ? 'paid' : v.toLowerCase() === 'unpaid' ? 'unpaid' : undefined,
  );
  const paidDate = read('paid_date', 'invalid_date', importDay);
  if (status === 'paid' && cell('paid_date') === '') fail('required', 'paid_date');
  if (status === 'unpaid' && paidDate) fail('paid_date_unpaid', 'paid_date');
  let amounts: ReturnType<typeof sums> | null = null;
  if (amount !== null && flag !== null && rate !== null) {
    const gap = typedVat === null ? 0 : typedVat - calculatedVat(flag, amount, rate);
    if (Math.abs(gap) > 1 || (flag === 'inclusive' && (typedVat ?? 0) > amount))
      fail('vat_mismatch', 'vat_amount');
    else amounts = sums(flag, amount, rate, typedVat);
  }
  const row: ExpenseImportRow = {
    line,
    kept,
    company,
    company_id: companyId,
    supplier,
    supplier_vat_number: vatNumber,
    invoice_number: invoiceNumber,
    invoice_date: invoiceDate,
    due_date: dueDate,
    category,
    description,
    basis: flag,
    vat_rate_bp: rate,
    net_pence: amounts?.net ?? null,
    vat_pence: amounts?.vat ?? null,
    gross_pence: amounts?.gross ?? null,
    status,
    paid_date: paidDate,
    errors,
    warnings: [],
  };
  return row;
}

export function previewImport(input: ExpenseImportInput): ExpenseImportPreview {
  const refused = (header_errors: ExpenseImportPreview['header_errors']): ExpenseImportPreview => ({
    header_errors,
    rows: [],
    kept_rows: 0,
    error_rows: 0,
    can_commit: false,
    needs_reason: false,
  });
  const rows = table(input.text.replace(/^﻿/, ''), input.format === 'tsv' ? '\t' : ',');
  if (!rows) return refused([{ code: 'bad_csv', column: null }]);
  const header = (rows[0]?.cells ?? []).map((h) => h.trim().toLowerCase());
  const known: readonly string[] = IMPORT_COLUMNS;
  const header_errors = [
    ...REQUIRED.filter((c) => !header.includes(c)).map((column) => ({
      code: 'missing_column',
      column,
    })),
    ...header
      .filter((c) => !known.includes(c))
      .map((column) => ({ code: 'unknown_column', column: column.slice(0, 100) })),
    ...header
      .filter((c, i) => known.includes(c) && header.indexOf(c) !== i)
      .map((column) => ({ code: 'duplicate_column', column })),
  ];
  if (header_errors.length > 0) return refused(header_errors);
  if (rows.length < 2) return refused([{ code: 'no_rows', column: null }]);
  if (rows.length - 1 > IMPORT_MAX_ROWS) return refused([{ code: 'too_many_rows', column: null }]);

  const dropped = new Set(input.drop_lines);
  const out = rows
    .slice(1)
    .map((r) =>
      importRow(r.line, new Map(header.map((h, i) => [h, r.cells[i] ?? ''])), !dropped.has(r.line)),
    );
  const invoiceKey = (s: string, n: string) => `${nameKey(s)}\n${nameKey(n)}`;
  const amountKey = (s: string, d: string, g: number) => `${nameKey(s)}\n${d}\n${String(g)}`;
  const invoices = new Set(
    expenses.flatMap((e) =>
      e.invoice_number ? [invoiceKey(e.supplier.name, e.invoice_number)] : [],
    ),
  );
  const amounts = new Set(
    expenses.map((e) => amountKey(e.supplier.name, e.invoice_date, e.gross_pence)),
  );
  const kept = out.filter((r) => r.kept);
  for (const r of kept) {
    if (!r.supplier) continue;
    const i = r.invoice_number ? invoiceKey(r.supplier, r.invoice_number) : null;
    const a =
      r.invoice_date && r.gross_pence !== null
        ? amountKey(r.supplier, r.invoice_date, r.gross_pence)
        : null;
    if (i && invoices.has(i))
      r.errors.push({ code: 'duplicate_invoice', column: 'invoice_number' });
    else if (a && amounts.has(a)) r.warnings.push({ code: 'possible_duplicate', column: null });
    if (i) invoices.add(i);
    if (a) amounts.add(a);
  }
  const error_rows = kept.filter((r) => r.errors.length > 0).length;
  return {
    header_errors: [],
    rows: out,
    kept_rows: kept.length,
    error_rows,
    can_commit: kept.length > 0 && error_rows === 0,
    needs_reason: kept.some((r) => r.company_id !== null && r.company_id !== PURCHASING),
  };
}

/** The first bytes of each accepted type (EXP-6: by content, never by name). */
function typeOf(base64: string): ExpenseAttachment['content_type'] | null {
  const head = atob(base64.slice(0, 16));
  if (head.startsWith('%PDF')) return 'application/pdf';
  if (head.startsWith('\xff\xd8\xff')) return 'image/jpeg';
  return head.startsWith('\x89PNG') ? 'image/png' : null;
}

const NOT_ADMIN = () => problem(403, 'forbidden');

const FREQUENCY_DAYS = { daily: 1, weekly: 7 } as const;
function nextAfter(r: Pick<RecurringExpense, 'frequency' | 'start_date'>): string {
  const today = todayLondon();
  let day = r.start_date;
  for (let i = 1; day < today && i < 5_000; i++) {
    day =
      r.frequency === 'daily' || r.frequency === 'weekly'
        ? addDays(r.start_date, FREQUENCY_DAYS[r.frequency] * i)
        : addMonths(
            r.start_date,
            (r.frequency === 'monthly' ? 1 : r.frequency === 'quarterly' ? 3 : 12) * i,
          );
  }
  return day;
}

const recurringStep = (step: 'pause' | 'resume' | 'end') =>
  http.post(`*/api/finance/recurring/:id/${step}`, ({ params }) => {
    const r = recurring.find((x) => x.id === params.id && mayUse(x.company_id));
    if (!hasTab() || !r) return notFound();
    if (r.state === 'ended') return problem(409, 'conflict', 'This recurring expense has ended.');
    r.state = step === 'pause' ? 'paused' : step === 'resume' ? 'active' : 'ended';
    r.next_date = step === 'end' ? null : nextAfter(r);
    r.updated_at = now();
    return HttpResponse.json(r);
  });

export const financeHandlers = [
  // The Finance tab gates every route; without it the server answers 403.
  http.all('*/api/finance/*', () => (hasTab() ? undefined : problem(403, 'forbidden'))),

  http.get('*/api/finance/categories', () => HttpResponse.json({ items: categories })),

  http.get('*/api/finance/suppliers', ({ request }) => {
    const p = query(request);
    const q = (p.get('q') ?? '').trim().toLowerCase();
    return HttpResponse.json(
      paged(
        suppliers.filter((s) => starts(s.name, q)).sort((a, b) => a.name.localeCompare(b.name)),
        p,
      ),
    );
  }),
  http.post('*/api/finance/suppliers', async ({ request }) => {
    const b = (await request.json()) as { name: string; vat_number?: string | null };
    if (suppliers.some((s) => nameKey(s.name) === nameKey(b.name)))
      return problem(409, 'conflict', 'A supplier with that name already exists.');
    const s: Supplier = {
      id: newId('sup'),
      name: b.name.trim(),
      vat_number: orNull(b.vat_number),
      has_bank_details: false,
      created_at: now(),
    };
    suppliers.push(s);
    return HttpResponse.json(s, { status: 201 });
  }),
  http.patch('*/api/finance/suppliers/:id', async ({ params, request }) => {
    const s = suppliers.find((x) => x.id === params.id);
    if (!s) return notFound();
    const b = (await request.json()) as { name?: string; vat_number?: string | null };
    if (b.name && suppliers.some((x) => x !== s && nameKey(x.name) === nameKey(b.name ?? '')))
      return problem(409, 'conflict', 'A supplier with that name already exists.');
    Object.assign(s, b);
    for (const x of [...expenses, ...recurring]) if (x.supplier.id === s.id) x.supplier = named(s);
    return HttpResponse.json(s);
  }),
  http.get('*/api/finance/suppliers/:id/bank-details', ({ params }) =>
    currentSession().user.isAdmin
      ? HttpResponse.json({ bank_details: bank.get(String(params.id)) ?? null })
      : NOT_ADMIN(),
  ),
  http.put('*/api/finance/suppliers/:id/bank-details', async ({ params, request }) => {
    if (!currentSession().user.isAdmin) return NOT_ADMIN();
    const s = suppliers.find((x) => x.id === params.id);
    if (!s) return notFound();
    const b = (await request.json()) as { bank_details: SupplierBankDetails | null };
    if (b.bank_details) bank.set(s.id, b.bank_details);
    else bank.delete(s.id);
    s.has_bank_details = b.bank_details !== null;
    return HttpResponse.json(s);
  }),

  http.get('*/api/finance/expenses', ({ request }) => {
    const p = query(request);
    const q = (p.get('q') ?? '').trim().toLowerCase();
    const rows = scoped(expenses, p)
      .filter(
        (e) =>
          (!p.get('status') || e.status === p.get('status')) &&
          (!p.get('overdue') || String(overdue(e)) === p.get('overdue')) &&
          (!p.get('supplier_id') || e.supplier.id === p.get('supplier_id')) &&
          (!p.get('category_id') || e.category.id === p.get('category_id')) &&
          (!p.get('from') || e.invoice_date >= (p.get('from') ?? '')) &&
          (!p.get('to') || e.invoice_date <= (p.get('to') ?? '')) &&
          (starts(e.supplier.name, q) || starts(e.invoice_number, q)),
      )
      .sort(
        (a, b) =>
          b.invoice_date.localeCompare(a.invoice_date) || b.created_at.localeCompare(a.created_at),
      );
    const total = (k: 'net_pence' | 'vat_pence' | 'gross_pence') =>
      rows.reduce((s, e) => s + e[k], 0);
    return HttpResponse.json({
      ...paged(rows.map(view), p),
      totals: {
        net_pence: total('net_pence'),
        vat_pence: total('vat_pence'),
        gross_pence: total('gross_pence'),
      },
    });
  }),
  http.post('*/api/finance/expenses', async ({ request }) => {
    const b = (await request.json()) as ExpenseCreate;
    const { status } = b;
    if (status === 'paid' && !b.paid_date)
      return invalid('paid_date', 'Enter the date it was paid.');
    const cost = costOf(b);
    if (cost instanceof Response) return cost;
    const e: StoredExpense = {
      id: newId('exp'),
      ...cost,
      invoice_date: b.invoice_date,
      due_date: orNull(b.due_date),
      invoice_number: orNull(b.invoice_number),
      supplier_vat_number: orNull(b.supplier_vat_number),
      status,
      paid_date: orNull(b.paid_date),
      notes: orNull(b.notes),
      carrier_invoice: b.carrier_invoice ?? false,
      ad_invoice: b.ad_invoice ?? false,
      recurring_id: null,
      created_at: now(),
      updated_at: now(),
      attachments: [],
      history: [entry('created', { reason: orNull(b.reason) })],
    };
    expenses.push(e);
    return HttpResponse.json(view(e), { status: 201 });
  }),
  http.get('*/api/finance/expenses/:id', ({ params }) => {
    const e = expenseOf(params.id);
    if (!e) return notFound();
    const body = detail(e);
    // The mock's virus scan: a file is checked by the time it is read a second time.
    e.attachments = e.attachments.map((a) =>
      a.state === 'scanning' ? { ...a, state: 'clean' as const } : a,
    );
    return HttpResponse.json(body);
  }),
  http.patch('*/api/finance/expenses/:id', async ({ params, request }) => {
    const e = expenseOf(params.id);
    if (!e) return notFound();
    const b = (await request.json()) as ExpenseUpdate;
    const { supplier, category, money: typed, ...rest } = b;
    const status = b.status ?? e.status;
    if (status === 'paid' && !(b.paid_date ?? e.paid_date))
      return invalid('paid_date', 'Enter the date it was paid.');
    const cat = category ? categoryFor(category) : null;
    if (cat?.system) return invalid('category', SYSTEM);
    change(
      e,
      {
        ...(rest as Partial<StoredExpense>),
        ...(supplier ? { supplier: supplierFor(supplier) ?? e.supplier } : {}),
        ...(cat ? { category: named(cat) } : {}),
        ...(typed ? money(typed) : {}),
        ...(status === 'unpaid' ? { paid_date: null } : {}),
      },
      'edited',
    );
    return HttpResponse.json(view(e));
  }),
  http.delete('*/api/finance/expenses/:id', ({ params }) => {
    const e = expenseOf(params.id);
    if (!e) return notFound();
    expenses = expenses.filter((x) => x !== e);
    return noBody();
  }),
  http.post('*/api/finance/expenses/:id/move', async ({ params, request }) => {
    const e = expenseOf(params.id);
    if (!e) return notFound();
    const b = (await request.json()) as { company_id: string; reason: string };
    if (!mayUse(b.company_id)) return invalid('company_id', 'Choose the company.');
    if (b.company_id === e.company_id)
      return problem(409, 'conflict', 'The expense is already booked to that company.');
    change(e, { company_id: b.company_id }, 'company_moved', b.reason);
    return HttpResponse.json(view(e));
  }),
  http.post('*/api/finance/expenses/:id/paid', async ({ params, request }) => {
    const e = expenseOf(params.id);
    if (!e) return notFound();
    const b = (await request.json()) as { paid_date: string };
    change(e, { status: 'paid', paid_date: b.paid_date }, 'paid');
    return HttpResponse.json(view(e));
  }),

  http.post('*/api/finance/expenses/:id/attachments', async ({ params, request }) => {
    const e = expenseOf(params.id);
    if (!e) return notFound();
    const b = (await request.json()) as { filename: string; content_base64: string };
    const size = Math.floor((b.content_base64.length * 3) / 4);
    if (size > 10 * 1024 * 1024)
      return problem(413, 'payload_too_large', 'A file can be at most 10 MB.');
    const type = typeOf(b.content_base64);
    if (!type)
      return problem(
        415,
        'unsupported_media_type',
        'Only PDF, JPG and PNG files are accepted, and the name must match the content.',
      );
    const a: ExpenseAttachment = {
      id: newId('file'),
      filename: b.filename,
      content_type: type,
      size_bytes: size,
      state: 'scanning',
      uploaded_at: now(),
    };
    e.attachments.push(a);
    return HttpResponse.json(a, { status: 201 });
  }),
  http.get('*/api/finance/expenses/:id/attachments/:fileId/link', ({ params }) => {
    const a = expenseOf(params.id)?.attachments.find((x) => x.id === params.fileId);
    if (!a) return notFound();
    if (a.state !== 'clean')
      return problem(409, 'file_not_ready', 'The file has not passed its virus check.');
    return HttpResponse.json({
      url: `https://files.example/invoices/${a.id}`,
      expires_at: new Date(Date.now() + 300_000).toISOString(),
    });
  }),
  http.delete('*/api/finance/expenses/:id/attachments/:fileId', ({ params }) => {
    const e = expenseOf(params.id);
    if (!e) return notFound();
    e.attachments = e.attachments.filter((x) => x.id !== params.fileId);
    return noBody();
  }),

  http.get(
    '*/api/finance/imports/template',
    () =>
      new HttpResponse(`${IMPORT_COLUMNS.join(',')}\r\n`, {
        headers: { 'content-type': 'text/csv; charset=utf-8' },
      }),
  ),
  http.post('*/api/finance/imports/preview', async ({ request }) =>
    HttpResponse.json(previewImport((await request.json()) as ExpenseImportInput)),
  ),
  http.post('*/api/finance/imports/commit', async ({ request }) => {
    const body = (await request.json()) as ExpenseImportInput & { reason?: string };
    const p = previewImport(body);
    if (!p.can_commit)
      return problem(422, 'import_has_errors', 'Fix or remove the rows with errors first.');
    if (p.needs_reason && (body.reason ?? '').trim().length < 10)
      return problem(
        422,
        'reason_required',
        'Say why this is booked to a company other than the purchasing company.',
      );
    const made = p.rows
      .filter((r) => r.kept)
      .map((r): StoredExpense => {
        const supplier = supplierFor({ name: r.supplier }) as { id: string; name: string };
        return {
          id: newId('exp'),
          company_id: r.company_id ?? PURCHASING,
          supplier,
          category: named(categoryFor({ name: r.category })),
          invoice_date: r.invoice_date ?? todayLondon(),
          due_date: r.due_date,
          basis: r.basis ?? 'inclusive',
          net_pence: r.net_pence ?? 0,
          vat_pence: r.vat_pence ?? 0,
          gross_pence: r.gross_pence ?? 0,
          vat_rate_bp: r.vat_rate_bp ?? 0,
          vat_edited: false,
          invoice_number: r.invoice_number,
          supplier_vat_number: r.supplier_vat_number,
          status: r.status ?? 'unpaid',
          paid_date: r.paid_date,
          notes: r.description,
          carrier_invoice: false,
          ad_invoice: false,
          recurring_id: null,
          created_at: now(),
          updated_at: now(),
          attachments: [],
          history: [
            entry('created', { reason: r.company_id === PURCHASING ? null : orNull(body.reason) }),
          ],
        };
      });
    expenses.push(...made);
    return HttpResponse.json(
      { created: made.length, expense_ids: made.map((e) => e.id) },
      { status: 201 },
    );
  }),

  http.get('*/api/finance/recurring', ({ request }) => {
    const p = query(request);
    return HttpResponse.json(
      paged(
        scoped(recurring, p).filter((r) => !p.get('state') || r.state === p.get('state')),
        p,
      ),
    );
  }),
  http.post('*/api/finance/recurring', async ({ request }) => {
    const b = (await request.json()) as RecurringExpenseCreate;
    const cost = costOf(b);
    if (cost instanceof Response) return cost;
    const r: RecurringExpense = {
      id: newId('rec'),
      ...cost,
      invoice_number: orNull(b.invoice_number),
      supplier_vat_number: orNull(b.supplier_vat_number),
      notes: orNull(b.notes),
      carrier_invoice: b.carrier_invoice ?? false,
      ad_invoice: b.ad_invoice ?? false,
      frequency: b.frequency,
      start_date: b.start_date,
      end_date: orNull(b.end_date),
      due_after_days: orNull(b.due_after_days),
      auto_paid: b.auto_paid,
      state: 'active',
      next_date: nextAfter(b),
      created_at: now(),
      updated_at: now(),
    };
    recurring.unshift(r);
    return HttpResponse.json(r, { status: 201 });
  }),
  http.patch('*/api/finance/recurring/:id', async ({ params, request }) => {
    const r = recurring.find((x) => x.id === params.id && mayUse(x.company_id));
    if (!r) return notFound();
    const b = (await request.json()) as RecurringExpenseUpdate;
    const { supplier, category, money: typed, ...rest } = b;
    const cat = category ? categoryFor(category) : null;
    if (cat?.system) return invalid('category', SYSTEM);
    Object.assign(r, rest, {
      ...(supplier ? { supplier: supplierFor(supplier) ?? r.supplier } : {}),
      ...(cat ? { category: named(cat) } : {}),
      ...(typed ? money(typed) : {}),
      updated_at: now(),
    });
    r.next_date = nextAfter(r);
    return HttpResponse.json(r);
  }),
  recurringStep('pause'),
  recurringStep('resume'),
  recurringStep('end'),

  http.get('*/api/finance/employees', ({ request }) => {
    const p = query(request);
    const q = (p.get('q') ?? '').trim().toLowerCase();
    return HttpResponse.json(
      paged(
        scoped(employees, p).filter(
          (e) =>
            (!p.get('active') || String(e.active) === p.get('active')) &&
            (starts(e.name, q) || starts(e.reference, q)),
        ),
        p,
      ),
    );
  }),
  http.post('*/api/finance/employees', async ({ request }) => {
    const b = (await request.json()) as EmployeeCreate;
    const company = b.company_id ?? PURCHASING;
    if (!mayUse(company)) return invalid('company_id', 'Choose the company.');
    if (employees.some((e) => e.company_id === company && e.reference === b.reference))
      return problem(409, 'conflict', 'An employee with that reference already exists.');
    const e: Employee = {
      ...b,
      id: newId('emp'),
      company_id: company,
      end_date: orNull(b.end_date),
      created_at: now(),
      updated_at: now(),
    };
    employees.push(e);
    return HttpResponse.json(e, { status: 201 });
  }),
  http.patch('*/api/finance/employees/:id', async ({ params, request }) => {
    const e = employees.find((x) => x.id === params.id && mayUse(x.company_id));
    if (!e) return notFound();
    Object.assign(e, (await request.json()) as EmployeeUpdate, { updated_at: now() });
    return HttpResponse.json(e);
  }),

  http.get('*/api/finance/payroll', ({ request }) => {
    const p = query(request);
    const rows = scoped(payroll, p)
      .filter(
        (r) =>
          (!p.get('employee_id') || r.employee.id === p.get('employee_id')) &&
          (!p.get('from_month') || r.month >= (p.get('from_month') ?? '')) &&
          (!p.get('to_month') || r.month <= (p.get('to_month') ?? '')),
      )
      .sort(
        (a, b) => b.month.localeCompare(a.month) || a.employee.name.localeCompare(b.employee.name),
      );
    return HttpResponse.json({
      ...paged(rows, p),
      totals: {
        total_cost_pence: rows.reduce((s, r) => s + r.total_cost_pence, 0),
        net_paid_pence: rows.reduce((s, r) => s + r.net_paid_pence, 0),
      },
    });
  }),
  http.post('*/api/finance/payroll', async ({ request }) => {
    const b = (await request.json()) as PayrollRecordCreate;
    const e = employees.find((x) => x.id === b.employee_id && mayUse(x.company_id));
    if (!e) return invalid('employee_id', 'Choose the employee.');
    if (payroll.some((r) => r.employee.id === e.id && r.month === b.month))
      return problem(409, 'conflict', 'This employee already has a record for that month.');
    const r: PayrollRecord = {
      id: newId('pay'),
      company_id: e.company_id,
      employee: { id: e.id, name: e.name, reference: e.reference },
      month: b.month,
      payment_date: b.payment_date,
      total_cost_pence: b.total_cost_pence,
      net_paid_pence: b.net_paid_pence,
      provider_reference: orNull(b.provider_reference),
      created_at: now(),
      updated_at: now(),
    };
    payroll.push(r);
    return HttpResponse.json(r, { status: 201 });
  }),
  http.patch('*/api/finance/payroll/:id', async ({ params, request }) => {
    const r = payroll.find((x) => x.id === params.id && mayUse(x.company_id));
    if (!r) return notFound();
    const b = (await request.json()) as PayrollRecordUpdate;
    const month = b.month ?? r.month;
    if (payroll.some((x) => x !== r && x.employee.id === r.employee.id && x.month === month))
      return problem(409, 'conflict', 'This employee already has a record for that month.');
    Object.assign(r, b, { updated_at: now() });
    return HttpResponse.json(r);
  }),
  http.delete('*/api/finance/payroll/:id', ({ params }) => {
    const r = payroll.find((x) => x.id === params.id && mayUse(x.company_id));
    if (!r) return notFound();
    payroll = payroll.filter((x) => x !== r);
    return noBody();
  }),
];
