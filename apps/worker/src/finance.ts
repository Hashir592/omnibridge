import { londonDate, type Notifier } from '@omnibridge/core';
import type {
  AuditLog,
  FinanceRepository,
  PayrollRepository,
  RecurringRepository,
} from '@omnibridge/db';
import type { FileStore } from '@omnibridge/files';
import {
  financeDailyJob,
  financeRetentionJob,
  type JobHandler,
  type JobQueue,
} from '@omnibridge/queue';

/**
 * finance.daily (T-1601): one workspace's recurring entries due up to today (REC-2), then its
 * unpaid-bill reminders (EXP-5). Both are claimed in the job's own transaction, so a repeat finds
 * nothing to do.
 *
 * Each notice is closed and raised again: the one notice per record (NTF-5) is unread and emailed
 * again, where an update of an open one would be silent.
 */
export function financeDailyHandler(deps: {
  finance: Pick<FinanceRepository, 'takeBillReminders'>;
  recurring: Pick<RecurringRepository, 'createDue'>;
  notifier: Pick<Notifier, 'raise' | 'resolve'>;
}): JobHandler<Record<string, never>> {
  const { finance, recurring, notifier } = deps;
  return async ({ ctx }) => {
    let entries = 0;
    for (const made of await recurring.createDue(ctx)) {
      const record = { kind: 'recurring_expense', id: made.recurringId };
      await notifier.resolve(ctx, 'finance.recurring_created', record);
      await notifier.raise(ctx, {
        type: 'finance.recurring_created',
        record,
        companyId: made.companyId,
        params: { entries: made.expenseIds.length },
      });
      entries += made.expenseIds.length;
    }
    const bills = await finance.takeBillReminders(ctx);
    for (const bill of bills) {
      const record = { kind: 'expense', id: bill.id };
      await notifier.resolve(ctx, 'finance.bill_due', record);
      await notifier.raise(ctx, {
        type: 'finance.bill_due',
        record,
        severity: bill.overdue ? 'warning' : 'info',
        companyId: bill.companyId,
      });
    }
    return { entries, reminders: bills.length };
  };
}

/**
 * finance.retention (T-1601, PRD 7.3): what is past its 6 years goes: expenses, payroll records,
 * the employees who left and have none, and files (EXP-6, PAY-6). The audit entry holds counts.
 * Stored files that have no row, left by a crash or a failed delete, go with them (ADR-103 6).
 */
export function financeRetentionHandler(deps: {
  finance: Pick<FinanceRepository, 'purgeExpired'>;
  payroll: Pick<PayrollRepository, 'purgeExpired'>;
  files: Pick<FileStore, 'purgeExpired' | 'purgeUnlisted'>;
  notifier: Pick<Notifier, 'resolve'>;
  audit: Pick<AuditLog, 'record'>;
  now?: () => Date;
}): JobHandler<Record<string, never>> {
  const now = deps.now ?? (() => new Date());
  return async ({ ctx }) => {
    const expenses = await deps.finance.purgeExpired(ctx);
    for (const id of expenses.unpaid) {
      await deps.notifier.resolve(ctx, 'finance.bill_due', { kind: 'expense', id });
    }
    const payroll = await deps.payroll.purgeExpired(ctx);
    // Last: it deletes from disk, and a file whose row came back with a retry goes then.
    const files = await deps.files.purgeExpired(ctx, now());
    const purged = {
      expenses: expenses.deleted,
      payroll_records: payroll.records,
      employees: payroll.employees,
      files,
    };
    if (Object.values(purged).some((n) => n > 0)) {
      await deps.audit.record(ctx, {
        action: 'finance.purged',
        actor: { kind: 'system' },
        after: purged,
      });
    }
    // No record names these, so the audit log has nothing to say about them; the job result does.
    return { ...purged, stray_files: await deps.files.purgeUnlisted(ctx, now()) };
  };
}

/** Daily: one finance.daily and one finance.retention job per workspace. */
export async function sweepFinanceDaily({
  directory,
  queue,
  now = new Date(),
}: {
  directory: { listIds(): Promise<string[]> };
  queue: Pick<JobQueue, 'send'>;
  now?: Date;
}): Promise<number> {
  const day = londonDate(now);
  const ids = await directory.listIds();
  for (const workspaceId of ids) {
    for (const job of [financeDailyJob, financeRetentionJob]) {
      await queue.send(job, {
        ctx: { workspaceId, companyIds: [] },
        idempotencyKey: `${job.type}:${day}`,
        payload: {},
      });
    }
  }
  return ids.length;
}
