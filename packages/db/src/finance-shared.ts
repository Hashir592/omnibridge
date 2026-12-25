import { randomUUID } from 'node:crypto';
import {
  expenseAmounts,
  importNameKey,
  type ExpenseAmounts,
  type Pence,
  type TenantContext,
  type VatBasis,
} from '@omnibridge/core';
import { sql, type Transaction } from 'kysely';
import type { AuditActor, AuditLog } from './audit.ts';
import type { MainDb } from './schema.ts';

/*
 * What the M16 finance repositories share (T-1601): refusals, the purchasing company (EXP-4),
 * suppliers and categories typed once (EXP-2), money that adds up (FIN-1), and writing one expense
 * with its audit event (FIN-3). Everything here runs inside the caller's transaction.
 */

export type Trx = Transaction<MainDb>;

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
  | 'invoice_too_old'
  | 'month_too_old'
  | 'leaver_too_old'
  | 'paid_date_required'
  | 'paid_date_unpaid'
  | 'vat_above_gross'
  | 'amount_too_large'
  | 'import_has_errors'
  | 'recurring_ended'
  | 'no_entry_before_end'
  | 'end_before_start'
  | 'duplicate_reference'
  | 'employee_has_payroll'
  | 'duplicate_month'
  | 'net_above_total'
  | 'version_conflict'
  | 'not_a_draft'
  | 'not_posted'
  | 'period_filed'
  | 'period_not_over'
  | 'period_already_filed'
  | 'period_not_filed'
  | 'figures_changed'
  | 'xero_off'
  | 'cluster_name_taken'
  | 'in_another_cluster';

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

export interface MoneyInput {
  basis: VatBasis;
  amount: Pence;
  rateBp: number;
  vat?: Pence | null;
}

export interface PageSlice {
  offset: number;
  limit: number;
}

export type ExpenseStatus = 'unpaid' | 'paid';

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
export async function seedCategories(trx: Trx, ctx: TenantContext): Promise<void> {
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

/** A company the caller may see, or undefined (row-level security, PERM-3). */
export async function visibleCompany(
  trx: Trx,
  ctx: TenantContext,
  id: string,
): Promise<{ purchasing: boolean } | undefined> {
  const { rows } = await sql<{ purchasing: boolean }>`
    SELECT is_purchasing_company AS purchasing FROM app.companies
     WHERE workspace_id = ${ctx.workspaceId}::uuid AND id = ${id}::uuid`.execute(trx);
  return rows[0];
}

/** For a list filter: another workspace's company, or one the user may not see, is not there. */
export async function requireCompany(
  trx: Trx,
  ctx: TenantContext,
  id: string | undefined,
): Promise<void> {
  if (id !== undefined && (await visibleCompany(trx, ctx, id)) === undefined) {
    throw new FinanceRefused('not_found');
  }
}

/** VQ-3: the day, or the first one after the filed periods it is in. Holds until the end. */
export async function openDay(trx: Trx, companyId: string, day: string): Promise<string> {
  const { rows } = await sql<{ day: string }>`
    SELECT app.vat_open_day(${companyId}::uuid, ${day}::date)::text AS day`.execute(trx);
  return one(rows).day;
}

/** The workspace's purchasing company, when the caller may see it. */
export async function purchasingCompany(trx: Trx, ctx: TenantContext): Promise<string | undefined> {
  const { rows } = await sql<{ id: string }>`
    SELECT id FROM app.companies
     WHERE workspace_id = ${ctx.workspaceId}::uuid AND is_purchasing_company
     ORDER BY created_at, id LIMIT 1`.execute(trx);
  return rows[0]?.id;
}

/** EXP-4: the purchasing company unless another is named, which needs a reason. */
export async function bookedCompany(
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
  const purchasing = await purchasingCompany(trx, ctx);
  if (purchasing === undefined) throw new FinanceRefused('no_purchasing_company');
  return purchasing;
}

/** EXP-2: the picked supplier, the one of that name, or a new one. */
export async function resolveSupplier(
  trx: Trx,
  ctx: TenantContext,
  audit: AuditLog,
  by: FinanceActor,
  choice: NamedChoice,
  vatNumber: string | null,
): Promise<NamedRow> {
  if ('id' in choice) {
    const { rows } = await sql<NamedRow>`
      SELECT id, name FROM app.suppliers
       WHERE workspace_id = ${ctx.workspaceId}::uuid AND id = ${choice.id}::uuid`.execute(trx);
    const found = rows[0];
    if (found === undefined) throw new FinanceRefused('not_found');
    return found;
  }
  return addSupplier(trx, ctx, audit, by, choice.name, vatNumber);
}

export async function addSupplier(
  trx: Trx,
  ctx: TenantContext,
  audit: AuditLog,
  by: FinanceActor,
  typed: string,
  vatNumber: string | null,
): Promise<NamedRow & { created: boolean }> {
  const name = cleanName(typed);
  const { rows } = await sql<NamedRow>`
    INSERT INTO app.suppliers (workspace_id, id, name, name_key, vat_number)
    VALUES (${ctx.workspaceId}::uuid, ${randomUUID()}::uuid, ${name}, ${importNameKey(name)},
            ${vatNumber})
    ON CONFLICT (workspace_id, name_key) DO NOTHING RETURNING id, name`.execute(trx);
  const added = rows[0];
  if (added === undefined) {
    const { rows: found } = await sql<NamedRow>`
      SELECT id, name FROM app.suppliers WHERE workspace_id = ${ctx.workspaceId}::uuid
         AND name_key = ${importNameKey(name)}`.execute(trx);
    return { ...one(found), created: false };
  }
  await audit.record(ctx, {
    action: 'supplier.created',
    ...by,
    entityId: added.id,
    after: { name, vat_number: vatNumber },
  });
  return { ...added, created: true };
}

/** EXP-2: as for suppliers. Payroll and Intercompany are never chosen. */
export async function resolveCategory(
  trx: Trx,
  ctx: TenantContext,
  audit: AuditLog,
  by: FinanceActor,
  choice: NamedChoice,
): Promise<NamedRow> {
  await seedCategories(trx, ctx);
  const match =
    'id' in choice ? sql`id = ${choice.id}::uuid` : sql`name_key = ${importNameKey(choice.name)}`;
  const find = async () => {
    const { rows } = await sql<NamedRow & { system_kind: string | null }>`
      SELECT id, name, system_kind FROM app.expense_categories
       WHERE workspace_id = ${ctx.workspaceId}::uuid AND ${match}`.execute(trx);
    return rows[0];
  };
  const found = await find();
  if (found !== undefined) {
    if (found.system_kind !== null) throw new FinanceRefused('system_category');
    return { id: found.id, name: found.name };
  }
  if ('id' in choice) throw new FinanceRefused('not_found');
  const name = cleanName(choice.name);
  const { rows } = await sql<NamedRow>`
    INSERT INTO app.expense_categories (workspace_id, id, name, name_key)
    VALUES (${ctx.workspaceId}::uuid, ${randomUUID()}::uuid, ${name}, ${importNameKey(name)})
    ON CONFLICT (workspace_id, name_key) DO NOTHING RETURNING id, name`.execute(trx);
  const added = rows[0];
  // Someone else typed the same name at the same moment: theirs is the one.
  if (added === undefined) {
    const theirs = one([await find()]);
    return { id: theirs.id, name: theirs.name };
  }
  await audit.record(ctx, {
    action: 'finance.category_created',
    ...by,
    entityId: added.id,
    after: { name },
  });
  return added;
}

/** What one stored expense is, however it was entered. */
export interface ExpenseValues {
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
  /** ADR-115 (2): its cost is in the label prices already; only its VAT counts. */
  carrierInvoice: boolean;
  /** ADR-116 (11): Amazon's invoice for adverts whose reports are held; only its VAT counts. */
  adInvoice: boolean;
}

type Marks = Pick<ExpenseValues, 'carrierInvoice' | 'adInvoice'>;

/** An expense has one mark at most: a mark that is set takes the other one's place. */
export function marksOf(
  input: { [K in keyof Marks]?: Marks[K] },
  before: Marks = { carrierInvoice: false, adInvoice: false },
): Marks {
  return {
    carrierInvoice: input.carrierInvoice ?? (before.carrierInvoice && input.adInvoice !== true),
    adInvoice: input.adInvoice ?? (before.adInvoice && input.carrierInvoice !== true),
  };
}

/**
 * Writes one expense and its audit event. With an `occurrence` (REC-2) it is the entry of that
 * template and day: undefined when that entry was made before.
 */
export async function insertExpense(
  trx: Trx,
  ctx: TenantContext,
  audit: AuditLog,
  by: FinanceActor,
  e: ExpenseValues,
  at: Date,
  extra: { reason?: string; occurrence?: { recurringId: string; date: string } } = {},
): Promise<string | undefined> {
  const id = randomUUID();
  const { rows } = await sql<{ id: string }>`
    INSERT INTO app.expenses (workspace_id, id, company_id, supplier_id, category_id,
      invoice_date, due_date, basis, net_pence, vat_pence, gross_pence, vat_rate_bp, vat_edited,
      invoice_number, supplier_vat_number, status, paid_date, notes, carrier_invoice, ad_invoice,
      recurring_id, occurrence_date, created_at, updated_at)
    VALUES (${ctx.workspaceId}::uuid, ${id}::uuid, ${e.companyId}::uuid, ${e.supplier.id}::uuid,
      ${e.category.id}::uuid, ${e.invoiceDate}::date, ${e.dueDate}::date, ${e.basis}, ${e.net},
      ${e.vat}, ${e.gross}, ${e.vatRateBp}, ${e.vatEdited}, ${e.invoiceNumber},
      ${e.supplierVatNumber}, ${e.status}, ${e.paidDate}::date, ${e.notes},
      ${e.carrierInvoice}, ${e.adInvoice}, ${extra.occurrence?.recurringId ?? null}::uuid, ${extra.occurrence?.date ?? null}::date,
      ${at}, ${at})
    ON CONFLICT ON CONSTRAINT expenses_occurrence DO NOTHING RETURNING id`.execute(trx);
  if (rows.length === 0) return undefined;
  await audit.record(ctx, {
    action: 'finance.created',
    ...by,
    entityId: id,
    after: expenseAudit(e),
    ...(extra.reason === undefined ? {} : { reason: extra.reason }),
  });
  return id;
}

/** The FIN-3 before/after values. A long note is cut to what an audit value may hold. */
export function expenseAudit(e: ExpenseValues): Record<string, unknown> {
  return {
    company_id: e.companyId,
    supplier: e.supplier.name,
    category: e.category.name,
    date: e.invoiceDate,
    due_date: e.dueDate,
    ...moneyAudit(e),
    invoice_number: e.invoiceNumber,
    supplier_vat_number: e.supplierVatNumber,
    status: e.status,
    paid_date: e.paidDate,
    notes: auditText(e.notes),
    carrier_invoice: e.carrierInvoice,
    ad_invoice: e.adInvoice,
  };
}

export function moneyAudit(
  m: Pick<ExpenseValues, 'net' | 'vat' | 'gross' | 'vatRateBp' | 'vatEdited'>,
): Record<string, unknown> {
  return {
    net_pence: Number(m.net),
    vat_pence: Number(m.vat),
    gross_pence: Number(m.gross),
    vat_rate_bp: m.vatRateBp,
    vat_edited: m.vatEdited,
  };
}

export function auditText(value: string | null): string | null {
  return value !== null && value.length > AUDIT_TEXT ? `${value.slice(0, AUDIT_TEXT - 1)}…` : value;
}

export function amounts(money: MoneyInput): ExpenseAmounts {
  const typedVat = money.vat ?? null;
  if (money.basis === 'inclusive' && typedVat !== null && typedVat > money.amount) {
    throw new FinanceRefused('vat_above_gross');
  }
  const result = expenseAmounts(money);
  if (result.gross > MAX_PENCE) throw new FinanceRefused('amount_too_large');
  return result;
}

export function cleanName(name: string): string {
  return name.trim().replace(/\s+/g, ' ');
}

/** Empty text is no text. */
export function text(value: string | null | undefined): string | null {
  const trimmed = value?.trim() ?? '';
  return trimmed === '' ? null : trimmed;
}

/** For a patch: what was left out stays as it was. */
export function keep(next: string | null | undefined, old: string | null): string | null {
  return next === undefined ? old : text(next);
}

/** A LIKE pattern for "starts with"; a typed % or _ is an ordinary character. */
export function startsWith(typed: string): string {
  return `${typed.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
}

export function one<T>(rows: readonly (T | undefined)[]): T {
  const row = rows[0];
  if (row === undefined) throw new Error('Expected one finance row');
  return row;
}
