import type { Pence, TenantContext, VatBasis } from '@omnibridge/core';
import type { Kysely } from 'kysely';
import type { AuditActor } from './audit.ts';
import type { WorkspaceDataKeys } from './data-keys.ts';
import type { MainDb } from './schema.ts';

/*
 * M16 Finance I in db-main (T-1601, ADR-102): expense categories, suppliers, expenses and their
 * attachments (EXP-1 to EXP-7).
 *
 * Expenses are company-scoped and suppliers and categories are shared by the workspace
 * (ARCHITECTURE 6.1). Every change writes its audit event in the same transaction (FIN-3). An
 * expense never touches stock (EXP-7) and holds no buyer details (FIN-4).
 */

/** Who makes a change, for the audit log. */
export interface FinanceActor {
  actor: AuditActor;
  ip?: string;
}

export type FinanceRefusal =
  | 'not_found'
  | 'reason_required'
  | 'no_purchasing_company'
  | 'same_company'
  | 'system_category'
  | 'duplicate_name'
  | 'paid_date_required'
  | 'paid_date_unpaid'
  | 'vat_above_gross'
  | 'amount_too_large';

/** A finance change that breaks a rule; nothing is saved. */
export class FinanceRefused extends Error {
  readonly code: FinanceRefusal;
  constructor(code: FinanceRefusal) {
    super(`Finance change refused: ${code}`);
    this.name = 'FinanceRefused';
    this.code = code;
  }
}

export interface NamedRow {
  id: string;
  name: string;
}

/** Picked from the list, or typed (EXP-2). */
export type NamedChoice = { id: string } | { name: string };

export interface CategoryRow extends NamedRow {
  system: boolean;
}

export interface SupplierRow extends NamedRow {
  vatNumber: string | null;
  hasBankDetails: boolean;
  createdAt: Date;
}

/** EXP-3: held only as ciphertext; admins only. */
export interface BankDetails {
  accountName: string;
  sortCode: string;
  accountNumber: string;
  iban: string | null;
}

export interface MoneyInput {
  basis: VatBasis;
  amount: Pence;
  rateBp: number;
  vat?: Pence | null;
}

export type ExpenseStatus = 'unpaid' | 'paid';

export interface ExpenseInput {
  /** The purchasing company when left out (EXP-4). */
  companyId?: string;
  reason?: string;
  supplier: NamedChoice;
  category: NamedChoice;
  invoiceDate: string;
  dueDate?: string | null;
  money: MoneyInput;
  invoiceNumber?: string | null;
  supplierVatNumber?: string | null;
  notes?: string | null;
  status: ExpenseStatus;
  paidDate?: string | null;
}

export type ExpensePatch = Partial<Omit<ExpenseInput, 'companyId' | 'reason'>>;

export interface ExpenseRow {
  id: string;
  companyId: string;
  supplier: NamedRow;
  category: NamedRow;
  invoiceDate: string;
  dueDate: string | null;
  basis: VatBasis;
  net: bigint;
  vat: bigint;
  gross: bigint;
  vatRateBp: number;
  vatEdited: boolean;
  invoiceNumber: string | null;
  supplierVatNumber: string | null;
  status: ExpenseStatus;
  paidDate: string | null;
  notes: string | null;
  attachmentCount: number;
  recurringId: string | null;
  overdue: boolean;
  createdAt: Date;
  updatedAt: Date;
}

export interface ExpenseFilter {
  companyId?: string;
  status?: ExpenseStatus;
  supplierId?: string;
  categoryId?: string;
  /** Inclusive London days on the invoice date. */
  from?: string;
  to?: string;
  overdue?: boolean;
  /** How the supplier name or invoice number starts, any case. */
  q?: string;
}

export interface AttachmentRow {
  id: string;
  fileId: string;
  filename: string;
  contentType: 'application/pdf' | 'image/png' | 'image/jpeg';
  sizeBytes: number;
  state: 'scanning' | 'clean' | 'infected' | 'scan_failed';
  uploadedAt: Date;
}

export interface HistoryEntry {
  at: Date;
  action: 'created' | 'edited' | 'deleted' | 'company_moved' | 'paid';
  userName: string | null;
  reason: string | null;
  changes: { field: string; before: string | null; after: string | null }[];
}

export interface ExpenseDetail extends ExpenseRow {
  attachments: AttachmentRow[];
  history: HistoryEntry[];
}

export interface PageSlice {
  offset: number;
  limit: number;
}

export interface FinanceOptions {
  dataKeys: WorkspaceDataKeys;
  now?: () => Date;
}

/** The finance tables, behind forced RLS. Not built yet: T-1601's tests come first. */
export class FinanceRepository {
  readonly #db: Kysely<MainDb>;
  readonly #options: FinanceOptions;

  constructor(db: Kysely<MainDb>, options: FinanceOptions) {
    this.#db = db;
    this.#options = options;
  }

  #pending(...args: readonly unknown[]): Promise<never> {
    return Promise.reject(
      new Error(`not built: ${String(args.length)} ${typeof this.#db} ${typeof this.#options}`),
    );
  }

  listCategories(ctx: TenantContext): Promise<CategoryRow[]> {
    return this.#pending(ctx);
  }

  listSuppliers(
    ctx: TenantContext,
    filter: { q?: string },
    page: PageSlice,
    countUpTo: number,
  ): Promise<{ items: SupplierRow[]; total: number }> {
    return this.#pending(ctx, filter, page, countUpTo);
  }

  createSupplier(
    ctx: TenantContext,
    by: FinanceActor,
    input: { name: string; vatNumber: string | null },
  ): Promise<SupplierRow> {
    return this.#pending(ctx, by, input);
  }

  updateSupplier(
    ctx: TenantContext,
    by: FinanceActor,
    id: string,
    patch: { name?: string; vatNumber?: string | null },
  ): Promise<SupplierRow> {
    return this.#pending(ctx, by, id, patch);
  }

  bankDetails(ctx: TenantContext, id: string): Promise<BankDetails | null> {
    return this.#pending(ctx, id);
  }

  setBankDetails(
    ctx: TenantContext,
    by: FinanceActor,
    id: string,
    details: BankDetails | null,
  ): Promise<SupplierRow> {
    return this.#pending(ctx, by, id, details);
  }

  listExpenses(
    ctx: TenantContext,
    filter: ExpenseFilter,
    page: PageSlice,
    countUpTo: number,
  ): Promise<{
    items: ExpenseRow[];
    total: number;
    totals: { net: bigint; vat: bigint; gross: bigint };
  }> {
    return this.#pending(ctx, filter, page, countUpTo);
  }

  getExpense(ctx: TenantContext, id: string): Promise<ExpenseDetail> {
    return this.#pending(ctx, id);
  }

  createExpense(ctx: TenantContext, by: FinanceActor, input: ExpenseInput): Promise<ExpenseRow> {
    return this.#pending(ctx, by, input);
  }

  updateExpense(
    ctx: TenantContext,
    by: FinanceActor,
    id: string,
    patch: ExpensePatch,
  ): Promise<ExpenseRow> {
    return this.#pending(ctx, by, id, patch);
  }

  moveExpense(
    ctx: TenantContext,
    by: FinanceActor,
    id: string,
    companyId: string,
    reason: string,
  ): Promise<ExpenseRow> {
    return this.#pending(ctx, by, id, companyId, reason);
  }

  deleteExpense(ctx: TenantContext, by: FinanceActor, id: string): Promise<void> {
    return this.#pending(ctx, by, id);
  }

  addAttachment(
    ctx: TenantContext,
    by: FinanceActor,
    expenseId: string,
    file: { fileId: string; filename: string },
  ): Promise<AttachmentRow> {
    return this.#pending(ctx, by, expenseId, file);
  }

  deleteAttachment(
    ctx: TenantContext,
    by: FinanceActor,
    expenseId: string,
    attachmentId: string,
  ): Promise<void> {
    return this.#pending(ctx, by, expenseId, attachmentId);
  }
}
