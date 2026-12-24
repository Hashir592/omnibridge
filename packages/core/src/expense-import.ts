import { parseCsv, type CsvRow } from './csv.ts';
import {
  calculatedVat,
  expenseAmounts,
  type ExpenseAmounts,
  type VatBasis,
} from './expense-vat.ts';
import { parsePounds, type Pence } from './money.ts';
import { pastRetention } from './recurrence.ts';
import { parseDay } from './time.ts';

/*
 * The supplier invoice import (IMP-1 to IMP-3): one check for an uploaded CSV and a pasted table,
 * used by the preview and again by the save. Pure: what is already stored comes in as lookups.
 */

/** IMP-2: the template's columns, in order. */
export const EXPENSE_IMPORT_COLUMNS = [
  'company',
  'supplier',
  'supplier_vat_number',
  'invoice_number',
  'invoice_date',
  'due_date',
  'category',
  'description',
  'amount',
  'amount_includes_vat',
  'vat_rate',
  'vat_amount',
  'status',
  'paid_date',
] as const;
export type ExpenseImportColumn = (typeof EXPENSE_IMPORT_COLUMNS)[number];

/** One import holds at most this many rows. */
export const EXPENSE_IMPORT_MAX_ROWS = 2_000;

/** What the checks compare rows with; names are lower case. */
export interface ImportLookups {
  /** Only the companies the user may see: any other is unknown (PERM-3). */
  companies: ReadonlyMap<string, string>;
  /** Payroll and Intercompany (EXP-2): never chosen for an expense. */
  systemCategories: ReadonlySet<string>;
  /** `importInvoiceKey` of saved expenses. */
  existingInvoices: ReadonlySet<string>;
  /** `importAmountKey` of saved expenses. */
  existingAmounts: ReadonlySet<string>;
  /** The VAT periods those companies have filed: nothing new is dated in one (VQ-3). */
  filed: readonly { companyId: string; from: string; to: string }[];
  /** The London day: an invoice past its 6 years is not taken (EXP-6). */
  today: string;
}

export interface ImportIssue {
  code: string;
  column: string | null;
}

export interface ImportRow {
  line: number;
  kept: boolean;
  company: string;
  companyId: string | null;
  supplier: string;
  supplierVatNumber: string | null;
  invoiceNumber: string | null;
  invoiceDate: string | null;
  dueDate: string | null;
  category: string;
  description: string | null;
  basis: VatBasis | null;
  rateBp: number | null;
  net: Pence | null;
  vat: Pence | null;
  gross: Pence | null;
  vatEdited: boolean;
  status: 'paid' | 'unpaid' | null;
  paidDate: string | null;
  errors: ImportIssue[];
  warnings: ImportIssue[];
}

export interface ImportPreview {
  headerErrors: ImportIssue[];
  rows: ImportRow[];
  keptRows: number;
  errorRows: number;
  canCommit: boolean;
}

const REQUIRED_COLUMNS: readonly ExpenseImportColumn[] = [
  'company',
  'supplier',
  'invoice_date',
  'category',
  'amount',
  'amount_includes_vat',
  'vat_rate',
  'status',
];
const MAX_LENGTH: Partial<Record<ExpenseImportColumn, number>> = {
  supplier: 200,
  supplier_vat_number: 20,
  invoice_number: 100,
  category: 200,
  description: 2_000,
};
/** As the contract's money fields: £10,000,000.00. */
const MAX_PENCE = 1_000_000_000n;

/** Names compare in lower case with single spaces, as suppliers and categories are stored once. */
export function importNameKey(name: string): string {
  return name.trim().replace(/\s+/g, ' ').toLowerCase();
}

/** Same supplier and invoice number: a duplicate (IMP-3). */
export function importInvoiceKey(supplier: string, invoiceNumber: string): string {
  return `${importNameKey(supplier)}\n${importNameKey(invoiceNumber)}`;
}

/** Same supplier, date and gross: a possible duplicate (IMP-3). */
export function importAmountKey(supplier: string, invoiceDate: string, gross: bigint): string {
  return `${importNameKey(supplier)}\n${invoiceDate}\n${String(gross)}`;
}

/** "20", "20%" or "17.5" to basis points; undefined outside 0 to 100%. */
function parseRate(text: string): number | undefined {
  const m = /^(\d{1,3})(?:\.(\d{1,2}))?\s*%?$/.exec(text);
  if (m === null) return undefined;
  const bp = Number(m[1]) * 100 + Number((m[2] ?? '').padEnd(2, '0'));
  return bp <= 10_000 ? bp : undefined;
}

function parseFlag(text: string): boolean | undefined {
  const t = text.toLowerCase();
  return t === 'y' || t === 'yes' ? true : t === 'n' || t === 'no' ? false : undefined;
}

function checkRow(
  record: CsvRow,
  columns: ReadonlyMap<string, number>,
  lookups: ImportLookups,
): ImportRow {
  const errors: ImportIssue[] = [];
  const cell = (column: ExpenseImportColumn): string => {
    const at = columns.get(column);
    return at === undefined ? '' : (record.cells[at] ?? '').trim();
  };
  const fail = (code: string, column: ExpenseImportColumn) => {
    errors.push({ code, column });
  };
  const text = (column: ExpenseImportColumn): string => {
    const value = cell(column);
    if (value === '' && REQUIRED_COLUMNS.includes(column)) fail('required', column);
    else if (value.length > (MAX_LENGTH[column] ?? Infinity)) fail('too_long', column);
    return value;
  };
  /** A cell read by `parse`: null when empty or unreadable, with the reason recorded. */
  const read = <T>(
    column: ExpenseImportColumn,
    code: string,
    parse: (value: string) => T | undefined,
  ): T | null => {
    const value = text(column);
    if (value === '') return null;
    const parsed = parse(value);
    if (parsed === undefined) fail(code, column);
    return parsed ?? null;
  };
  const money = (value: string) => {
    const p = parsePounds(value);
    return p !== undefined && p <= MAX_PENCE ? p : undefined;
  };

  // In the template's column order, so a row's errors read left to right.
  const company = text('company');
  const companyId = lookups.companies.get(importNameKey(company)) ?? null;
  if (company !== '' && companyId === null) fail('unknown_company', 'company');
  const supplier = text('supplier');
  const supplierVatNumber = text('supplier_vat_number');
  // As in the form; a pasted table often marks an empty cell with a dash.
  if (supplierVatNumber.length === 1) fail('invalid_vat_number', 'supplier_vat_number');
  const invoiceNumber = text('invoice_number');
  const invoiceDate = read('invoice_date', 'invalid_date', parseDay);
  if (invoiceDate !== null && pastRetention(invoiceDate, lookups.today)) {
    fail('too_old', 'invoice_date');
  } else if (
    invoiceDate !== null &&
    lookups.filed.some(
      (p) => p.companyId === companyId && p.from <= invoiceDate && invoiceDate <= p.to,
    )
  ) {
    fail('period_filed', 'invoice_date');
  }
  const dueDate = read('due_date', 'invalid_date', parseDay);
  const category = text('category');
  if (lookups.systemCategories.has(importNameKey(category))) fail('system_category', 'category');
  const description = text('description');
  const amount = read('amount', 'invalid_amount', money);
  const includesVat = read('amount_includes_vat', 'invalid_flag', parseFlag);
  const rateBp = read('vat_rate', 'invalid_rate', parseRate);
  const typedVat = read('vat_amount', 'invalid_amount', money);
  const status = read('status', 'invalid_status', (v) => {
    const s = v.toLowerCase();
    return s === 'paid' || s === 'unpaid' ? s : undefined;
  });
  const paidDate = read('paid_date', 'invalid_date', parseDay);
  if (status === 'paid' && cell('paid_date') === '') fail('required', 'paid_date');
  if (status === 'unpaid' && paidDate !== null) fail('paid_date_unpaid', 'paid_date');

  const basis: VatBasis | null =
    includesVat === null ? null : includesVat ? 'inclusive' : 'exclusive';
  let amounts: ExpenseAmounts | null = null;
  if (amount !== null && basis !== null && rateBp !== null) {
    // IMP-3, AT-20: the invoice's VAT may differ from the calculated one by a penny, no more.
    const gap = typedVat === null ? 0n : typedVat - calculatedVat(basis, amount, rateBp);
    if (gap > 1n || gap < -1n || (basis === 'inclusive' && (typedVat ?? 0n) > amount)) {
      fail('vat_mismatch', 'vat_amount');
    } else {
      const result = expenseAmounts({ basis, amount, rateBp, vat: typedVat });
      if (result.gross > MAX_PENCE) fail('invalid_amount', 'amount');
      else amounts = result;
    }
  }
  return {
    line: record.line,
    kept: true,
    company,
    companyId,
    supplier,
    supplierVatNumber: supplierVatNumber || null,
    invoiceNumber: invoiceNumber || null,
    invoiceDate,
    dueDate,
    category,
    description: description || null,
    basis,
    rateBp,
    net: amounts?.net ?? null,
    vat: amounts?.vat ?? null,
    gross: amounts?.gross ?? null,
    vatEdited: amounts?.vatEdited ?? false,
    status,
    paidDate,
    errors,
    warnings: [],
  };
}

/** Compares the kept rows with what is saved and with the kept rows above them (IMP-3). */
function markDuplicates(rows: readonly ImportRow[], lookups: ImportLookups): void {
  const invoices = new Set(lookups.existingInvoices);
  const amounts = new Set(lookups.existingAmounts);
  for (const row of rows) {
    if (row.supplier === '') continue;
    const invoice =
      row.invoiceNumber === null ? null : importInvoiceKey(row.supplier, row.invoiceNumber);
    const amount =
      row.invoiceDate === null || row.gross === null
        ? null
        : importAmountKey(row.supplier, row.invoiceDate, row.gross);
    if (invoice !== null && invoices.has(invoice)) {
      row.errors.push({ code: 'duplicate_invoice', column: 'invoice_number' });
    } else if (amount !== null && amounts.has(amount)) {
      row.warnings.push({ code: 'possible_duplicate', column: null });
    }
    if (invoice !== null) invoices.add(invoice);
    if (amount !== null) amounts.add(amount);
  }
}

/** Reads and checks an import. Nothing may be saved unless `canCommit` is true. */
export function checkExpenseImport(
  input: { text: string; format: 'csv' | 'tsv'; dropLines: readonly number[] },
  lookups: ImportLookups,
): ImportPreview {
  const refused = (headerErrors: ImportIssue[]): ImportPreview => ({
    headerErrors,
    rows: [],
    keptRows: 0,
    errorRows: 0,
    canCommit: false,
  });
  let parsed;
  try {
    parsed = parseCsv(input.text, input.format === 'tsv' ? '\t' : ',');
  } catch {
    return refused([{ code: 'bad_csv', column: null }]);
  }
  const known: readonly string[] = EXPENSE_IMPORT_COLUMNS;
  const { header } = parsed;
  const headerErrors = [
    ...REQUIRED_COLUMNS.filter((c) => !header.includes(c)).map((column) => ({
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
  if (headerErrors.length > 0) return refused(headerErrors);
  if (parsed.rows.length === 0) return refused([{ code: 'no_rows', column: null }]);
  if (parsed.rows.length > EXPENSE_IMPORT_MAX_ROWS) {
    return refused([{ code: 'too_many_rows', column: null }]);
  }
  const columns = new Map(header.map((name, i) => [name, i]));
  const dropped = new Set(input.dropLines);
  const rows = parsed.rows.map((record) => ({
    ...checkRow(record, columns, lookups),
    kept: !dropped.has(record.line),
  }));
  const kept = rows.filter((row) => row.kept);
  markDuplicates(kept, lookups);
  const errorRows = kept.filter((row) => row.errors.length > 0).length;
  return {
    headerErrors: [],
    rows,
    keptRows: kept.length,
    errorRows,
    canCommit: kept.length > 0 && errorRows === 0,
  };
}
