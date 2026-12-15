import type { ImportPreview, TenantContext } from '@omnibridge/core';
import type { Kysely } from 'kysely';
import type { FinanceActor } from './finance-shared.ts';
import type { MainDb } from './schema.ts';

export interface ExpenseImportInput {
  text: string;
  format: 'csv' | 'tsv';
  dropLines: readonly number[];
}

/** EXP-4: a kept row for a company other than the purchasing one needs a typed reason. */
export type ExpenseImportPreview = ImportPreview & { needsReason: boolean };

const todo = () => Promise.reject(new Error('not built'));

export class ExpenseImporter {
  readonly db: Kysely<MainDb>;
  readonly now: (() => Date) | undefined;
  constructor(db: Kysely<MainDb>, options: { now?: () => Date } = {}) {
    this.db = db;
    this.now = options.now;
  }
  readonly preview: (
    ctx: TenantContext,
    input: ExpenseImportInput,
  ) => Promise<ExpenseImportPreview> = todo;
  readonly commit: (
    ctx: TenantContext,
    by: FinanceActor,
    input: ExpenseImportInput & { reason?: string },
  ) => Promise<string[]> = todo;
}
