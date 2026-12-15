import type { Notifier } from '@omnibridge/core';
import type {
  AuditLog,
  FinanceRepository,
  PayrollRepository,
  RecurringRepository,
} from '@omnibridge/db';
import type { FileStore } from '@omnibridge/files';
import type { JobHandler, JobQueue } from '@omnibridge/queue';

const todo = () => Promise.reject(new Error('not built'));

export const financeDailyHandler: (deps: {
  finance: Pick<FinanceRepository, 'takeBillReminders'>;
  recurring: Pick<RecurringRepository, 'createDue'>;
  notifier: Pick<Notifier, 'raise' | 'resolve'>;
}) => JobHandler<Record<string, never>> = () => todo;

export const financeRetentionHandler: (deps: {
  finance: Pick<FinanceRepository, 'purgeExpired'>;
  payroll: Pick<PayrollRepository, 'purgeExpired'>;
  files: Pick<FileStore, 'purgeExpired'>;
  notifier: Pick<Notifier, 'resolve'>;
  audit: Pick<AuditLog, 'record'>;
  now?: () => Date;
}) => JobHandler<Record<string, never>> = () => todo;

export const sweepFinanceDaily: (deps: {
  directory: { listIds(): Promise<string[]> };
  queue: Pick<JobQueue, 'send'>;
  now?: Date;
}) => Promise<number> = todo;
