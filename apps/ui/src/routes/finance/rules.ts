/**
 * Finance rules the screens share (T-0322), kept free of React so they are unit tested. Money is
 * integer pence and VAT rates are basis points. The server works every figure out again: what is
 * shown here is a preview of the same sums (ADR-102 2).
 */
import type {
  ApiProblem,
  ApiReply,
  Employee,
  EmployeeCreate,
  Expense,
  ExpenseCreate,
  ExpenseMoney,
  ExpenseUpdate,
  FinanceHistoryEntry,
  PayrollRecord,
  PayrollRecordCreate,
  PayrollRecordUpdate,
  RecurringExpense,
  RecurringExpenseCreate,
  RecurringExpenseUpdate,
  RecurringFrequency,
  SupplierBankDetails,
} from '../../auth/api.ts';
import { addMonths, formatUkDate, monthLabel } from '../../lib/dates.ts';
import { formatPence } from '../../lib/format.ts';
import { formatRate, parseRate, penceToPounds, rateNumber } from '../catalogue/rules.ts';

export type Basis = ExpenseMoney['basis'];
export type Errors = Record<string, string>;
export type FormResult<T> = { ok: true; body: T } | { ok: false; errors: Errors };
/** A supplier or category by id when it is one already used, by name the first time (EXP-2). */
export type NamedChoice = { id: string } | { name: string };

const result = <T>(errors: Errors, body: T): FormResult<T> =>
  Object.keys(errors).length > 0 ? { ok: false, errors } : { ok: true, body };

/* ---------- money (EXP-1, FIN-1, ADR-102 2) ---------- */

/** The contract's cap on one amount: £10,000,000.00. */
const MAX_PENCE = 1_000_000_000;

/** "12.34", "£1,234.5" or "7" to pence by text only, never a float; null when not an amount. */
export function poundsToPence(text: string): number | null {
  const m = /^\s*£?\s*(\d{1,3}(?:,\d{3})+|\d{1,9})(?:\.(\d{1,2}))?\s*$/.exec(text);
  if (!m) return null;
  const pence =
    Number((m[1] ?? '').replaceAll(',', '')) * 100 + Number((m[2] ?? '').padEnd(2, '0'));
  return pence <= MAX_PENCE ? pence : null;
}

/**
 * VAT on an amount, rounded half up once: out of the gross when inclusive, on the net when
 * exclusive. Whole numbers throughout: the largest product is far below 2^53.
 */
export function calculatedVat(basis: Basis, amountPence: number, rateBp: number): number {
  const divisor = basis === 'inclusive' ? 10_000 + rateBp : 10_000;
  const doubled = 2 * amountPence * rateBp + divisor;
  return (doubled - (doubled % (2 * divisor))) / (2 * divisor);
}

export interface Sums {
  net: number;
  vat: number;
  gross: number;
  calculated: number;
}

/** The side that was typed stays as typed; an edited VAT moves the other side. */
export function sums(basis: Basis, amount: number, rateBp: number, typedVat: number | null): Sums {
  const calculated = calculatedVat(basis, amount, rateBp);
  const vat = typedVat ?? calculated;
  const net = basis === 'inclusive' ? amount - vat : amount;
  return { net, vat, gross: net + vat, calculated };
}

export interface MoneyForm {
  basis: Basis;
  amount: string;
  rate: string;
  /** null: use the calculated VAT. Text: typed to match the invoice. */
  vat: string | null;
}

export const EMPTY_MONEY: MoneyForm = { basis: 'inclusive', amount: '', rate: '20', vat: null };

export function moneyForm(
  m: Pick<
    Expense,
    'basis' | 'net_pence' | 'gross_pence' | 'vat_pence' | 'vat_rate_bp' | 'vat_edited'
  >,
): MoneyForm {
  return {
    basis: m.basis,
    amount: penceToPounds(m.basis === 'inclusive' ? m.gross_pence : m.net_pence),
    rate: rateNumber(m.vat_rate_bp),
    vat: m.vat_edited ? penceToPounds(m.vat_pence) : null,
  };
}

/** The figures to show while typing; null until the amount, rate and VAT can be read. */
export function moneyPreview(f: MoneyForm): Sums | null {
  const amount = poundsToPence(f.amount);
  const rate = parseRate(f.rate);
  const typed = f.vat === null ? null : poundsToPence(f.vat);
  if (amount === null || rate === null || (f.vat !== null && typed === null)) return null;
  const s = sums(f.basis, amount, rate, typed);
  return s.net < 0 ? null : s;
}

/** The `money` of a body. `vat_pence` goes only when the user typed the VAT (EXP-1). */
export function moneyBody(f: MoneyForm): { errors: Errors; money: ExpenseMoney } {
  const errors: Errors = {};
  const amount = poundsToPence(f.amount);
  const rate = parseRate(f.rate);
  if (amount === null) errors['money.amount_pence'] = 'Enter the amount in pounds, like 120.00';
  if (rate === null) errors['money.vat_rate_bp'] = 'Enter a rate from 0 to 100, like 20';
  const money: ExpenseMoney = {
    basis: f.basis,
    amount_pence: amount ?? 0,
    vat_rate_bp: rate ?? 0,
  };
  if (f.vat !== null) {
    const vat = poundsToPence(f.vat);
    if (vat === null) errors['money.vat_pence'] = 'Enter the VAT in pounds, like 20.00';
    else if (amount !== null && f.basis === 'inclusive' && vat > amount)
      errors['money.vat_pence'] = 'The VAT is more than the total.';
    else money.vat_pence = vat;
  }
  return { errors, money };
}

/* ---------- suppliers and categories (EXP-2, EXP-3) ---------- */

/** Names compare as the server stores them: lower case, single spaces. */
export const nameKey = (name: string): string => name.trim().replace(/\s+/g, ' ').toLowerCase();

export function matchName<T extends { name: string }>(
  options: readonly T[],
  typed: string,
): T | null {
  const key = nameKey(typed);
  return key === '' ? null : (options.find((o) => nameKey(o.name) === key) ?? null);
}

export function choice(
  options: ReadonlyArray<{ id: string; name: string }>,
  typed: string,
): NamedChoice {
  const known = matchName(options, typed);
  return known ? { id: known.id } : { name: typed.trim() };
}

/** A VAT number the form filled in by itself, and the supplier it belongs to. */
export interface FilledVat {
  supplier: string;
  vat: string;
}

/**
 * The VAT number to show after the supplier changed (EXP-3). One the user typed stays; one that
 * came with the earlier supplier goes with it, and comes back with its name.
 */
export function vatForSupplier(
  suppliers: ReadonlyArray<{ name: string; vat_number: string | null }>,
  supplier: string,
  shown: string,
  filled: FilledVat,
): string {
  if (shown !== '' && shown !== filled.vat) return shown;
  const known = matchName(suppliers, supplier)?.vat_number;
  return known ?? (nameKey(supplier) === nameKey(filled.supplier) ? filled.vat : '');
}

const SYSTEM_CATEGORY = 'Payroll and Intercompany are kept by OmniBridge. Choose another category.';

export interface BankForm {
  accountName: string;
  sortCode: string;
  accountNumber: string;
  iban: string;
}

/** EXP-3: digits only; spaces and dashes are stripped here. */
export function bankBody(f: BankForm): FormResult<SupplierBankDetails> {
  const strip = (t: string) => t.replace(/[\s-]/g, '');
  const sort = strip(f.sortCode);
  const account = strip(f.accountNumber);
  const iban = strip(f.iban).toUpperCase();
  const errors: Errors = {};
  if (!f.accountName.trim()) errors.account_name = 'Enter the name on the account';
  if (!/^\d{6}$/.test(sort)) errors.sort_code = 'Enter the 6 digits of the sort code';
  if (!/^\d{8}$/.test(account)) errors.account_number = 'Enter the 8 digits of the account number';
  if (iban && !/^[A-Z]{2}\d{2}[A-Z0-9]{11,30}$/.test(iban))
    errors.iban = 'Enter a full IBAN, or leave it empty';
  return result(errors, {
    account_name: f.accountName.trim(),
    sort_code: sort,
    account_number: account,
    iban: iban || null,
  });
}

/* ---------- expenses (EXP-1, EXP-4) ---------- */

/** What an expense and a recurring entry have in common (REC-1: "every expense field"). */
export interface CostForm {
  companyId: string | null;
  supplier: string;
  category: string;
  money: MoneyForm;
  invoiceNumber: string;
  supplierVat: string;
  notes: string;
  /** ADR-115: the carrier's invoice for labels bought here; the P&L leaves its cost out. */
  carrierInvoice: boolean;
  /** ADR-116: Amazon's invoice for adverts whose spend counts already. One of the two marks at most. */
  adInvoice: boolean;
}

export interface ExpenseForm extends CostForm {
  invoiceDate: string | null;
  dueDate: string | null;
  status: 'paid' | 'unpaid';
  paidDate: string | null;
}

export interface Names {
  suppliers: ReadonlyArray<{ id: string; name: string }>;
  categories: ReadonlyArray<{ id: string; name: string; system: boolean }>;
}

export const REASON_MIN = 10;

/** EXP-4: any company but the purchasing one needs a typed reason. */
export function needsReason(
  companies: ReadonlyArray<{ id: string; is_purchasing_company: boolean }>,
  companyId: string | null,
): boolean {
  const c = companies.find((x) => x.id === companyId);
  return c !== undefined && !c.is_purchasing_company;
}

const orNull = (t: string) => t.trim() || null;

function costBody(f: CostForm, names: Names) {
  const { errors, money } = moneyBody(f.money);
  if (!f.supplier.trim()) errors.supplier = 'Enter the supplier';
  if (!f.category.trim()) errors.category = 'Choose a category or type a new one';
  else if (matchName(names.categories, f.category)?.system) errors.category = SYSTEM_CATEGORY;
  const vat = f.supplierVat.trim();
  if (vat && (vat.length < 2 || vat.length > 20))
    errors.supplier_vat_number = 'Use 2 to 20 characters';
  return {
    errors,
    body: {
      supplier: choice(names.suppliers, f.supplier),
      category: choice(names.categories, f.category),
      money,
      invoice_number: orNull(f.invoiceNumber),
      supplier_vat_number: orNull(f.supplierVat),
      notes: orNull(f.notes),
      carrier_invoice: f.carrierInvoice,
      ad_invoice: f.adInvoice,
    },
  };
}

/** The create body. The reason is added after the confirmation step (EXP-4). */
export function expenseBody(f: ExpenseForm, names: Names): FormResult<ExpenseCreate> {
  const { errors, body } = costBody(f, names);
  if (!f.companyId) errors.company_id = 'Choose the company';
  if (!f.invoiceDate) errors.invoice_date = 'Enter the invoice date';
  if (f.status === 'paid' && !f.paidDate) errors.paid_date = 'Enter the date it was paid';
  return result(errors, {
    ...(f.companyId ? { company_id: f.companyId } : {}),
    ...body,
    invoice_date: f.invoiceDate ?? '',
    due_date: f.dueDate,
    status: f.status,
    paid_date: f.status === 'paid' ? f.paidDate : null,
  });
}

export function expenseForm(e: Expense): ExpenseForm {
  return {
    companyId: e.company_id,
    supplier: e.supplier.name,
    category: e.category.name,
    money: moneyForm(e),
    invoiceNumber: e.invoice_number ?? '',
    supplierVat: e.supplier_vat_number ?? '',
    notes: e.notes ?? '',
    carrierInvoice: e.carrier_invoice,
    adInvoice: e.ad_invoice,
    invoiceDate: e.invoice_date,
    dueDate: e.due_date,
    status: e.status,
    paidDate: e.paid_date,
  };
}

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

/** The edit body: only what changed, and never the company (that is Move, EXP-4). */
export function expensePatch(
  before: ExpenseForm,
  f: ExpenseForm,
  names: Names,
): FormResult<ExpenseUpdate> {
  const full = expenseBody(f, names);
  if (!full.ok) return full;
  const b = full.body;
  const patch: ExpenseUpdate = {};
  if (f.supplier !== before.supplier) patch.supplier = b.supplier;
  if (f.category !== before.category) patch.category = b.category;
  if (!same(f.money, before.money)) patch.money = b.money;
  if (f.invoiceDate !== before.invoiceDate) patch.invoice_date = b.invoice_date;
  if (f.dueDate !== before.dueDate) patch.due_date = f.dueDate;
  if (f.invoiceNumber !== before.invoiceNumber) patch.invoice_number = orNull(f.invoiceNumber);
  if (f.supplierVat !== before.supplierVat) patch.supplier_vat_number = orNull(f.supplierVat);
  if (f.notes !== before.notes) patch.notes = orNull(f.notes);
  if (f.carrierInvoice !== before.carrierInvoice) patch.carrier_invoice = f.carrierInvoice;
  if (f.adInvoice !== before.adInvoice) patch.ad_invoice = f.adInvoice;
  if (f.status !== before.status || f.paidDate !== before.paidDate) {
    patch.status = f.status;
    patch.paid_date = f.status === 'paid' ? f.paidDate : null;
  }
  return { ok: true, body: patch };
}

/* ---------- recurring (REC-1 to REC-3) ---------- */

export const FREQUENCIES: Record<RecurringFrequency, string> = {
  daily: 'Every day',
  weekly: 'Every week',
  monthly: 'Every month',
  quarterly: 'Every quarter',
  yearly: 'Every year',
};

export interface RecurringForm extends CostForm {
  frequency: RecurringFrequency;
  startDate: string | null;
  endDate: string | null;
  dueAfter: string;
  autoPaid: boolean;
}

export function recurringBody(f: RecurringForm, names: Names): FormResult<RecurringExpenseCreate> {
  const { errors, body } = costBody(f, names);
  if (!f.companyId) errors.company_id = 'Choose the company';
  if (!f.startDate) errors.start_date = 'Enter the first date';
  if (f.startDate && f.endDate && f.endDate < f.startDate)
    errors.end_date = 'The end date is before the start date';
  const days = f.dueAfter.trim();
  const ok = days === '' || (/^\d{1,3}$/.test(days) && Number(days) <= 365);
  if (!ok) errors.due_after_days = 'Enter whole days from 0 to 365, or leave it empty';
  return result(errors, {
    ...(f.companyId ? { company_id: f.companyId } : {}),
    ...body,
    frequency: f.frequency,
    start_date: f.startDate ?? '',
    end_date: f.endDate,
    due_after_days: days === '' || !ok ? null : Number(days),
    auto_paid: f.autoPaid,
  });
}

export function recurringForm(r: RecurringExpense): RecurringForm {
  return {
    companyId: r.company_id,
    supplier: r.supplier.name,
    category: r.category.name,
    money: moneyForm(r),
    invoiceNumber: r.invoice_number ?? '',
    supplierVat: r.supplier_vat_number ?? '',
    notes: r.notes ?? '',
    carrierInvoice: r.carrier_invoice,
    adInvoice: r.ad_invoice,
    frequency: r.frequency,
    startDate: r.start_date,
    endDate: r.end_date,
    dueAfter: r.due_after_days === null ? '' : String(r.due_after_days),
    autoPaid: r.auto_paid,
  };
}

/** REC-3: the company and start date of a template are fixed, so neither is ever sent. */
export function recurringPatch(f: RecurringForm, names: Names): FormResult<RecurringExpenseUpdate> {
  const full = recurringBody(f, names);
  if (!full.ok) return full;
  const patch: RecurringExpenseUpdate & { company_id?: string; start_date?: string } = {
    ...full.body,
  };
  delete patch.company_id;
  delete patch.start_date;
  return { ok: true, body: patch };
}

/* ---------- employees and payroll (PAY-1 to PAY-4) ---------- */

export interface EmployeeForm {
  companyId: string | null;
  name: string;
  reference: string;
  role: string;
  workMode: Employee['work_mode'];
  startDate: string | null;
  endDate: string | null;
  active: boolean;
}

export function employeeBody(f: EmployeeForm): FormResult<EmployeeCreate> {
  const errors: Errors = {};
  if (!f.companyId) errors.company_id = 'Choose the company';
  if (!f.name.trim()) errors.name = 'Enter the name';
  if (!f.reference.trim()) errors.reference = 'Enter your own reference number';
  if (!f.role.trim()) errors.role = 'Enter the role';
  if (!f.startDate) errors.start_date = 'Enter the start date';
  if (f.startDate && f.endDate && f.endDate < f.startDate)
    errors.end_date = 'The end date is before the start date';
  return result(errors, {
    ...(f.companyId ? { company_id: f.companyId } : {}),
    name: f.name.trim(),
    reference: f.reference.trim(),
    role: f.role.trim(),
    work_mode: f.workMode,
    start_date: f.startDate ?? '',
    end_date: f.endDate,
    active: f.active,
  });
}

export interface PayrollForm {
  employeeId: string | null;
  month: string | null;
  paymentDate: string | null;
  totalCost: string;
  netPaid: string;
  providerReference: string;
}

export function payrollBody(f: PayrollForm): FormResult<PayrollRecordCreate> {
  const errors: Errors = {};
  const total = poundsToPence(f.totalCost);
  const net = poundsToPence(f.netPaid);
  if (!f.employeeId) errors.employee_id = 'Choose the employee';
  if (!f.month) errors.month = 'Choose the month';
  if (!f.paymentDate) errors.payment_date = 'Enter the payment date';
  if (total === null) errors.total_cost_pence = 'Enter the cost in pounds, like 2450.00';
  if (net === null) errors.net_paid_pence = 'Enter the amount in pounds, like 1980.00';
  else if (total !== null && net > total)
    errors.net_paid_pence = 'Net paid cannot be more than the total cost';
  return result(errors, {
    employee_id: f.employeeId ?? '',
    month: f.month ?? '',
    payment_date: f.paymentDate ?? '',
    total_cost_pence: total ?? 0,
    net_paid_pence: net ?? 0,
    provider_reference: orNull(f.providerReference),
  });
}

/** The employee of a saved record is fixed, so it is never sent with an edit. */
export function payrollPatch(body: PayrollRecordCreate): PayrollRecordUpdate {
  const patch: PayrollRecordUpdate & { employee_id?: string } = { ...body };
  delete patch.employee_id;
  return patch;
}

export function payrollForm(r: PayrollRecord): PayrollForm {
  return {
    employeeId: r.employee.id,
    month: r.month,
    paymentDate: r.payment_date,
    totalCost: penceToPounds(r.total_cost_pence),
    netPaid: penceToPounds(r.net_paid_pence),
    providerReference: r.provider_reference ?? '',
  };
}

/** "2026-11" to "November 2026". */
export const monthName = (month: string): string => monthLabel(`${month}-01`);

/** This month and the 23 before it, newest first, plus `keep` when it is older. */
export function monthOptions(today: string, keep?: string | null) {
  const first = `${today.slice(0, 7)}-01`;
  const months = Array.from({ length: 24 }, (_, i) => addMonths(first, -i).slice(0, 7));
  if (keep && !months.includes(keep)) months.push(keep);
  return months.map((m) => ({ value: m, label: monthName(m) }));
}

/* ---------- attachments (EXP-6) ---------- */

export const FILE_MAX_BYTES = 10 * 1024 * 1024;

/** A refusal before sending, so nobody waits for a big upload to fail. The server checks content. */
export function fileProblem(f: { name: string; size: number }): string | null {
  if (!/\.(pdf|jpe?g|png)$/i.test(f.name)) return `${f.name}: only PDF, JPG and PNG files.`;
  if (f.size === 0) return `${f.name} is empty.`;
  return f.size > FILE_MAX_BYTES ? `${f.name} is over 10 MB.` : null;
}

export function formatBytes(n: number): string {
  if (n < 1024 * 1024) return `${String(Math.max(1, Math.round(n / 1024)))} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

/* ---------- import (IMP-1 to IMP-4) ---------- */

/** A table pasted from a spreadsheet has tabs in its header row; anything else is CSV. */
export function importFormat(text: string): 'csv' | 'tsv' {
  const header = text.replace(/^﻿/, '').trimStart().split(/\r?\n/, 1)[0] ?? '';
  return header.includes('\t') ? 'tsv' : 'csv';
}

/** Plain words for the codes of the server's import checks (IMP-3). */
const IMPORT_TEXT: Record<string, string> = {
  bad_csv: 'This is not a readable table. Check the quotes, or paste it again.',
  missing_column: 'This column is missing from the first row.',
  unknown_column: 'This column is not in the template. Remove it.',
  duplicate_column: 'This column appears twice.',
  no_rows: 'There is a header row but no invoices under it.',
  too_many_rows: 'Too many rows for one import. Split it into smaller ones.',
  required: 'Missing',
  too_long: 'Too long',
  unknown_company: 'Not one of your companies',
  invalid_vat_number: 'Not a VAT number',
  invalid_date: 'Not a date',
  too_old: 'Over 6 years old',
  period_filed: 'VAT period is filed',
  system_category: 'Choose another category',
  invalid_amount: 'Not an amount',
  invalid_flag: 'Must be Y or N',
  invalid_rate: 'Not a VAT rate',
  invalid_status: 'Must be Paid or Unpaid',
  paid_date_unpaid: 'Leave empty if unpaid',
  vat_mismatch: 'VAT does not add up',
  duplicate_invoice: 'Already recorded',
  possible_duplicate: 'Possible duplicate',
};

export const importIssueText = (code: string): string =>
  IMPORT_TEXT[code] ?? `Refused (${code.replaceAll('_', ' ')})`;

/* ---------- history (FIN-3, EXP-4) ---------- */

const FIELD_LABEL: Record<string, string> = {
  company_id: 'Company',
  date: 'Invoice date',
  net_pence: 'Net',
  vat_pence: 'VAT',
  gross_pence: 'Gross',
  vat_rate_bp: 'VAT rate',
  vat_edited: 'VAT typed from the invoice',
  supplier_vat_number: 'Supplier VAT number',
  carrier_invoice: 'Carrier’s invoice for labels',
  ad_invoice: 'Amazon’s invoice for adverts',
};

export const fieldLabel = (field: string): string =>
  FIELD_LABEL[field] ?? field.replaceAll('_', ' ').replace(/^./, (c) => c.toUpperCase());

/**
 * One history value in words. A company comes as an id, or as "another company" when this user may
 * not see it; an id without a name is never shown raw.
 */
export function historyValue(
  field: string,
  value: string | null,
  companyName: (id: string) => string | undefined,
): string {
  if (value === null || value === '') return 'none';
  if (field === 'company_id') return companyName(value) ?? 'another company';
  if (field.endsWith('_pence') && /^-?\d+$/.test(value)) return formatPence(Number(value));
  if (field.endsWith('_bp') && /^\d+$/.test(value)) return formatRate(Number(value));
  if (field.endsWith('date') && /^\d{4}-\d{2}-\d{2}$/.test(value)) return formatUkDate(value);
  if (field === 'vat_edited' || field === 'carrier_invoice' || field === 'ad_invoice')
    return value === 'true' ? 'Yes' : 'No';
  return field === 'status' ? value.replace(/^./, (c) => c.toUpperCase()) : value;
}

export const HISTORY_ACTION: Record<FinanceHistoryEntry['action'], string> = {
  created: 'Created',
  edited: 'Edited',
  deleted: 'Deleted',
  company_moved: 'Moved to another company',
  paid: 'Marked paid',
};

/* ---------- answers ---------- */

/** Field errors from a 400, keyed by path; "supplier.name" also fills "supplier". */
export function fieldErrors(reply: ApiReply<unknown>): Errors {
  if (reply.status !== 400) return {};
  const out: Errors = {};
  for (const e of (reply.body as ApiProblem | undefined)?.errors ?? []) {
    out[e.path] ??= e.message;
    const top = e.path.split('.')[0] ?? '';
    if (top !== 'money') out[top] ??= e.message;
  }
  return out;
}

/** The server's plain refusal for the statuses that carry one, or a fallback. */
export function refusalText(reply: ApiReply<unknown>, fallback: string): string {
  const p = reply.body as ApiProblem | undefined;
  if (p?.detail && [409, 413, 415, 422].includes(reply.status)) return p.detail;
  if (reply.status === 404) return 'This record is no longer there. Reload the page.';
  return fallback;
}

export const isReasonRequired = (reply: ApiReply<unknown>): boolean =>
  reply.status === 422 && (reply.body as ApiProblem | undefined)?.code === 'reason_required';
