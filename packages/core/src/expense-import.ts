import type { VatBasis } from './expense-vat.ts';
import type { Pence } from './money.ts';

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

export const importInvoiceKey: (supplier: string, invoiceNumber: string) => string = () =>
  'not built';

export const importAmountKey: (
  supplier: string,
  invoiceDate: string,
  gross: bigint,
) => string = () => 'not built';

export const checkExpenseImport: (
  input: { text: string; format: 'csv' | 'tsv'; dropLines: readonly number[] },
  lookups: ImportLookups,
) => ImportPreview = () => {
  throw new Error('T-1601: not built');
};
