import { randomUUID } from 'node:crypto';
import {
  importNameKey,
  londonDate,
  pastRetention,
  type AuditValue,
  type TenantContext,
  type VatBasis,
} from '@omnibridge/core';
import type { FieldAad } from '@omnibridge/crypto';
import { sql, type Kysely, type RawBuilder } from 'kysely';
import { AuditLog, type AuditEvent } from './audit.ts';
import type { WorkspaceDataKeys } from './data-keys.ts';
import { pgCode } from './errors.ts';
import {
  addSupplier,
  amounts,
  bookedCompany,
  cleanName,
  expenseAudit,
  FinanceRefused,
  marksOf,
  insertExpense,
  keep,
  one,
  requireCompany,
  resolveCategory,
  resolveSupplier,
  seedCategories,
  startsWith,
  text,
  visibleCompany,
  type ExpenseStatus,
  type ExpenseValues,
  type FinanceActor,
  type MoneyInput,
  type NamedChoice,
  type NamedRow,
  type PageSlice,
  type Trx,
} from './finance-shared.ts';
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
  /** False when left out. */
  carrierInvoice?: boolean;
  adInvoice?: boolean;
  status: ExpenseStatus;
  paidDate?: string | null;
}

export type ExpensePatch = Partial<Omit<ExpenseInput, 'companyId' | 'reason'>>;

export interface ExpenseRow extends ExpenseValues {
  id: string;
  attachmentCount: number;
  recurringId: string | null;
  overdue: boolean;
  /** A reminder for its current due date and company went out (EXP-5). */
  reminded: boolean;
  createdAt: Date;
  updatedAt: Date;
}

/** An unpaid bill whose reminder is due (EXP-5). */
export interface BillReminder {
  id: string;
  companyId: string;
  overdue: boolean;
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

export interface ExpenseFileRow extends AttachmentRow {
  expenseId: string;
  supplier: string;
  invoiceDate: string;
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
      const { id, created } = await addSupplier(
        trx,
        bound,
        this.#audit,
        by,
        input.name,
        input.vatNumber,
      );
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
      await requireCompany(trx, ctx, filter.companyId);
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

  /** XP-1 (3): the files of a range of expenses, oldest upload first. */
  listAttachments(
    ctx: TenantContext,
    filter: ExpenseFilter,
    limit: number,
  ): Promise<ExpenseFileRow[]> {
    return withTenantTransaction(this.#db, ctx, async (trx) => {
      await requireCompany(trx, ctx, filter.companyId);
      const { rows } = await sql<
        AttachmentDbRow & { expense_id: string; supplier: string; invoice_date: string }
      >`
        SELECT ${ATTACHMENT_COLUMNS}, a.expense_id, s.name AS supplier,
               e.invoice_date::text AS invoice_date
          FROM ${ATTACHMENT_FROM}
          JOIN app.expenses e ON e.workspace_id = a.workspace_id AND e.id = a.expense_id
          JOIN app.suppliers s ON s.workspace_id = e.workspace_id AND s.id = e.supplier_id
         WHERE ${expenseWhere(ctx, filter, londonDate(this.#now()))}
         ORDER BY e.invoice_date, a.uploaded_at, a.id LIMIT ${limit}`.execute(trx);
      return rows.map((r) => ({
        ...toAttachment(r),
        expenseId: r.expense_id,
        supplier: r.supplier,
        invoiceDate: r.invoice_date,
      }));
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
      this.#checkKept(input.invoiceDate);
      const money = amounts(input.money);
      const paidDate = checkPaid(input.status, input.paidDate ?? null);
      const vatNumber = text(input.supplierVatNumber);
      const supplier = await resolveSupplier(
        trx,
        bound,
        this.#audit,
        by,
        input.supplier,
        vatNumber,
      );
      const category = await resolveCategory(trx, bound, this.#audit, by, input.category);
      const id = await insertExpense(
        trx,
        bound,
        this.#audit,
        by,
        {
          companyId,
          supplier,
          category,
          invoiceDate: input.invoiceDate,
          dueDate: input.dueDate ?? null,
          basis: input.money.basis,
          net: money.net,
          vat: money.vat,
          gross: money.gross,
          vatRateBp: money.rateBp,
          vatEdited: money.vatEdited,
          invoiceNumber: text(input.invoiceNumber),
          supplierVatNumber: vatNumber,
          status: input.status,
          paidDate,
          notes: text(input.notes),
          ...marksOf(input),
        },
        this.#now(),
        input.reason === undefined ? {} : { reason: input.reason },
      );
      return this.#read(trx, bound, one([id]));
    });
  }

  /**
   * The company never changes here: that is `moveExpense` (EXP-4). In a filed VAT period the database
   * takes a payment and notes only (VQ-3).
   */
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
          : (
              await resolveSupplier(
                trx,
                bound,
                this.#audit,
                by,
                patch.supplier,
                text(patch.supplierVatNumber),
              )
            ).id;
      const categoryId =
        patch.category === undefined
          ? before.category.id
          : (await resolveCategory(trx, bound, this.#audit, by, patch.category)).id;
      const invoiceDate = patch.invoiceDate ?? before.invoiceDate;
      if (invoiceDate !== before.invoiceDate) this.#checkKept(invoiceDate);
      const dueDate = keep(patch.dueDate, before.dueDate);
      const marks = marksOf(patch, before);
      await sql`
        UPDATE app.expenses
           SET supplier_id = ${supplierId}::uuid, category_id = ${categoryId}::uuid,
               invoice_date = ${invoiceDate}::date,
               due_date = ${dueDate}::date,
               -- EXP-5: a paid bill has no reminder, and a new due date starts them again.
               last_reminder_on =
                 CASE WHEN ${status} = 'unpaid' AND due_date IS NOT DISTINCT FROM ${dueDate}::date
                      THEN last_reminder_on END,
               basis = ${money.basis}, net_pence = ${money.net}, vat_pence = ${money.vat},
               gross_pence = ${money.gross}, vat_rate_bp = ${money.rateBp},
               vat_edited = ${money.vatEdited},
               invoice_number = ${keep(patch.invoiceNumber, before.invoiceNumber)},
               supplier_vat_number = ${keep(patch.supplierVatNumber, before.supplierVatNumber)},
               notes = ${keep(patch.notes, before.notes)},
               carrier_invoice = ${marks.carrierInvoice}, ad_invoice = ${marks.adInvoice},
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
          before: expenseAudit(before),
          after: expenseAudit(row),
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
        UPDATE app.expenses
           SET company_id = ${companyId}::uuid, last_reminder_on = NULL, updated_at = ${this.#now()}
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
        before: expenseAudit(before),
      });
    });
  }

  /**
   * EXP-5: marks and returns the unpaid bills whose reminder is due today. Reminder days are 3 days
   * before the due date, the due date, then every 7 days; the latest one not yet sent is due, so a
   * day the job missed is caught up and a second run finds nothing.
   */
  takeBillReminders(ctx: TenantContext): Promise<BillReminder[]> {
    return withTenantTransaction(this.#db, ctx, async (trx) => {
      const today = sql`${londonDate(this.#now())}::date`;
      const { rows } = await sql<{ id: string; company_id: string; overdue: boolean }>`
        UPDATE app.expenses SET last_reminder_on = ${today}
         WHERE workspace_id = ${ctx.workspaceId}::uuid AND status = 'unpaid'
           AND due_date <= ${today} + 3
           AND (last_reminder_on IS NULL
                OR last_reminder_on < CASE
                     WHEN due_date <= ${today} THEN due_date + 7 * ((${today} - due_date) / 7)
                     ELSE due_date - 3 END)
        RETURNING id, company_id, due_date < ${today} AS overdue`.execute(trx);
      return rows.map((r) => ({ id: r.id, companyId: r.company_id, overdue: r.overdue }));
    });
  }

  /**
   * PRD 7.3: deletes the expenses whose 6 years from the invoice date have passed, with their
   * attachment rows. `unpaid` are those that may still have an open reminder.
   */
  purgeExpired(ctx: TenantContext): Promise<{ deleted: number; unpaid: string[] }> {
    return withTenantTransaction(this.#db, ctx, async (trx) => {
      const { rows } = await sql<{ id: string; status: ExpenseStatus }>`
        DELETE FROM app.expenses
         WHERE workspace_id = ${ctx.workspaceId}::uuid
           AND delete_after <= ${londonDate(this.#now())}::date
        RETURNING id, status`.execute(trx);
      return {
        deleted: rows.length,
        unpaid: rows.filter((r) => r.status === 'unpaid').map((r) => r.id),
      };
    });
  }

  // ---- Attachments (EXP-6) ---------------------------------------------------------------------

  /**
   * Links an uploaded file to the expense and keeps it 6 years from the invoice date. A filed VAT
   * period takes one too, and gives none back (VQ-3).
   */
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

  /** PRD 7.3: an invoice past its 6 years would be deleted by the next daily purge. */
  #checkKept(invoiceDate: string): void {
    if (pastRetention(invoiceDate, londonDate(this.#now()))) {
      throw new FinanceRefused('invoice_too_old');
    }
  }

  async #read(trx: Trx, ctx: TenantContext, id: string, lock = false): Promise<ExpenseRow> {
    const { rows } = await sql<ExpenseDbRow>`
      SELECT ${EXPENSE_COLUMNS} FROM ${EXPENSE_FROM}
       WHERE e.workspace_id = ${ctx.workspaceId}::uuid AND e.id = ${id}::uuid
       ${lock ? sql`FOR UPDATE OF e` : sql``}`.execute(trx);
    const row = rows[0];
    if (row === undefined) throw new FinanceRefused('not_found');
    return toExpense(row, londonDate(this.#now()));
  }
}

/** The last changes shown with an expense; the audit log itself keeps every one. */
const HISTORY_LIMIT = 200;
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
  vat_rate_bp: string;
  vat_edited: boolean;
  invoice_number: string | null;
  supplier_vat_number: string | null;
  status: ExpenseStatus;
  paid_date: string | null;
  notes: string | null;
  carrier_invoice: boolean;
  ad_invoice: boolean;
  attachment_count: string;
  recurring_id: string | null;
  reminded: boolean;
  created_at: Date;
  updated_at: Date;
}

const EXPENSE_COLUMNS = sql`e.id, e.company_id, e.supplier_id, s.name AS supplier, e.category_id,
  c.name AS category, e.invoice_date::text AS invoice_date, e.due_date::text AS due_date, e.basis,
  e.net_pence, e.vat_pence, e.gross_pence, e.vat_rate_bp, e.vat_edited, e.invoice_number,
  e.supplier_vat_number, e.status, e.paid_date::text AS paid_date, e.notes, e.carrier_invoice,
  e.ad_invoice,  e.recurring_id,
  e.last_reminder_on IS NOT NULL AS reminded,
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
    vatRateBp: Number(r.vat_rate_bp),
    vatEdited: r.vat_edited,
    invoiceNumber: r.invoice_number,
    supplierVatNumber: r.supplier_vat_number,
    status: r.status,
    paidDate: r.paid_date,
    notes: r.notes,
    carrierInvoice: r.carrier_invoice,
    adInvoice: r.ad_invoice,
    attachmentCount: Number(r.attachment_count),
    recurringId: r.recurring_id,
    overdue: r.status === 'unpaid' && r.due_date !== null && r.due_date < today,
    reminded: r.reminded,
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

/** EXP-1: a paid expense has its paid date, an unpaid one has none. */
function checkPaid(status: ExpenseStatus, paidDate: string | null): string | null {
  if (status === 'paid' && paidDate === null) throw new FinanceRefused('paid_date_required');
  if (status === 'unpaid' && paidDate !== null) throw new FinanceRefused('paid_date_unpaid');
  return paidDate;
}

function changed(before: ExpenseRow, after: ExpenseRow): boolean {
  const key = (r: ExpenseRow) => JSON.stringify([expenseAudit(r), r.notes, r.basis]);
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
