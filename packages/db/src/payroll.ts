import { randomUUID } from 'node:crypto';
import { londonDate, pastRetention, type TenantContext } from '@omnibridge/core';
import { sql, type Kysely, type RawBuilder } from 'kysely';
import { AuditLog } from './audit.ts';
import { pgCode } from './errors.ts';
import {
  cleanName,
  FinanceRefused,
  keep,
  one,
  purchasingCompany,
  requireCompany,
  startsWith,
  text,
  type FinanceActor,
  type PageSlice,
  type Trx,
} from './finance-shared.ts';
import type { MainDb } from './schema.ts';
import { withBoundTenant, withTenantTransaction } from './tenant.ts';

/*
 * Employees and payroll records (T-1601, PAY-1 to PAY-6). Records only: nothing here calculates
 * tax (PAY-4), nothing holds the data PAY-3 forbids, and an employee is never a user (USR-10).
 * Company scope is row-level security: an employee of another company is not there (PAY-5).
 */

export type WorkMode = 'remote' | 'onsite';

export interface EmployeeInput {
  /** The purchasing company when left out (PAY-1). */
  companyId?: string;
  name: string;
  /** The company's own number for them; unique in the company, any case. */
  reference: string;
  role: string;
  workMode: WorkMode;
  startDate: string;
  endDate?: string | null;
  active: boolean;
}

export interface EmployeeRow extends Required<EmployeeInput> {
  id: string;
  endDate: string | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface PayrollInput {
  employeeId: string;
  /** YYYY-MM. */
  month: string;
  paymentDate: string;
  totalCost: bigint;
  netPaid: bigint;
  providerReference?: string | null;
}

export interface PayrollRow {
  id: string;
  companyId: string;
  employee: { id: string; name: string; reference: string };
  month: string;
  paymentDate: string;
  totalCost: bigint;
  netPaid: bigint;
  providerReference: string | null;
  createdAt: Date;
  updatedAt: Date;
}

export class PayrollRepository {
  readonly #db: Kysely<MainDb>;
  readonly #audit: AuditLog;
  readonly #now: () => Date;

  constructor(db: Kysely<MainDb>, options: { now?: () => Date } = {}) {
    this.#db = db;
    this.#audit = new AuditLog(db);
    this.#now = options.now ?? (() => new Date());
  }

  // ---- Employees (PAY-1) -----------------------------------------------------------------------

  listEmployees(
    ctx: TenantContext,
    filter: {
      companyId?: string;
      active?: boolean;
      /** How the name or reference starts, any case. */
      q?: string;
    },
    page: PageSlice,
  ): Promise<{ items: EmployeeRow[]; total: number }> {
    return withTenantTransaction(this.#db, ctx, async (trx) => {
      await requireCompany(trx, ctx, filter.companyId);
      const all: RawBuilder<unknown>[] = [sql`e.workspace_id = ${ctx.workspaceId}::uuid`];
      if (filter.companyId !== undefined) all.push(sql`e.company_id = ${filter.companyId}::uuid`);
      if (filter.active !== undefined) all.push(sql`e.active = ${filter.active}`);
      if (filter.q !== undefined) {
        const start = startsWith(cleanName(filter.q).toLowerCase());
        all.push(sql`(lower(e.name) LIKE ${start} OR lower(e.reference) LIKE ${start})`);
      }
      const where = sql.join(all, sql` AND `);
      const { rows } = await sql<EmployeeDbRow>`
        SELECT ${EMPLOYEE_COLUMNS} FROM app.employees e WHERE ${where}
         ORDER BY lower(e.name), e.id LIMIT ${page.limit} OFFSET ${page.offset}`.execute(trx);
      const { rows: count } = await sql<{ n: string }>`
        SELECT count(*) AS n FROM app.employees e WHERE ${where}`.execute(trx);
      return { items: rows.map(toEmployee), total: Number(one(count).n) };
    });
  }

  createEmployee(ctx: TenantContext, by: FinanceActor, input: EmployeeInput): Promise<EmployeeRow> {
    return withBoundTenant(this.#db, ctx, async (trx, bound) => {
      await requireCompany(trx, bound, input.companyId);
      const companyId = input.companyId ?? (await purchasingCompany(trx, bound));
      if (companyId === undefined) throw new FinanceRefused('no_purchasing_company');
      const endDate = input.endDate ?? null;
      if (endDate !== null && endDate < input.startDate) {
        throw new FinanceRefused('end_before_start');
      }
      if (endDate !== null) this.#checkKept('leaver_too_old', endDate);
      const id = randomUUID();
      const at = this.#now();
      await refuse(
        'duplicate_reference',
        sql`
          INSERT INTO app.employees (workspace_id, id, company_id, name, reference, role, work_mode,
            start_date, end_date, active, created_at, updated_at)
          VALUES (${bound.workspaceId}::uuid, ${id}::uuid, ${companyId}::uuid,
            ${cleanName(input.name)}, ${cleanName(input.reference)}, ${cleanName(input.role)},
            ${input.workMode}, ${input.startDate}::date, ${endDate}::date, ${input.active},
            ${at}, ${at})`.execute(trx),
      );
      const row = await readEmployee(trx, bound, id);
      await this.#audit.record(bound, {
        action: 'employee.created',
        ...by,
        entityId: id,
        after: employeeAudit(row),
      });
      return row;
    });
  }

  /** PAY-4: an employee with payroll keeps their company, so past costs stay where they were paid. */
  updateEmployee(
    ctx: TenantContext,
    by: FinanceActor,
    id: string,
    patch: Partial<EmployeeInput>,
  ): Promise<EmployeeRow> {
    return withBoundTenant(this.#db, ctx, async (trx, bound) => {
      const before = await readEmployee(trx, bound, id, true);
      await requireCompany(trx, bound, patch.companyId);
      const next = {
        companyId: patch.companyId ?? before.companyId,
        name: patch.name === undefined ? before.name : cleanName(patch.name),
        reference: patch.reference === undefined ? before.reference : cleanName(patch.reference),
        role: patch.role === undefined ? before.role : cleanName(patch.role),
        workMode: patch.workMode ?? before.workMode,
        startDate: patch.startDate ?? before.startDate,
        endDate: patch.endDate === undefined ? before.endDate : patch.endDate,
        active: patch.active ?? before.active,
      };
      if (next.endDate !== null && next.endDate < next.startDate) {
        throw new FinanceRefused('end_before_start');
      }
      if (next.endDate !== null && next.endDate !== before.endDate) {
        this.#checkKept('leaver_too_old', next.endDate);
      }
      if (next.companyId !== before.companyId) {
        const { rows } = await sql`
          SELECT 1 FROM app.payroll_records
           WHERE workspace_id = ${bound.workspaceId}::uuid AND employee_id = ${id}::uuid
           LIMIT 1`.execute(trx);
        if (rows.length > 0) throw new FinanceRefused('employee_has_payroll');
      }
      const row: EmployeeRow = { ...before, ...next };
      if (JSON.stringify(employeeAudit(before)) === JSON.stringify(employeeAudit(row))) {
        return before;
      }
      row.updatedAt = this.#now();
      await refuse(
        'duplicate_reference',
        sql`
          UPDATE app.employees
             SET company_id = ${row.companyId}::uuid, name = ${row.name},
                 reference = ${row.reference}, role = ${row.role}, work_mode = ${row.workMode},
                 start_date = ${row.startDate}::date, end_date = ${row.endDate}::date,
                 active = ${row.active}, updated_at = ${row.updatedAt}
           WHERE workspace_id = ${bound.workspaceId}::uuid AND id = ${id}::uuid`.execute(trx),
      );
      await this.#audit.record(bound, {
        action: 'employee.edited',
        ...by,
        entityId: id,
        before: employeeAudit(before),
        after: employeeAudit(row),
      });
      return row;
    });
  }

  // ---- Payroll records (PAY-2) -----------------------------------------------------------------

  /** Newest month first. The totals are those of every matching row (FIN-2). */
  listPayroll(
    ctx: TenantContext,
    filter: {
      companyId?: string;
      employeeId?: string;
      /** Inclusive, YYYY-MM. */
      fromMonth?: string;
      toMonth?: string;
    },
    page: PageSlice,
  ): Promise<{
    items: PayrollRow[];
    total: number;
    totals: { totalCost: bigint; netPaid: bigint };
  }> {
    return withTenantTransaction(this.#db, ctx, async (trx) => {
      await requireCompany(trx, ctx, filter.companyId);
      const all: RawBuilder<unknown>[] = [sql`p.workspace_id = ${ctx.workspaceId}::uuid`];
      if (filter.companyId !== undefined) all.push(sql`p.company_id = ${filter.companyId}::uuid`);
      if (filter.employeeId !== undefined) {
        all.push(sql`p.employee_id = ${filter.employeeId}::uuid`);
      }
      if (filter.fromMonth !== undefined) {
        all.push(sql`p.month >= ${firstDay(filter.fromMonth)}::date`);
      }
      if (filter.toMonth !== undefined) {
        all.push(sql`p.month <= ${firstDay(filter.toMonth)}::date`);
      }
      const where = sql.join(all, sql` AND `);
      const { rows } = await sql<PayrollDbRow>`
        SELECT ${PAYROLL_COLUMNS} FROM ${PAYROLL_FROM} WHERE ${where}
         ORDER BY p.month DESC, lower(e.name), p.id
         LIMIT ${page.limit} OFFSET ${page.offset}`.execute(trx);
      const { rows: sums } = await sql<{ n: string; total: string; net: string }>`
        SELECT count(*) AS n, coalesce(sum(p.total_cost_pence), 0)::text AS total,
               coalesce(sum(p.net_paid_pence), 0)::text AS net
          FROM app.payroll_records p WHERE ${where}`.execute(trx);
      const sum = one(sums);
      return {
        items: rows.map(toPayroll),
        total: Number(sum.n),
        totals: { totalCost: BigInt(sum.total), netPaid: BigInt(sum.net) },
      };
    });
  }

  /** The record belongs to the employee's company. */
  createPayroll(ctx: TenantContext, by: FinanceActor, input: PayrollInput): Promise<PayrollRow> {
    return withBoundTenant(this.#db, ctx, async (trx, bound) => {
      // Locked, so the employee cannot change company while their first record is written.
      const employee = await readEmployee(trx, bound, input.employeeId, true);
      if (input.netPaid > input.totalCost) throw new FinanceRefused('net_above_total');
      this.#checkKept('month_too_old', firstDay(input.month));
      const id = randomUUID();
      const at = this.#now();
      await refuse(
        'duplicate_month',
        sql`
          INSERT INTO app.payroll_records (workspace_id, id, company_id, employee_id, month,
            payment_date, total_cost_pence, net_paid_pence, provider_reference, created_at,
            updated_at)
          VALUES (${bound.workspaceId}::uuid, ${id}::uuid, ${employee.companyId}::uuid,
            ${employee.id}::uuid, ${firstDay(input.month)}::date, ${input.paymentDate}::date,
            ${input.totalCost}, ${input.netPaid}, ${text(input.providerReference)}, ${at},
            ${at})`.execute(trx),
      );
      const row = await readPayroll(trx, bound, id);
      await this.#audit.record(bound, {
        action: 'payroll.created',
        ...by,
        entityId: id,
        after: payrollAudit(row),
      });
      return row;
    });
  }

  updatePayroll(
    ctx: TenantContext,
    by: FinanceActor,
    id: string,
    patch: Partial<Omit<PayrollInput, 'employeeId'>>,
  ): Promise<PayrollRow> {
    return withBoundTenant(this.#db, ctx, async (trx, bound) => {
      const before = await readPayroll(trx, bound, id, true);
      const row: PayrollRow = {
        ...before,
        month: patch.month ?? before.month,
        paymentDate: patch.paymentDate ?? before.paymentDate,
        totalCost: patch.totalCost ?? before.totalCost,
        netPaid: patch.netPaid ?? before.netPaid,
        providerReference: keep(patch.providerReference, before.providerReference),
      };
      if (row.netPaid > row.totalCost) throw new FinanceRefused('net_above_total');
      if (row.month !== before.month) this.#checkKept('month_too_old', firstDay(row.month));
      if (JSON.stringify(payrollAudit(before)) === JSON.stringify(payrollAudit(row))) {
        return before;
      }
      row.updatedAt = this.#now();
      await refuse(
        'duplicate_month',
        sql`
          UPDATE app.payroll_records
             SET month = ${firstDay(row.month)}::date, payment_date = ${row.paymentDate}::date,
                 total_cost_pence = ${row.totalCost}, net_paid_pence = ${row.netPaid},
                 provider_reference = ${row.providerReference}, updated_at = ${row.updatedAt}
           WHERE workspace_id = ${bound.workspaceId}::uuid AND id = ${id}::uuid`.execute(trx),
      );
      await this.#audit.record(bound, {
        action: 'payroll.edited',
        ...by,
        entityId: id,
        before: payrollAudit(before),
        after: payrollAudit(row),
      });
      return row;
    });
  }

  deletePayroll(ctx: TenantContext, by: FinanceActor, id: string): Promise<void> {
    return withBoundTenant(this.#db, ctx, async (trx, bound) => {
      const before = await readPayroll(trx, bound, id, true);
      await sql`
        DELETE FROM app.payroll_records
         WHERE workspace_id = ${bound.workspaceId}::uuid AND id = ${id}::uuid`.execute(trx);
      await this.#audit.record(bound, {
        action: 'payroll.deleted',
        ...by,
        entityId: id,
        before: payrollAudit(before),
      });
    });
  }

  /** PAY-6: what is already past its 6 years would be deleted by the next daily purge. */
  #checkKept(code: 'leaver_too_old' | 'month_too_old', day: string): void {
    // A month's 6 years start when the month is over.
    const months = code === 'month_too_old' ? 73 : 72;
    if (pastRetention(day, londonDate(this.#now()), months)) throw new FinanceRefused(code);
  }

  /**
   * PAY-6: deletes the payroll records past 6 years, then the employees who left over 6 years ago
   * and have no record any more.
   */
  purgeExpired(ctx: TenantContext): Promise<{ records: number; employees: number }> {
    return withTenantTransaction(this.#db, ctx, async (trx) => {
      const today = londonDate(this.#now());
      const records = await sql`
        DELETE FROM app.payroll_records
         WHERE workspace_id = ${ctx.workspaceId}::uuid
           AND delete_after <= ${today}::date`.execute(trx);
      const employees = await sql`
        DELETE FROM app.employees e
         WHERE e.workspace_id = ${ctx.workspaceId}::uuid
           AND e.end_date + interval '6 years' <= ${today}::date
           AND NOT EXISTS (SELECT 1 FROM app.payroll_records p
                            WHERE p.workspace_id = e.workspace_id
                              AND p.employee_id = e.id)`.execute(trx);
      return {
        records: Number(records.numAffectedRows ?? 0n),
        employees: Number(employees.numAffectedRows ?? 0n),
      };
    });
  }
}

/** Names the unique rule a write broke. */
async function refuse(
  code: 'duplicate_reference' | 'duplicate_month',
  write: Promise<unknown>,
): Promise<void> {
  try {
    await write;
  } catch (err) {
    if (pgCode(err) === '23505') throw new FinanceRefused(code);
    throw err;
  }
}

const firstDay = (month: string) => `${month}-01`;

interface EmployeeDbRow {
  id: string;
  company_id: string;
  name: string;
  reference: string;
  role: string;
  work_mode: WorkMode;
  start_date: string;
  end_date: string | null;
  active: boolean;
  created_at: Date;
  updated_at: Date;
}

const EMPLOYEE_COLUMNS = sql`e.id, e.company_id, e.name, e.reference, e.role, e.work_mode,
  e.start_date::text AS start_date, e.end_date::text AS end_date, e.active, e.created_at,
  e.updated_at`;

function toEmployee(r: EmployeeDbRow): EmployeeRow {
  return {
    id: r.id,
    companyId: r.company_id,
    name: r.name,
    reference: r.reference,
    role: r.role,
    workMode: r.work_mode,
    startDate: r.start_date,
    endDate: r.end_date,
    active: r.active,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

async function readEmployee(
  trx: Trx,
  ctx: TenantContext,
  id: string,
  lock = false,
): Promise<EmployeeRow> {
  const { rows } = await sql<EmployeeDbRow>`
    SELECT ${EMPLOYEE_COLUMNS} FROM app.employees e
     WHERE e.workspace_id = ${ctx.workspaceId}::uuid AND e.id = ${id}::uuid
     ${lock ? sql`FOR UPDATE` : sql``}`.execute(trx);
  const row = rows[0];
  if (row === undefined) throw new FinanceRefused('not_found');
  return toEmployee(row);
}

function employeeAudit(e: EmployeeRow): Record<string, unknown> {
  return {
    company_id: e.companyId,
    name: e.name,
    reference: e.reference,
    role: e.role,
    work_mode: e.workMode,
    start_date: e.startDate,
    end_date: e.endDate,
    active: e.active,
  };
}

interface PayrollDbRow {
  id: string;
  company_id: string;
  employee_id: string;
  name: string;
  reference: string;
  month: string;
  payment_date: string;
  total_cost_pence: string;
  net_paid_pence: string;
  provider_reference: string | null;
  created_at: Date;
  updated_at: Date;
}

const PAYROLL_COLUMNS = sql`p.id, p.company_id, p.employee_id, e.name, e.reference,
  to_char(p.month, 'YYYY-MM') AS month, p.payment_date::text AS payment_date, p.total_cost_pence,
  p.net_paid_pence, p.provider_reference, p.created_at, p.updated_at`;
const PAYROLL_FROM = sql`app.payroll_records p
  JOIN app.employees e ON e.workspace_id = p.workspace_id AND e.id = p.employee_id`;

function toPayroll(r: PayrollDbRow): PayrollRow {
  return {
    id: r.id,
    companyId: r.company_id,
    employee: { id: r.employee_id, name: r.name, reference: r.reference },
    month: r.month,
    paymentDate: r.payment_date,
    totalCost: BigInt(r.total_cost_pence),
    netPaid: BigInt(r.net_paid_pence),
    providerReference: r.provider_reference,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

async function readPayroll(
  trx: Trx,
  ctx: TenantContext,
  id: string,
  lock = false,
): Promise<PayrollRow> {
  const { rows } = await sql<PayrollDbRow>`
    SELECT ${PAYROLL_COLUMNS} FROM ${PAYROLL_FROM}
     WHERE p.workspace_id = ${ctx.workspaceId}::uuid AND p.id = ${id}::uuid
     ${lock ? sql`FOR UPDATE OF p` : sql``}`.execute(trx);
  const row = rows[0];
  if (row === undefined) throw new FinanceRefused('not_found');
  return toPayroll(row);
}

function payrollAudit(p: PayrollRow): Record<string, unknown> {
  return {
    company_id: p.companyId,
    employee_id: p.employee.id,
    month: p.month,
    payment_date: p.paymentDate,
    total_cost_pence: Number(p.totalCost),
    net_paid_pence: Number(p.netPaid),
    provider_reference: p.providerReference,
  };
}
