import type { RecurringFrequency, TenantContext } from '@omnibridge/core';
import type { Kysely } from 'kysely';
import type {
  ExpenseValues,
  FinanceActor,
  MoneyInput,
  NamedChoice,
  PageSlice,
} from './finance-shared.ts';
import type { MainDb } from './schema.ts';

export interface RecurringInput {
  companyId?: string;
  reason?: string;
  supplier: NamedChoice;
  category: NamedChoice;
  money: MoneyInput;
  invoiceNumber?: string | null;
  supplierVatNumber?: string | null;
  notes?: string | null;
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

const todo = () => Promise.reject(new Error('not built'));

export class RecurringRepository {
  readonly db: Kysely<MainDb>;
  readonly now: (() => Date) | undefined;
  constructor(db: Kysely<MainDb>, options: { now?: () => Date } = {}) {
    this.db = db;
    this.now = options.now;
  }
  readonly list: (
    ctx: TenantContext,
    filter: { companyId?: string; state?: RecurringState },
    page: PageSlice,
  ) => Promise<{ items: RecurringRow[]; total: number }> = todo;
  readonly create: (
    ctx: TenantContext,
    by: FinanceActor,
    input: RecurringInput,
  ) => Promise<RecurringRow> = todo;
  readonly update: (
    ctx: TenantContext,
    by: FinanceActor,
    id: string,
    patch: RecurringPatch,
  ) => Promise<RecurringRow> = todo;
  readonly pause: (ctx: TenantContext, by: FinanceActor, id: string) => Promise<RecurringRow> =
    todo;
  readonly resume: (ctx: TenantContext, by: FinanceActor, id: string) => Promise<RecurringRow> =
    todo;
  readonly end: (ctx: TenantContext, by: FinanceActor, id: string) => Promise<RecurringRow> = todo;
  readonly createDue: (ctx: TenantContext) => Promise<RecurringMade[]> = todo;
}
