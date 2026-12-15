import { randomUUID } from 'node:crypto';
import {
  expenseAmounts,
  importNameKey,
  londonDate,
  type AuditValue,
  type ExpenseAmounts,
  type Pence,
  type TenantContext,
  type VatBasis,
} from '@omnibridge/core';
import type { FieldAad } from '@omnibridge/crypto';
import { sql, type Kysely, type RawBuilder, type Transaction } from 'kysely';
import { AuditLog, type AuditActor, type AuditEvent } from './audit.ts';
import type { WorkspaceDataKeys } from './data-keys.ts';
import { pgCode } from './errors.ts';
import type { MainDb } from './schema.ts';
import { withBoundTenant, withTenantTransaction } from './tenant.ts';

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

/** The finance tables, behind forced RLS. Every write runs in one transaction with its audit. */
export class FinanceRepository {
  readonly #db: Kysely<MainDb>;
  readonly #dataKeys: WorkspaceDataKeys;
  readonly #audit: AuditLog;
  readonly #now: () => Date;

  constructor(db: Kysely<MainDb>, options: FinanceOptions) {
    this.#db = db;
    this.#dataKeys = options.dataKeys;
    this.#audit = new AuditLog(db);
    this.#now = options.now ?? (() => new Date());
  }

  // ---- Categories and suppliers (EXP-2, EXP-3) -------------------------------------------------

  /** By name; the system categories are marked. */
  listCategories(ctx: TenantContext): Promise<CategoryRow[]> {
    return withTenantTransaction(this.#db, ctx, async (trx) => {
      await seedCategories(trx, ctx);
      const { rows } = await sql<{ id: string; name: string; system: boolean }>`
        SELECT id, name, system_kind IS NOT NULL AS system FROM app.expense_categories
         WHERE workspace_id = ${ctx.workspaceId}::uuid ORDER BY name_key, id`.execute(trx);
      return rows;
    });
  }

  listSuppliers(
    ctx: TenantContext,
    filter: { q?: string },
    page: PageSlice,
    countUpTo: number,
  ): Promise<{ items: SupplierRow[]; total: number }> {
    return withTenantTransaction(this.#db, ctx, async (trx) => {
      const where =
        filter.q === undefined
          ? sql`s.workspace_id = ${ctx.workspaceId}::uuid`
          : sql`s.workspace_id = ${ctx.workspaceId}::uuid
                AND s.name_key LIKE ${startsWith(importNameKey(filter.q))}`;
      const { rows } = await sql<SupplierDbRow>`
        SELECT ${SUPPLIER_COLUMNS} FROM app.suppliers s WHERE ${where}
         ORDER BY s.name_key, s.id LIMIT ${page.limit} OFFSET ${page.offset}`.execute(trx);
      const { rows: count } = await sql<{ n: string }>`
        SELECT count(*) AS n FROM (SELECT 1 FROM app.suppliers s WHERE ${where}
         LIMIT ${countUpTo}) AS c`.execute(trx);
      return { items: rows.map(toSupplier), total: Number(count[0]?.n ?? 0) };
    });
  }

  createSupplier(
    ctx: TenantContext,
    by: FinanceActor,
    input: { name: string; vatNumber: string | null },
  ): Promise<SupplierRow> {
    return withBoundTenant(this.#db, ctx, async (trx, bound) => {
      const { id, created } = await this.#addSupplier(trx, bound, by, input.name, input.vatNumber);
      if (!created) throw new FinanceRefused('duplicate_name');
      return readSupplier(trx, bound, id);
    });
  }

  updateSupplier(
    ctx: TenantContext,
    by: FinanceActor,
    id: string,
    patch: { name?: string; vatNumber?: string | null },
  ): Promise<SupplierRow> {
    return withBoundTenant(this.#db, ctx, async (trx, bound) => {
      const before = await readSupplier(trx, bound, id, true);
      const name = patch.name === undefined ? before.name : cleanName(patch.name);
      const vatNumber = patch.vatNumber === undefined ? before.vatNumber : patch.vatNumber;
      if (name === before.name && vatNumber === before.vatNumber) return before;
      try {
        await sql`
          UPDATE app.suppliers
             SET name = ${name}, name_key = ${importNameKey(name)}, vat_number = ${vatNumber}
           WHERE workspace_id = ${bound.workspaceId}::uuid AND id = ${id}::uuid`.execute(trx);
      } catch (err) {
        if (pgCode(err) === '23505') throw new FinanceRefused('duplicate_name');
        throw err;
      }
      await this.#audit.record(bound, {
        action: 'supplier.edited',
        ...by,
        entityId: id,
        before: { name: before.name, vat_number: before.vatNumber },
        after: { name, vat_number: vatNumber },
      });
      return { ...before, name, vatNumber };
    });
  }

  /** EXP-3: for admins only (the route says so). Null when the supplier has none. */
  bankDetails(ctx: TenantContext, id: string): Promise<BankDetails | null> {
    return withTenantTransaction(this.#db, ctx, async (trx) => {
      const { rows } = await sql<{ bank_details: Buffer | null; bank_key_version: string | null }>`
        SELECT bank_details, bank_key_version FROM app.suppliers
         WHERE workspace_id = ${ctx.workspaceId}::uuid AND id = ${id}::uuid`.execute(trx);
      const row = rows[0];
      if (row === undefined) throw new FinanceRefused('not_found');
      if (row.bank_details === null || row.bank_key_version === null) return null;
      const key = await this.#dataKeys.version(trx, ctx, row.bank_key_version);
      const opened = key.decrypt(row.bank_details, bankAad(ctx, id)).toString('utf8');
      return JSON.parse(opened) as BankDetails;
    });
  }

  /** EXP-3: sealed under the workspace's data key and bound to this supplier; null clears them. */
  setBankDetails(
    ctx: TenantContext,
    by: FinanceActor,
    id: string,
    details: BankDetails | null,
  ): Promise<SupplierRow> {
    return withBoundTenant(this.#db, ctx, async (trx, bound) => {
      const before = await readSupplier(trx, bound, id, true);
      if (details === null) {
        await sql`
          UPDATE app.suppliers SET bank_details = NULL, bank_key_version = NULL
           WHERE workspace_id = ${bound.workspaceId}::uuid AND id = ${id}::uuid`.execute(trx);
      } else {
        const key = await this.#dataKeys.active(trx, bound);
        const { accountName, sortCode, accountNumber, iban } = details;
        const sealed = key.encrypt(
          JSON.stringify({ accountName, sortCode, accountNumber, iban }),
          bankAad(bound, id),
        );
        await sql`
          UPDATE app.suppliers SET bank_details = ${sealed}, bank_key_version = ${key.version}
           WHERE workspace_id = ${bound.workspaceId}::uuid AND id = ${id}::uuid`.execute(trx);
      }
      // A replacement reads true to true here: the event itself says the details changed.
      await this.#audit.record(bound, {
        action: 'supplier.bank_details_changed',
        ...by,
        entityId: id,
        before: { has_bank_details: before.hasBankDetails },
        after: { has_bank_details: details !== null },
      });
      return { ...before, hasBankDetails: details !== null };
    });
  }

  // ---- Expenses (EXP-1, EXP-4) -----------------------------------------------------------------

  /** Newest invoice first. The totals are those of every matching row (FIN-2). */
  listExpenses(
    ctx: TenantContext,
    filter: ExpenseFilter,
    page: PageSlice,
  ): Promise<{
    items: ExpenseRow[];
    total: number;
    totals: { net: bigint; vat: bigint; gross: bigint };
  }> {
    return withTenantTransaction(this.#db, ctx, async (trx) => {
      const today = londonDate(this.#now());
      // Another workspace's company, or one the user may not see, is not there at all.
      if (
        filter.companyId !== undefined &&
        (await visibleCompany(trx, ctx, filter.companyId)) === undefined
      ) {
        throw new FinanceRefused('not_found');
      }
      const where = expenseWhere(ctx, filter, today);
      const { rows } = await sql<ExpenseDbRow>`
        SELECT ${EXPENSE_COLUMNS} FROM ${EXPENSE_FROM} WHERE ${where}
         ORDER BY e.invoice_date DESC, e.id LIMIT ${page.limit} OFFSET ${page.offset}`.execute(trx);
      const { rows: sums } = await sql<{ n: string; net: string; vat: string; gross: string }>`
        SELECT count(*) AS n, coalesce(sum(e.net_pence), 0)::text AS net,
               coalesce(sum(e.vat_pence), 0)::text AS vat,
               coalesce(sum(e.gross_pence), 0)::text AS gross
          FROM ${EXPENSE_FROM} WHERE ${where}`.execute(trx);
      const sum = one(sums);
      return {
        items: rows.map((r) => toExpense(r, today)),
        total: Number(sum.n),
        totals: { net: BigInt(sum.net), vat: BigInt(sum.vat), gross: BigInt(sum.gross) },
      };
    });
  }

  getExpense(ctx: TenantContext, id: string): Promise<ExpenseDetail> {
    return withBoundTenant(this.#db, ctx, async (trx, bound) => {
      const expense = await this.#read(trx, bound, id);
      const { rows } = await sql<AttachmentDbRow>`
        SELECT ${ATTACHMENT_COLUMNS} FROM ${ATTACHMENT_FROM}
         WHERE a.workspace_id = ${bound.workspaceId}::uuid AND a.expense_id = ${id}::uuid
         ORDER BY a.uploaded_at, a.id`.execute(trx);
      const { items } = await this.#audit.list(
        bound,
        { entityType: 'finance_record', entityId: id },
        { limit: HISTORY_LIMIT },
      );
      return {
        ...expense,
        attachments: rows.map(toAttachment),
        history: items.map((e) => toHistory(e, bound.companyIds)),
      };
    });
  }

  createExpense(ctx: TenantContext, by: FinanceActor, input: ExpenseInput): Promise<ExpenseRow> {
    return withBoundTenant(this.#db, ctx, async (trx, bound) => {
      const companyId = await bookedCompany(trx, bound, input.companyId, input.reason);
      const money = amounts(input.money);
      const paidDate = checkPaid(input.status, input.paidDate ?? null);
      const vatNumber = text(input.supplierVatNumber);
      const supplierId = await this.#supplier(trx, bound, by, input.supplier, vatNumber);
      const categoryId = await this.#category(trx, bound, by, input.category);
      const id = randomUUID();
      const now = this.#now();
      await sql`
        INSERT INTO app.expenses (workspace_id, id, company_id, supplier_id, category_id,
          invoice_date, due_date, basis, net_pence, vat_pence, gross_pence, vat_rate_bp, vat_edited,
          invoice_number, supplier_vat_number, status, paid_date, notes, created_at, updated_at)
        VALUES (${bound.workspaceId}::uuid, ${id}::uuid, ${companyId}::uuid, ${supplierId}::uuid,
          ${categoryId}::uuid, ${input.invoiceDate}::date, ${input.dueDate ?? null}::date,
          ${input.money.basis}, ${money.net}, ${money.vat}, ${money.gross}, ${money.rateBp},
          ${money.vatEdited}, ${text(input.invoiceNumber)}, ${vatNumber}, ${input.status},
          ${paidDate}::date, ${text(input.notes)}, ${now}, ${now})`.execute(trx);
      const row = await this.#read(trx, bound, id);
      await this.#audit.record(bound, {
        action: 'finance.created',
        ...by,
        entityId: id,
        after: auditValues(row),
        ...(input.reason === undefined ? {} : { reason: input.reason }),
      });
      return row;
    });
  }

  /** The company never changes here: that is `moveExpense` (EXP-4). */
  updateExpense(
    ctx: TenantContext,
    by: FinanceActor,
    id: string,
    patch: ExpensePatch,
  ): Promise<ExpenseRow> {
    return withBoundTenant(this.#db, ctx, async (trx, bound) => {
      const before = await this.#read(trx, bound, id, true);
      const status = patch.status ?? before.status;
      const heldPaidDate = status === 'paid' ? before.paidDate : null;
      const paidDate = checkPaid(
        status,
        patch.paidDate === undefined ? heldPaidDate : patch.paidDate,
      );
      const money =
        patch.money === undefined
          ? { ...before, rateBp: before.vatRateBp }
          : { basis: patch.money.basis, ...amounts(patch.money) };
      const supplierId =
        patch.supplier === undefined
          ? before.supplier.id
          : await this.#supplier(trx, bound, by, patch.supplier, text(patch.supplierVatNumber));
      const categoryId =
        patch.category === undefined
          ? before.category.id
          : await this.#category(trx, bound, by, patch.category);
      const invoiceDate = patch.invoiceDate ?? before.invoiceDate;
      const keep = (next: string | null | undefined, old: string | null) =>
        next === undefined ? old : text(next);
      await sql`
        UPDATE app.expenses
           SET supplier_id = ${supplierId}::uuid, category_id = ${categoryId}::uuid,
               invoice_date = ${invoiceDate}::date,
               due_date = ${keep(patch.dueDate, before.dueDate)}::date,
               basis = ${money.basis}, net_pence = ${money.net}, vat_pence = ${money.vat},
               gross_pence = ${money.gross}, vat_rate_bp = ${money.rateBp},
               vat_edited = ${money.vatEdited},
               invoice_number = ${keep(patch.invoiceNumber, before.invoiceNumber)},
               supplier_vat_number = ${keep(patch.supplierVatNumber, before.supplierVatNumber)},
               notes = ${keep(patch.notes, before.notes)},
               status = ${status}, paid_date = ${paidDate}::date, updated_at = ${this.#now()}
         WHERE workspace_id = ${bound.workspaceId}::uuid AND id = ${id}::uuid`.execute(trx);
      if (invoiceDate !== before.invoiceDate) await keepFilesSixYears(trx, bound, id);
      const row = await this.#read(trx, bound, id);
      if (changed(before, row)) {
        await this.#audit.record(bound, {
          action:
            before.status === 'unpaid' && row.status === 'paid' ? 'finance.paid' : 'finance.edited',
          ...by,
          entityId: id,
          before: auditValues(before),
          after: auditValues(row),
        });
      }
      return row;
    });
  }

  /** EXP-4: needs a typed reason, and both companies in the caller's scope (PERM-3). */
  moveExpense(
    ctx: TenantContext,
    by: FinanceActor,
    id: string,
    companyId: string,
    reason: string,
  ): Promise<ExpenseRow> {
    return withBoundTenant(this.#db, ctx, async (trx, bound) => {
      if (reason.trim() === '') throw new FinanceRefused('reason_required');
      const before = await this.#read(trx, bound, id, true);
      if ((await visibleCompany(trx, bound, companyId)) === undefined) {
        throw new FinanceRefused('not_found');
      }
      if (before.companyId === companyId) throw new FinanceRefused('same_company');
      await sql`
        UPDATE app.expenses SET company_id = ${companyId}::uuid, updated_at = ${this.#now()}
         WHERE workspace_id = ${bound.workspaceId}::uuid AND id = ${id}::uuid`.execute(trx);
      await this.#audit.record(bound, {
        action: 'finance.company_moved',
        ...by,
        entityId: id,
        before: { company_id: before.companyId },
        after: { company_id: companyId },
        reason,
      });
      return this.#read(trx, bound, id);
    });
  }

  /**
   * Deletes the expense with its attachments. Their files become due for deletion at once, and the
   * daily purge removes the bytes: a file store cannot roll back with the transaction.
   */
  deleteExpense(ctx: TenantContext, by: FinanceActor, id: string): Promise<void> {
    return withBoundTenant(this.#db, ctx, async (trx, bound) => {
      const before = await this.#read(trx, bound, id, true);
      await sql`
        UPDATE app.files f SET delete_after = ${this.#now()}
          FROM app.expense_attachments a
         WHERE a.workspace_id = ${bound.workspaceId}::uuid AND a.expense_id = ${id}::uuid
           AND f.workspace_id = a.workspace_id AND f.id = a.file_id`.execute(trx);
      await sql`
        DELETE FROM app.expenses
         WHERE workspace_id = ${bound.workspaceId}::uuid AND id = ${id}::uuid`.execute(trx);
      await this.#audit.record(bound, {
        action: 'finance.deleted',
        ...by,
        entityId: id,
        before: auditValues(before),
      });
    });
  }

  // ---- Attachments (EXP-6) ---------------------------------------------------------------------

  /** Links an uploaded file to the expense and keeps it 6 years from the invoice date. */
  addAttachment(
    ctx: TenantContext,
    by: FinanceActor,
    expenseId: string,
    file: { fileId: string; filename: string },
  ): Promise<AttachmentRow> {
    return withBoundTenant(this.#db, ctx, async (trx, bound) => {
      const expense = await this.#read(trx, bound, expenseId, true);
      const id = randomUUID();
      await sql`
        INSERT INTO app.expense_attachments (workspace_id, id, company_id, expense_id, file_id,
          filename, uploaded_at)
        VALUES (${bound.workspaceId}::uuid, ${id}::uuid, ${expense.companyId}::uuid,
          ${expenseId}::uuid, ${file.fileId}::uuid, ${file.filename}, ${this.#now()})`.execute(trx);
      await keepFilesSixYears(trx, bound, expenseId);
      await this.#audit.record(bound, {
        action: 'finance.edited',
        ...by,
        entityId: expenseId,
        after: { attachment: file.filename },
      });
      return readAttachment(trx, bound, expenseId, id);
    });
  }

  getAttachment(
    ctx: TenantContext,
    expenseId: string,
    attachmentId: string,
  ): Promise<AttachmentRow> {
    return withTenantTransaction(this.#db, ctx, (trx) =>
      readAttachment(trx, ctx, expenseId, attachmentId),
    );
  }

  /** The file is no longer readable through the expense, and goes at the next daily purge. */
  deleteAttachment(
    ctx: TenantContext,
    by: FinanceActor,
    expenseId: string,
    attachmentId: string,
  ): Promise<void> {
    return withBoundTenant(this.#db, ctx, async (trx, bound) => {
      const attachment = await readAttachment(trx, bound, expenseId, attachmentId);
      await sql`
        DELETE FROM app.expense_attachments
         WHERE workspace_id = ${bound.workspaceId}::uuid
           AND id = ${attachmentId}::uuid`.execute(trx);
      await sql`
        UPDATE app.files SET delete_after = ${this.#now()}
         WHERE workspace_id = ${bound.workspaceId}::uuid
           AND id = ${attachment.fileId}::uuid`.execute(trx);
      await this.#audit.record(bound, {
        action: 'finance.edited',
        ...by,
        entityId: expenseId,
        before: { attachment: attachment.filename },
      });
    });
  }

  // ---- Inside a transaction --------------------------------------------------------------------

  async #read(trx: Trx, ctx: TenantContext, id: string, lock = false): Promise<ExpenseRow> {
    const { rows } = await sql<ExpenseDbRow>`
      SELECT ${EXPENSE_COLUMNS} FROM ${EXPENSE_FROM}
       WHERE e.workspace_id = ${ctx.workspaceId}::uuid AND e.id = ${id}::uuid
       ${lock ? sql`FOR UPDATE OF e` : sql``}`.execute(trx);
    const row = rows[0];
    if (row === undefined) throw new FinanceRefused('not_found');
    return toExpense(row, londonDate(this.#now()));
  }

  /** EXP-2: the picked supplier, the one of that name, or a new one. */
  async #supplier(
    trx: Trx,
    ctx: TenantContext,
    by: FinanceActor,
    choice: NamedChoice,
    vatNumber: string | null,
  ): Promise<string> {
    if ('id' in choice) return (await readSupplier(trx, ctx, choice.id)).id;
    return (await this.#addSupplier(trx, ctx, by, choice.name, vatNumber)).id;
  }

  async #addSupplier(
    trx: Trx,
    ctx: TenantContext,
    by: FinanceActor,
    typed: string,
    vatNumber: string | null,
  ): Promise<{ id: string; created: boolean }> {
    const name = cleanName(typed);
    const { rows } = await sql<{ id: string }>`
      INSERT INTO app.suppliers (workspace_id, id, name, name_key, vat_number)
      VALUES (${ctx.workspaceId}::uuid, ${randomUUID()}::uuid, ${name}, ${importNameKey(name)},
              ${vatNumber})
      ON CONFLICT (workspace_id, name_key) DO NOTHING RETURNING id`.execute(trx);
    const added = rows[0];
    if (added === undefined) {
      const { rows: found } = await sql<{ id: string }>`
        SELECT id FROM app.suppliers WHERE workspace_id = ${ctx.workspaceId}::uuid
           AND name_key = ${importNameKey(name)}`.execute(trx);
      return { id: one(found).id, created: false };
    }
    await this.#audit.record(ctx, {
      action: 'supplier.created',
      ...by,
      entityId: added.id,
      after: { name, vat_number: vatNumber },
    });
    return { id: added.id, created: true };
  }

  /** EXP-2: as for suppliers. Payroll and Intercompany are never chosen. */
  async #category(
    trx: Trx,
    ctx: TenantContext,
    by: FinanceActor,
    choice: NamedChoice,
  ): Promise<string> {
    await seedCategories(trx, ctx);
    const match =
      'id' in choice ? sql`id = ${choice.id}::uuid` : sql`name_key = ${importNameKey(choice.name)}`;
    const find = async () => {
      const { rows } = await sql<{ id: string; system_kind: string | null }>`
        SELECT id, system_kind FROM app.expense_categories
         WHERE workspace_id = ${ctx.workspaceId}::uuid AND ${match}`.execute(trx);
      return rows[0];
    };
    const found = await find();
    if (found !== undefined) {
      if (found.system_kind !== null) throw new FinanceRefused('system_category');
      return found.id;
    }
    if ('id' in choice) throw new FinanceRefused('not_found');
    const name = cleanName(choice.name);
    const { rows } = await sql<{ id: string }>`
      INSERT INTO app.expense_categories (workspace_id, id, name, name_key)
      VALUES (${ctx.workspaceId}::uuid, ${randomUUID()}::uuid, ${name}, ${importNameKey(name)})
      ON CONFLICT (workspace_id, name_key) DO NOTHING RETURNING id`.execute(trx);
    const added = rows[0];
    // Someone else typed the same name at the same moment: theirs is the one.
    if (added === undefined) return one([await find()]).id;
    await this.#audit.record(ctx, {
      action: 'finance.category_created',
      ...by,
      entityId: added.id,
      after: { name },
    });
    return added.id;
  }
}

type Trx = Transaction<MainDb>;

/** The last changes shown with an expense; the audit log itself keeps every one. */
const HISTORY_LIMIT = 200;
/** As the contract's money fields: £10,000,000.00. */
const MAX_PENCE = 1_000_000_000n;
/** The longest audit value (AUD-3). */
const AUDIT_TEXT = 500;

/** EXP-2. "Stock purchases" is by manufacturer: the manufacturer is the supplier. */
const SEED_CATEGORIES: readonly { name: string; system: 'payroll' | 'intercompany' | null }[] = [
  { name: 'Stock purchases', system: null },
  { name: 'Rent', system: null },
  { name: 'Utilities', system: null },
  { name: 'Packaging & consumables', system: null },
  { name: 'Postage & carriage', system: null },
  { name: 'Software & subscriptions', system: null },
  { name: 'Professional fees', system: null },
  { name: 'Other', system: null },
  { name: 'Payroll', system: 'payroll' },
  { name: 'Intercompany', system: 'intercompany' },
];

/** Adds the seed categories the first time a workspace needs them; after that it only looks. */
async function seedCategories(trx: Trx, ctx: TenantContext): Promise<void> {
  const { rows } = await sql`
    SELECT 1 FROM app.expense_categories
     WHERE workspace_id = ${ctx.workspaceId}::uuid AND system_kind = 'payroll'`.execute(trx);
  if (rows.length > 0) return;
  const values = SEED_CATEGORIES.map(
    (c) => sql`(${ctx.workspaceId}::uuid, ${randomUUID()}::uuid, ${c.name},
                ${importNameKey(c.name)}, ${c.system})`,
  );
  await sql`
    INSERT INTO app.expense_categories (workspace_id, id, name, name_key, system_kind)
    VALUES ${sql.join(values)} ON CONFLICT DO NOTHING`.execute(trx);
}

interface SupplierDbRow {
  id: string;
  name: string;
  vat_number: string | null;
  has_bank_details: boolean;
  created_at: Date;
}

const SUPPLIER_COLUMNS = sql`s.id, s.name, s.vat_number,
  s.bank_details IS NOT NULL AS has_bank_details, s.created_at`;

function toSupplier(r: SupplierDbRow): SupplierRow {
  return {
    id: r.id,
    name: r.name,
    vatNumber: r.vat_number,
    hasBankDetails: r.has_bank_details,
    createdAt: r.created_at,
  };
}

async function readSupplier(
  trx: Trx,
  ctx: TenantContext,
  id: string,
  lock = false,
): Promise<SupplierRow> {
  const { rows } = await sql<SupplierDbRow>`
    SELECT ${SUPPLIER_COLUMNS} FROM app.suppliers s
     WHERE s.workspace_id = ${ctx.workspaceId}::uuid AND s.id = ${id}::uuid
     ${lock ? sql`FOR UPDATE` : sql``}`.execute(trx);
  const row = rows[0];
  if (row === undefined) throw new FinanceRefused('not_found');
  return toSupplier(row);
}

function bankAad(ctx: TenantContext, supplierId: string): FieldAad {
  return {
    workspaceId: ctx.workspaceId,
    table: 'app.suppliers',
    column: 'bank_details',
    rowId: supplierId,
  };
}

/** A company the caller may see, or undefined (row-level security, PERM-3). */
async function visibleCompany(
  trx: Trx,
  ctx: TenantContext,
  id: string,
): Promise<{ purchasing: boolean } | undefined> {
  const { rows } = await sql<{ purchasing: boolean }>`
    SELECT is_purchasing_company AS purchasing FROM app.companies
     WHERE workspace_id = ${ctx.workspaceId}::uuid AND id = ${id}::uuid`.execute(trx);
  return rows[0];
}

/** EXP-4: the purchasing company unless another is named, which needs a reason. */
async function bookedCompany(
  trx: Trx,
  ctx: TenantContext,
  companyId: string | undefined,
  reason: string | undefined,
): Promise<string> {
  if (companyId !== undefined) {
    const company = await visibleCompany(trx, ctx, companyId);
    if (company === undefined) throw new FinanceRefused('not_found');
    if (!company.purchasing && (reason ?? '').trim() === '') {
      throw new FinanceRefused('reason_required');
    }
    return companyId;
  }
  const { rows } = await sql<{ id: string }>`
    SELECT id FROM app.companies
     WHERE workspace_id = ${ctx.workspaceId}::uuid AND is_purchasing_company
     ORDER BY created_at, id LIMIT 1`.execute(trx);
  const purchasing = rows[0];
  if (purchasing === undefined) throw new FinanceRefused('no_purchasing_company');
  return purchasing.id;
}

interface ExpenseDbRow {
  id: string;
  company_id: string;
  supplier_id: string;
  supplier: string;
  category_id: string;
  category: string;
  invoice_date: string;
  due_date: string | null;
  basis: VatBasis;
  net_pence: string;
  vat_pence: string;
  gross_pence: string;
  vat_rate_bp: number;
  vat_edited: boolean;
  invoice_number: string | null;
  supplier_vat_number: string | null;
  status: ExpenseStatus;
  paid_date: string | null;
  notes: string | null;
  attachment_count: string;
  recurring_id: string | null;
  created_at: Date;
  updated_at: Date;
}

const EXPENSE_COLUMNS = sql`e.id, e.company_id, e.supplier_id, s.name AS supplier, e.category_id,
  c.name AS category, e.invoice_date::text AS invoice_date, e.due_date::text AS due_date, e.basis,
  e.net_pence, e.vat_pence, e.gross_pence, e.vat_rate_bp, e.vat_edited, e.invoice_number,
  e.supplier_vat_number, e.status, e.paid_date::text AS paid_date, e.notes, e.recurring_id,
  e.created_at, e.updated_at,
  (SELECT count(*) FROM app.expense_attachments a
    WHERE a.workspace_id = e.workspace_id AND a.expense_id = e.id) AS attachment_count`;

const EXPENSE_FROM = sql`app.expenses e
  JOIN app.suppliers s ON s.workspace_id = e.workspace_id AND s.id = e.supplier_id
  JOIN app.expense_categories c ON c.workspace_id = e.workspace_id AND c.id = e.category_id`;

function toExpense(r: ExpenseDbRow, today: string): ExpenseRow {
  return {
    id: r.id,
    companyId: r.company_id,
    supplier: { id: r.supplier_id, name: r.supplier },
    category: { id: r.category_id, name: r.category },
    invoiceDate: r.invoice_date,
    dueDate: r.due_date,
    basis: r.basis,
    net: BigInt(r.net_pence),
    vat: BigInt(r.vat_pence),
    gross: BigInt(r.gross_pence),
    vatRateBp: r.vat_rate_bp,
    vatEdited: r.vat_edited,
    invoiceNumber: r.invoice_number,
    supplierVatNumber: r.supplier_vat_number,
    status: r.status,
    paidDate: r.paid_date,
    notes: r.notes,
    attachmentCount: Number(r.attachment_count),
    recurringId: r.recurring_id,
    overdue: r.status === 'unpaid' && r.due_date !== null && r.due_date < today,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

function expenseWhere(ctx: TenantContext, filter: ExpenseFilter, today: string) {
  const all: RawBuilder<unknown>[] = [sql`e.workspace_id = ${ctx.workspaceId}::uuid`];
  if (filter.companyId !== undefined) all.push(sql`e.company_id = ${filter.companyId}::uuid`);
  if (filter.status !== undefined) all.push(sql`e.status = ${filter.status}`);
  if (filter.supplierId !== undefined) all.push(sql`e.supplier_id = ${filter.supplierId}::uuid`);
  if (filter.categoryId !== undefined) all.push(sql`e.category_id = ${filter.categoryId}::uuid`);
  if (filter.from !== undefined) all.push(sql`e.invoice_date >= ${filter.from}::date`);
  if (filter.to !== undefined) all.push(sql`e.invoice_date <= ${filter.to}::date`);
  if (filter.overdue !== undefined) {
    const overdue = sql`(e.status = 'unpaid' AND e.due_date IS NOT NULL
                         AND e.due_date < ${today}::date)`;
    all.push(filter.overdue ? overdue : sql`NOT ${overdue}`);
  }
  if (filter.q !== undefined) {
    const start = startsWith(importNameKey(filter.q));
    all.push(sql`(s.name_key LIKE ${start} OR lower(e.invoice_number) LIKE ${start})`);
  }
  return sql.join(all, sql` AND `);
}

/** A LIKE pattern for "starts with"; a typed % or _ is an ordinary character. */
function startsWith(typed: string): string {
  return `${typed.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
}

interface AttachmentDbRow {
  id: string;
  file_id: string;
  filename: string;
  content_type: AttachmentRow['contentType'];
  size_bytes: string;
  state: AttachmentRow['state'];
  uploaded_at: Date;
}

const ATTACHMENT_COLUMNS = sql`a.id, a.file_id, a.filename, f.content_type, f.size_bytes, f.state,
  a.uploaded_at`;
const ATTACHMENT_FROM = sql`app.expense_attachments a
  JOIN app.files f ON f.workspace_id = a.workspace_id AND f.id = a.file_id`;

function toAttachment(r: AttachmentDbRow): AttachmentRow {
  return {
    id: r.id,
    fileId: r.file_id,
    filename: r.filename,
    contentType: r.content_type,
    sizeBytes: Number(r.size_bytes),
    state: r.state,
    uploadedAt: r.uploaded_at,
  };
}

async function readAttachment(
  trx: Trx,
  ctx: TenantContext,
  expenseId: string,
  id: string,
): Promise<AttachmentRow> {
  const { rows } = await sql<AttachmentDbRow>`
    SELECT ${ATTACHMENT_COLUMNS} FROM ${ATTACHMENT_FROM}
     WHERE a.workspace_id = ${ctx.workspaceId}::uuid AND a.id = ${id}::uuid
       AND a.expense_id = ${expenseId}::uuid`.execute(trx);
  const row = rows[0];
  if (row === undefined) throw new FinanceRefused('not_found');
  return toAttachment(row);
}

/**
 * EXP-6: its files go at midnight in London, 6 years after the invoice date. An infected one is
 * already due for deletion and stays so.
 */
async function keepFilesSixYears(trx: Trx, ctx: TenantContext, expenseId: string): Promise<void> {
  await sql`
    UPDATE app.files f
       SET delete_after = e.delete_after::timestamp AT TIME ZONE 'Europe/London'
      FROM app.expense_attachments a
      JOIN app.expenses e ON e.workspace_id = a.workspace_id AND e.id = a.expense_id
     WHERE a.workspace_id = ${ctx.workspaceId}::uuid AND a.expense_id = ${expenseId}::uuid
       AND f.workspace_id = a.workspace_id AND f.id = a.file_id
       AND f.state <> 'infected'`.execute(trx);
}

function amounts(money: MoneyInput): ExpenseAmounts {
  const typedVat = money.vat ?? null;
  if (money.basis === 'inclusive' && typedVat !== null && typedVat > money.amount) {
    throw new FinanceRefused('vat_above_gross');
  }
  const result = expenseAmounts(money);
  if (result.gross > MAX_PENCE) throw new FinanceRefused('amount_too_large');
  return result;
}

/** EXP-1: a paid expense has its paid date, an unpaid one has none. */
function checkPaid(status: ExpenseStatus, paidDate: string | null): string | null {
  if (status === 'paid' && paidDate === null) throw new FinanceRefused('paid_date_required');
  if (status === 'unpaid' && paidDate !== null) throw new FinanceRefused('paid_date_unpaid');
  return paidDate;
}

function cleanName(name: string): string {
  return name.trim().replace(/\s+/g, ' ');
}

/** Empty text is no text. */
function text(value: string | null | undefined): string | null {
  const trimmed = value?.trim() ?? '';
  return trimmed === '' ? null : trimmed;
}

function one<T>(rows: readonly (T | undefined)[]): T {
  const row = rows[0];
  if (row === undefined) throw new Error('Expected one finance row');
  return row;
}

/** The FIN-3 before/after values. A long note is cut to what an audit value may hold. */
function auditValues(row: ExpenseRow): Record<string, unknown> {
  const notes = row.notes;
  return {
    company_id: row.companyId,
    supplier: row.supplier.name,
    category: row.category.name,
    date: row.invoiceDate,
    due_date: row.dueDate,
    net_pence: Number(row.net),
    vat_pence: Number(row.vat),
    gross_pence: Number(row.gross),
    vat_rate_bp: row.vatRateBp,
    vat_edited: row.vatEdited,
    invoice_number: row.invoiceNumber,
    supplier_vat_number: row.supplierVatNumber,
    status: row.status,
    paid_date: row.paidDate,
    notes:
      notes !== null && notes.length > AUDIT_TEXT ? `${notes.slice(0, AUDIT_TEXT - 1)}…` : notes,
  };
}

function changed(before: ExpenseRow, after: ExpenseRow): boolean {
  const key = (r: ExpenseRow) => JSON.stringify([auditValues(r), r.notes, r.basis]);
  return key(before) !== key(after);
}

const HISTORY_ACTIONS: Readonly<Record<string, HistoryEntry['action']>> = {
  'finance.created': 'created',
  'finance.edited': 'edited',
  'finance.deleted': 'deleted',
  'finance.company_moved': 'company_moved',
  'finance.paid': 'paid',
};

/** A company the reader may not see is "another company" (ARCHITECTURE 6.1, PERM-3). */
function toHistory(event: AuditEvent, companies: readonly string[]): HistoryEntry {
  const before = event.before ?? {};
  const after = event.after ?? {};
  const shown = (field: string, value: AuditValue | undefined) => {
    if (value === null || value === undefined) return null;
    const text = String(value);
    return field === 'company_id' && !companies.includes(text) ? 'another company' : text;
  };
  return {
    at: event.occurredAt,
    action: HISTORY_ACTIONS[event.action] ?? 'edited',
    userName: event.userName,
    reason: event.reason,
    changes: [...new Set([...Object.keys(before), ...Object.keys(after)])]
      .map((field) => ({
        field,
        before: shown(field, before[field]),
        after: shown(field, after[field]),
      }))
      .filter((c) => c.before !== c.after),
  };
}
