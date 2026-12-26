import {
  checkExpenseImport,
  importAmountKey,
  importInvoiceKey,
  importNameKey,
  londonDate,
  type ImportLookups,
  type ImportPreview,
  type ImportRow,
  type TenantContext,
} from '@omnibridge/core';
import { sql, type Kysely } from 'kysely';
import { AuditLog } from './audit.ts';
import {
  FinanceRefused,
  insertExpense,
  resolveCategory,
  resolveSupplier,
  type ExpenseValues,
  type FinanceActor,
  type NamedRow,
  type Trx,
} from './finance-shared.ts';
import type { MainDb } from './schema.ts';
import { withBoundTenant, withTenantTransaction } from './tenant.ts';

/*
 * The supplier invoice import (T-1601, IMP-1 to IMP-4): core checks the text, this looks up what is
 * already saved. The save runs the same check again in its own transaction, so it never trusts a
 * preview, and saves every kept row or none.
 */

export interface ExpenseImportInput {
  text: string;
  format: 'csv' | 'tsv';
  dropLines: readonly number[];
}

/** EXP-4: a kept row for a company other than the purchasing one needs a typed reason. */
export type ExpenseImportPreview = ImportPreview & { needsReason: boolean };

export class ExpenseImporter {
  readonly #db: Kysely<MainDb>;
  readonly #audit: AuditLog;
  readonly #now: () => Date;

  constructor(db: Kysely<MainDb>, options: { now?: () => Date } = {}) {
    this.#db = db;
    this.#audit = new AuditLog(db);
    this.#now = options.now ?? (() => new Date());
  }

  preview(ctx: TenantContext, input: ExpenseImportInput): Promise<ExpenseImportPreview> {
    return withTenantTransaction(this.#db, ctx, async (trx) => {
      const { preview, needsReason } = await check(trx, ctx, input, londonDate(this.#now()));
      return { ...preview, needsReason };
    });
  }

  /** The new expenses, in the order of their lines. */
  commit(
    ctx: TenantContext,
    by: FinanceActor,
    input: ExpenseImportInput & { reason?: string },
  ): Promise<string[]> {
    return withBoundTenant(this.#db, ctx, async (trx, bound) => {
      // One import at a time per workspace: the same text sent twice then meets its own rows.
      const key = `expense-import:${bound.workspaceId}`;
      await sql`SELECT pg_advisory_xact_lock(hashtextextended(${key}, 0))`.execute(trx);
      const { preview, needsReason, purchasing } = await check(
        trx,
        bound,
        input,
        londonDate(this.#now()),
      );
      if (!preview.canCommit) throw new FinanceRefused('import_has_errors');
      const reason = input.reason?.trim() ?? '';
      if (needsReason && reason === '') throw new FinanceRefused('reason_required');

      const suppliers = new Map<string, NamedRow>();
      const categories = new Map<string, NamedRow>();
      const ids: string[] = [];
      for (const row of preview.rows.filter((r) => r.kept)) {
        const supplier = await once(suppliers, row.supplier, (name) =>
          resolveSupplier(trx, bound, this.#audit, by, { name }, row.supplierVatNumber),
        );
        const category = await once(categories, row.category, (name) =>
          resolveCategory(trx, bound, this.#audit, by, { name }),
        );
        const values = toExpense(row, supplier, category);
        const id = await insertExpense(
          trx,
          bound,
          this.#audit,
          by,
          values,
          this.#now(),
          purchasing.has(values.companyId) ? {} : { reason },
        );
        if (id !== undefined) ids.push(id);
      }
      return ids;
    });
  }
}

/** Each name is looked up once per import. */
async function once(
  known: Map<string, NamedRow>,
  name: string,
  find: (name: string) => Promise<NamedRow>,
): Promise<NamedRow> {
  const key = importNameKey(name);
  const held = known.get(key) ?? (await find(name));
  known.set(key, held);
  return held;
}

/** A row without errors has every value the form requires; anything else is a bug, not input. */
function toExpense(row: ImportRow, supplier: NamedRow, category: NamedRow): ExpenseValues {
  const { companyId, invoiceDate, basis, net, vat, gross, rateBp, status } = row;
  if (
    companyId === null ||
    invoiceDate === null ||
    basis === null ||
    net === null ||
    vat === null ||
    gross === null ||
    rateBp === null ||
    status === null
  ) {
    throw new Error('An import row passed its checks with a value missing');
  }
  return {
    companyId,
    supplier,
    category,
    invoiceDate,
    dueDate: row.dueDate,
    basis,
    net,
    vat,
    gross,
    vatRateBp: rateBp,
    vatEdited: row.vatEdited,
    invoiceNumber: row.invoiceNumber,
    supplierVatNumber: row.supplierVatNumber,
    status,
    paidDate: row.paidDate,
    notes: row.description,
    // The template has no column for it (IMP-2): mark the expense afterwards.
    carrierInvoice: false,
    adInvoice: false,
  };
}

interface Companies {
  byName: ReadonlyMap<string, string>;
  purchasing: ReadonlySet<string>;
}

async function check(
  trx: Trx,
  ctx: TenantContext,
  input: ExpenseImportInput,
  today: string,
): Promise<{ preview: ImportPreview; needsReason: boolean; purchasing: ReadonlySet<string> }> {
  const { byName, purchasing } = await companies(trx, ctx);
  const { rows: system } = await sql<{ name_key: string }>`
    SELECT name_key FROM app.expense_categories
     WHERE workspace_id = ${ctx.workspaceId}::uuid AND system_kind IS NOT NULL`.execute(trx);
  const lookups: ImportLookups = {
    companies: byName,
    // Reserved from the start, before the workspace's categories are first used.
    systemCategories: new Set(['payroll', 'intercompany', ...system.map((r) => r.name_key)]),
    existingInvoices: new Set(),
    existingAmounts: new Set(),
    filed: await filedPeriods(trx, ctx),
    today,
  };
  // A first pass reads which suppliers the text names, so only their expenses are compared.
  const named = checkExpenseImport(input, lookups).rows.filter((r) => r.kept);
  const saved = await savedKeys(trx, ctx, [
    ...new Set(named.map((r) => importNameKey(r.supplier))),
  ]);
  const preview = checkExpenseImport(input, { ...lookups, ...saved });
  return {
    preview,
    needsReason: preview.rows.some(
      (r) => r.kept && r.companyId !== null && !purchasing.has(r.companyId),
    ),
    purchasing,
  };
}

/** The companies the user may see, by trading or legal name. A name two of them share is neither. */
async function companies(trx: Trx, ctx: TenantContext): Promise<Companies> {
  const { rows } = await sql<{ id: string; names: string[]; purchasing: boolean }>`
    SELECT id, ARRAY[trading_name, legal_name] AS names, is_purchasing_company AS purchasing
      FROM app.companies WHERE workspace_id = ${ctx.workspaceId}::uuid`.execute(trx);
  const owners = new Map<string, Set<string>>();
  for (const { id, names } of rows) {
    for (const key of names.map(importNameKey)) {
      owners.set(key, (owners.get(key) ?? new Set()).add(id));
    }
  }
  const byName = new Map<string, string>();
  for (const [key, ids] of owners) {
    const [only, another] = ids;
    if (only !== undefined && another === undefined) byName.set(key, only);
  }
  return { byName, purchasing: new Set(rows.filter((r) => r.purchasing).map((r) => r.id)) };
}

/** VQ-3: what the database would refuse. It still has the last word, as a filing can come between. */
async function filedPeriods(trx: Trx, ctx: TenantContext): Promise<ImportLookups['filed']> {
  const { rows } = await sql<ImportLookups['filed'][number]>`
    SELECT company_id AS "companyId", period_from::text AS "from", period_to::text AS "to"
      FROM app.vat_filings
     WHERE workspace_id = ${ctx.workspaceId}::uuid AND unlocked_at IS NULL`.execute(trx);
  return rows;
}

/** IMP-3: what these suppliers' saved expenses look like, in the companies the user may see. */
async function savedKeys(
  trx: Trx,
  ctx: TenantContext,
  supplierKeys: string[],
): Promise<Pick<ImportLookups, 'existingInvoices' | 'existingAmounts'>> {
  const { rows } = await sql<{
    supplier: string;
    invoice_number: string | null;
    invoice_date: string;
    gross: string;
  }>`
    SELECT s.name AS supplier, e.invoice_number, e.invoice_date::text AS invoice_date,
           e.gross_pence AS gross
      FROM app.suppliers s
      JOIN app.expenses e ON e.workspace_id = s.workspace_id AND e.supplier_id = s.id
     WHERE s.workspace_id = ${ctx.workspaceId}::uuid
       AND s.name_key = ANY (${supplierKeys}::text[])`.execute(trx);
  return {
    existingInvoices: new Set(
      rows.flatMap((r) =>
        r.invoice_number === null ? [] : [importInvoiceKey(r.supplier, r.invoice_number)],
      ),
    ),
    existingAmounts: new Set(
      rows.map((r) => importAmountKey(r.supplier, r.invoice_date, BigInt(r.gross))),
    ),
  };
}
