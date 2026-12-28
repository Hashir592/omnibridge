import { randomUUID } from 'node:crypto';
import {
  addDays,
  firstOccurrenceOnOrAfter,
  londonDate,
  occurrenceDate,
  type RecurringFrequency,
  type TenantContext,
  type VatBasis,
} from '@omnibridge/core';
import { sql, type Kysely, type RawBuilder } from 'kysely';
import { AuditLog } from './audit.ts';
import {
  amounts,
  auditText,
  bookedCompany,
  FinanceRefused,
  marksOf,
  openDay,
  insertExpense,
  keep,
  moneyAudit,
  one,
  requireCompany,
  resolveCategory,
  resolveSupplier,
  text,
  type ExpenseValues,
  type FinanceActor,
  type MoneyInput,
  type NamedChoice,
  type PageSlice,
  type Trx,
} from './finance-shared.ts';
import type { MainDb } from './schema.ts';
import { withBoundTenant, withTenantTransaction } from './tenant.ts';

/*
 * Recurring expenses (T-1601, REC-1 to REC-3). A template holds every expense field; the daily job
 * copies it into an ordinary expense on each due day, so an edit never reaches an entry already
 * made. `next_date` is the next day to make; the (template, day) key keeps it to one entry.
 */

export interface RecurringInput {
  /** The purchasing company when left out; another one needs a reason (EXP-4). */
  companyId?: string;
  reason?: string;
  supplier: NamedChoice;
  category: NamedChoice;
  money: MoneyInput;
  invoiceNumber?: string | null;
  supplierVatNumber?: string | null;
  notes?: string | null;
  /** For every entry it makes; false when left out. */
  carrierInvoice?: boolean;
  adInvoice?: boolean;
  frequency: RecurringFrequency;
  startDate: string;
  endDate?: string | null;
  dueAfterDays?: number | null;
  autoPaid: boolean;
}

export type RecurringPatch = Partial<Omit<RecurringInput, 'companyId' | 'reason' | 'startDate'>>;

export type RecurringState = 'active' | 'paused' | 'ended';

export interface RecurringRow extends Omit<
  ExpenseValues,
  'invoiceDate' | 'dueDate' | 'status' | 'paidDate'
> {
  id: string;
  frequency: RecurringFrequency;
  startDate: string;
  endDate: string | null;
  dueAfterDays: number | null;
  autoPaid: boolean;
  state: RecurringState;
  nextDate: string | null;
  createdAt: Date;
  updatedAt: Date;
}

/** The entries one template made in a run of the daily job. */
export interface RecurringMade {
  recurringId: string;
  companyId: string;
  expenseIds: string[];
}

const SYSTEM: FinanceActor = { actor: { kind: 'system' } };

export class RecurringRepository {
  readonly #db: Kysely<MainDb>;
  readonly #audit: AuditLog;
  readonly #now: () => Date;

  constructor(db: Kysely<MainDb>, options: { now?: () => Date } = {}) {
    this.#db = db;
    this.#audit = new AuditLog(db);
    this.#now = options.now ?? (() => new Date());
  }

  /** The next to run first; ended ones last. */
  list(
    ctx: TenantContext,
    filter: { companyId?: string; state?: RecurringState },
    page: PageSlice,
  ): Promise<{ items: RecurringRow[]; total: number }> {
    return withTenantTransaction(this.#db, ctx, async (trx) => {
      await requireCompany(trx, ctx, filter.companyId);
      const all: RawBuilder<unknown>[] = [sql`r.workspace_id = ${ctx.workspaceId}::uuid`];
      if (filter.companyId !== undefined) all.push(sql`r.company_id = ${filter.companyId}::uuid`);
      if (filter.state !== undefined) all.push(sql`${STATE} = ${filter.state}`);
      const where = sql.join(all, sql` AND `);
      const { rows } = await sql<RecurringDbRow>`
        SELECT ${COLUMNS} FROM ${FROM} WHERE ${where}
         ORDER BY r.next_date NULLS LAST, r.id
         LIMIT ${page.limit} OFFSET ${page.offset}`.execute(trx);
      const { rows: count } = await sql<{ n: string }>`
        SELECT count(*) AS n FROM ${FROM} WHERE ${where}`.execute(trx);
      return { items: rows.map(toRecurring), total: Number(one(count).n) };
    });
  }

  /** REC-1. A start date in the past is kept for the pattern; days before today are not made. */
  create(ctx: TenantContext, by: FinanceActor, input: RecurringInput): Promise<RecurringRow> {
    return withBoundTenant(this.#db, ctx, async (trx, bound) => {
      const companyId = await bookedCompany(trx, bound, input.companyId, input.reason);
      const money = amounts(input.money);
      const endDate = input.endDate ?? null;
      if (endDate !== null && endDate < input.startDate) {
        throw new FinanceRefused('end_before_start');
      }
      const next = nextFrom(input.frequency, input.startDate, londonDate(this.#now()));
      if (endDate !== null && next > endDate) throw new FinanceRefused('no_entry_before_end');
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
      const id = randomUUID();
      const at = this.#now();
      const marks = marksOf(input);
      await sql`
        INSERT INTO app.recurring_expenses (workspace_id, id, company_id, supplier_id, category_id,
          basis, net_pence, vat_pence, gross_pence, vat_rate_bp, vat_edited, invoice_number,
          supplier_vat_number, notes, carrier_invoice, ad_invoice, frequency, start_date, end_date,
          due_after_days, auto_paid, next_date, created_at, updated_at)
        VALUES (${bound.workspaceId}::uuid, ${id}::uuid, ${companyId}::uuid, ${supplier.id}::uuid,
          ${category.id}::uuid, ${input.money.basis}, ${money.net}, ${money.vat}, ${money.gross},
          ${money.rateBp}, ${money.vatEdited}, ${text(input.invoiceNumber)}, ${vatNumber},
          ${text(input.notes)}, ${marks.carrierInvoice}, ${marks.adInvoice}, ${input.frequency}, ${input.startDate}::date, ${endDate}::date,
          ${input.dueAfterDays ?? null}, ${input.autoPaid}, ${next}::date, ${at}, ${at})`.execute(
        trx,
      );
      const row = await read(trx, bound, id);
      await this.#audit.record(bound, {
        action: 'recurring.created',
        ...by,
        entityId: id,
        after: auditValues(row),
        ...(input.reason === undefined ? {} : { reason: input.reason }),
      });
      return row;
    });
  }

  /** REC-3: future entries only. */
  update(
    ctx: TenantContext,
    by: FinanceActor,
    id: string,
    patch: RecurringPatch,
  ): Promise<RecurringRow> {
    return this.#change(ctx, by, id, async (trx, bound, before) => {
      const money =
        patch.money === undefined
          ? { ...before, rateBp: before.vatRateBp }
          : { basis: patch.money.basis, ...amounts(patch.money) };
      const supplier =
        patch.supplier === undefined
          ? before.supplier
          : await resolveSupplier(
              trx,
              bound,
              this.#audit,
              by,
              patch.supplier,
              text(patch.supplierVatNumber),
            );
      const category =
        patch.category === undefined
          ? before.category
          : await resolveCategory(trx, bound, this.#audit, by, patch.category);
      const endDate = patch.endDate === undefined ? before.endDate : patch.endDate;
      if (endDate !== null && endDate < before.startDate) {
        throw new FinanceRefused('end_before_start');
      }
      const frequency = patch.frequency ?? before.frequency;
      const marks = marksOf(patch, before);
      await sql`
        UPDATE app.recurring_expenses
           SET supplier_id = ${supplier.id}::uuid, category_id = ${category.id}::uuid,
               basis = ${money.basis}, net_pence = ${money.net}, vat_pence = ${money.vat},
               gross_pence = ${money.gross}, vat_rate_bp = ${money.rateBp},
               vat_edited = ${money.vatEdited},
               invoice_number = ${keep(patch.invoiceNumber, before.invoiceNumber)},
               supplier_vat_number = ${keep(patch.supplierVatNumber, before.supplierVatNumber)},
               notes = ${keep(patch.notes, before.notes)},
               carrier_invoice = ${marks.carrierInvoice}, ad_invoice = ${marks.adInvoice}, frequency = ${frequency},
               end_date = ${endDate}::date,
               due_after_days = ${
                 patch.dueAfterDays === undefined ? before.dueAfterDays : patch.dueAfterDays
               },
               auto_paid = ${patch.autoPaid ?? before.autoPaid}
         WHERE workspace_id = ${bound.workspaceId}::uuid AND id = ${id}::uuid`.execute(trx);
      const next =
        frequency === before.frequency
          ? (before.nextDate ?? before.startDate)
          : nextFrom(frequency, before.startDate, this.#firstOpenDay(before));
      await this.#schedule(trx, bound, id, next, endDate);
    });
  }

  /** REC-3: nothing is made while paused. */
  pause(ctx: TenantContext, by: FinanceActor, id: string): Promise<RecurringRow> {
    return this.#change(ctx, by, id, async (trx, bound) => {
      await sql`
        UPDATE app.recurring_expenses SET paused_at = coalesce(paused_at, ${this.#now()})
         WHERE workspace_id = ${bound.workspaceId}::uuid AND id = ${id}::uuid`.execute(trx);
    });
  }

  /** Starts again from the first day of its pattern on or after today: no back-fill. */
  resume(ctx: TenantContext, by: FinanceActor, id: string): Promise<RecurringRow> {
    return this.#change(ctx, by, id, async (trx, bound, before) => {
      if (before.state !== 'paused') return;
      await sql`
        UPDATE app.recurring_expenses SET paused_at = NULL
         WHERE workspace_id = ${bound.workspaceId}::uuid AND id = ${id}::uuid`.execute(trx);
      const next = nextFrom(before.frequency, before.startDate, this.#firstOpenDay(before));
      await this.#schedule(trx, bound, id, next, before.endDate);
    });
  }

  /** REC-3: for good. */
  end(ctx: TenantContext, by: FinanceActor, id: string): Promise<RecurringRow> {
    return this.#change(ctx, by, id, (trx, bound) => this.#finish(trx, bound, id));
  }

  /**
   * REC-2: every entry due up to today, once. A day missed by an outage is made too. Two runs at
   * once wait for each other on the template's row.
   */
  createDue(ctx: TenantContext): Promise<RecurringMade[]> {
    return withBoundTenant(this.#db, ctx, async (trx, bound) => {
      const today = londonDate(this.#now());
      const { rows } = await sql<RecurringDbRow>`
        SELECT ${COLUMNS} FROM ${FROM}
         WHERE r.workspace_id = ${bound.workspaceId}::uuid AND r.next_date <= ${today}::date
           AND r.paused_at IS NULL
           -- PLAT-2: a job that was waiting when the workspace was closed makes nothing.
           AND EXISTS (SELECT 1 FROM app.workspaces w
                        WHERE w.id = r.workspace_id AND w.status <> 'archived')
         ORDER BY r.id FOR UPDATE OF r`.execute(trx);
      const made: RecurringMade[] = [];
      for (const t of rows.map(toRecurring)) {
        const expenseIds: string[] = [];
        let n = firstOccurrenceOnOrAfter(t.frequency, t.startDate, t.nextDate ?? today);
        let day = occurrenceDate(t.frequency, t.startDate, n);
        while (day <= today && (t.endDate === null || day <= t.endDate)) {
          // VQ-3: an entry of a period that is filed by now is dated the first open day after it.
          const invoiceDate = await openDay(trx, t.companyId, day);
          const id = await insertExpense(
            trx,
            bound,
            this.#audit,
            SYSTEM,
            {
              ...t,
              invoiceDate,
              dueDate: t.dueAfterDays === null ? null : addDays(invoiceDate, t.dueAfterDays),
              status: t.autoPaid ? 'paid' : 'unpaid',
              paidDate: t.autoPaid ? invoiceDate : null,
            },
            this.#now(),
            { occurrence: { recurringId: t.id, date: day } },
          );
          if (id !== undefined) expenseIds.push(id);
          n += 1;
          day = occurrenceDate(t.frequency, t.startDate, n);
        }
        await this.#schedule(trx, bound, t.id, day, t.endDate);
        if (expenseIds.length > 0) {
          made.push({ recurringId: t.id, companyId: t.companyId, expenseIds });
        }
      }
      return made;
    });
  }

  // ---- Inside a transaction --------------------------------------------------------------------

  /** One audited change to a template that has not ended (FIN-3). */
  #change(
    ctx: TenantContext,
    by: FinanceActor,
    id: string,
    apply: (trx: Trx, ctx: TenantContext, before: RecurringRow) => Promise<void>,
  ): Promise<RecurringRow> {
    return withBoundTenant(this.#db, ctx, async (trx, bound) => {
      const before = await read(trx, bound, id, true);
      if (before.state === 'ended') throw new FinanceRefused('recurring_ended');
      await apply(trx, bound, before);
      const after = await read(trx, bound, id);
      const same = (a: RecurringRow, b: RecurringRow) =>
        JSON.stringify([auditValues(a), a.notes, a.basis]) ===
        JSON.stringify([auditValues(b), b.notes, b.basis]);
      if (same(before, after)) return after;
      const updatedAt = this.#now();
      await sql`
        UPDATE app.recurring_expenses SET updated_at = ${updatedAt}
         WHERE workspace_id = ${bound.workspaceId}::uuid AND id = ${id}::uuid`.execute(trx);
      await this.#audit.record(bound, {
        action: 'recurring.edited',
        ...by,
        entityId: id,
        before: auditValues(before),
        after: auditValues(after),
      });
      return { ...after, updatedAt };
    });
  }

  /** Today, or tomorrow when today's entry was made already: it may have been deleted since. */
  #firstOpenDay(t: RecurringRow): string {
    const today = londonDate(this.#now());
    const made =
      t.nextDate !== null &&
      t.nextDate > today &&
      nextFrom(t.frequency, t.startDate, today) === today;
    return made ? addDays(today, 1) : today;
  }

  /** The next day to make, or the end of the template when that is past its end date. */
  async #schedule(
    trx: Trx,
    ctx: TenantContext,
    id: string,
    next: string,
    endDate: string | null,
  ): Promise<void> {
    if (endDate !== null && next > endDate) return this.#finish(trx, ctx, id);
    await sql`
      UPDATE app.recurring_expenses SET next_date = ${next}::date
       WHERE workspace_id = ${ctx.workspaceId}::uuid AND id = ${id}::uuid`.execute(trx);
  }

  async #finish(trx: Trx, ctx: TenantContext, id: string): Promise<void> {
    await sql`
      UPDATE app.recurring_expenses SET next_date = NULL, ended_at = ${this.#now()}
       WHERE workspace_id = ${ctx.workspaceId}::uuid AND id = ${id}::uuid`.execute(trx);
  }
}

/** The first day of the pattern on or after `day`. */
function nextFrom(frequency: RecurringFrequency, startDate: string, day: string): string {
  return occurrenceDate(frequency, startDate, firstOccurrenceOnOrAfter(frequency, startDate, day));
}

interface RecurringDbRow {
  id: string;
  company_id: string;
  supplier_id: string;
  supplier: string;
  category_id: string;
  category: string;
  basis: VatBasis;
  net_pence: string;
  vat_pence: string;
  gross_pence: string;
  vat_rate_bp: string;
  vat_edited: boolean;
  invoice_number: string | null;
  supplier_vat_number: string | null;
  notes: string | null;
  carrier_invoice: boolean;
  ad_invoice: boolean;
  frequency: RecurringFrequency;
  start_date: string;
  end_date: string | null;
  due_after_days: string | null;
  auto_paid: boolean;
  state: RecurringState;
  next_date: string | null;
  created_at: Date;
  updated_at: Date;
}

const STATE = sql`(CASE WHEN r.ended_at IS NOT NULL THEN 'ended'
                        WHEN r.paused_at IS NOT NULL THEN 'paused' ELSE 'active' END)`;

const COLUMNS = sql`r.id, r.company_id, r.supplier_id, s.name AS supplier, r.category_id,
  c.name AS category, r.basis, r.net_pence, r.vat_pence, r.gross_pence, r.vat_rate_bp,
  r.vat_edited, r.invoice_number, r.supplier_vat_number, r.notes, r.carrier_invoice, r.ad_invoice, r.frequency,
  r.start_date::text AS start_date, r.end_date::text AS end_date, r.due_after_days, r.auto_paid,
  ${STATE} AS state, r.next_date::text AS next_date, r.created_at, r.updated_at`;

const FROM = sql`app.recurring_expenses r
  JOIN app.suppliers s ON s.workspace_id = r.workspace_id AND s.id = r.supplier_id
  JOIN app.expense_categories c ON c.workspace_id = r.workspace_id AND c.id = r.category_id`;

async function read(trx: Trx, ctx: TenantContext, id: string, lock = false): Promise<RecurringRow> {
  const { rows } = await sql<RecurringDbRow>`
    SELECT ${COLUMNS} FROM ${FROM}
     WHERE r.workspace_id = ${ctx.workspaceId}::uuid AND r.id = ${id}::uuid
     ${lock ? sql`FOR UPDATE OF r` : sql``}`.execute(trx);
  const row = rows[0];
  if (row === undefined) throw new FinanceRefused('not_found');
  return toRecurring(row);
}

function toRecurring(r: RecurringDbRow): RecurringRow {
  return {
    id: r.id,
    companyId: r.company_id,
    supplier: { id: r.supplier_id, name: r.supplier },
    category: { id: r.category_id, name: r.category },
    basis: r.basis,
    net: BigInt(r.net_pence),
    vat: BigInt(r.vat_pence),
    gross: BigInt(r.gross_pence),
    vatRateBp: Number(r.vat_rate_bp),
    vatEdited: r.vat_edited,
    invoiceNumber: r.invoice_number,
    supplierVatNumber: r.supplier_vat_number,
    notes: r.notes,
    carrierInvoice: r.carrier_invoice,
    adInvoice: r.ad_invoice,
    frequency: r.frequency,
    startDate: r.start_date,
    endDate: r.end_date,
    dueAfterDays: r.due_after_days === null ? null : Number(r.due_after_days),
    autoPaid: r.auto_paid,
    state: r.state,
    nextDate: r.next_date,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

function auditValues(r: RecurringRow): Record<string, unknown> {
  return {
    company_id: r.companyId,
    supplier: r.supplier.name,
    category: r.category.name,
    ...moneyAudit(r),
    invoice_number: r.invoiceNumber,
    supplier_vat_number: r.supplierVatNumber,
    notes: auditText(r.notes),
    carrier_invoice: r.carrierInvoice,
    ad_invoice: r.adInvoice,
    frequency: r.frequency,
    start_date: r.startDate,
    end_date: r.endDate,
    due_after_days: r.dueAfterDays,
    auto_paid: r.autoPaid,
    state: r.state,
  };
}
