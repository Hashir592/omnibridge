import type { TenantContext } from '@omnibridge/core';
import type { Kysely } from 'kysely';
import type { FinanceActor, PageSlice } from './finance-shared.ts';
import type { MainDb } from './schema.ts';

export type WorkMode = 'remote' | 'onsite';

export interface EmployeeInput {
  companyId?: string;
  name: string;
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

const todo = () => Promise.reject(new Error('not built'));

export class PayrollRepository {
  readonly db: Kysely<MainDb>;
  readonly now: (() => Date) | undefined;
  constructor(db: Kysely<MainDb>, options: { now?: () => Date } = {}) {
    this.db = db;
    this.now = options.now;
  }
  readonly listEmployees: (
    ctx: TenantContext,
    filter: { companyId?: string; active?: boolean; q?: string },
    page: PageSlice,
  ) => Promise<{ items: EmployeeRow[]; total: number }> = todo;
  readonly createEmployee: (
    ctx: TenantContext,
    by: FinanceActor,
    input: EmployeeInput,
  ) => Promise<EmployeeRow> = todo;
  readonly updateEmployee: (
    ctx: TenantContext,
    by: FinanceActor,
    id: string,
    patch: Partial<EmployeeInput>,
  ) => Promise<EmployeeRow> = todo;
  readonly listPayroll: (
    ctx: TenantContext,
    filter: { companyId?: string; employeeId?: string; fromMonth?: string; toMonth?: string },
    page: PageSlice,
  ) => Promise<{
    items: PayrollRow[];
    total: number;
    totals: { totalCost: bigint; netPaid: bigint };
  }> = todo;
  readonly createPayroll: (
    ctx: TenantContext,
    by: FinanceActor,
    input: PayrollInput,
  ) => Promise<PayrollRow> = todo;
  readonly updatePayroll: (
    ctx: TenantContext,
    by: FinanceActor,
    id: string,
    patch: Partial<Omit<PayrollInput, 'employeeId'>>,
  ) => Promise<PayrollRow> = todo;
  readonly deletePayroll: (ctx: TenantContext, by: FinanceActor, id: string) => Promise<void> =
    todo;
  readonly purgeExpired: (ctx: TenantContext) => Promise<{ records: number; employees: number }> =
    todo;
}
