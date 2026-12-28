import { createHash } from 'node:crypto';
import { londonDate, type Notifier, type TenantContext } from '@omnibridge/core';
import {
  monthBefore,
  type AuditLog,
  type CompanyRepository,
  type FinanceFigureRepository,
  type FinanceRepository,
  type PayrollRepository,
  type RecurringRepository,
  type TransferRepository,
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
 * unpaid-bill reminders (EXP-5), then last month's stock recharges (ICT-5). All are claimed in the
 * job's own transaction, so a repeat finds nothing to do.
 *
 * Each notice is closed and raised again: the one notice per record (NTF-5) is unread and emailed
 * again, where an update of an open one would be silent.
 */
export function financeDailyHandler(deps: {
  finance: Pick<FinanceRepository, 'takeBillReminders'>;
  recurring: Pick<RecurringRepository, 'createDue'>;
  notifier: Pick<Notifier, 'raise' | 'resolve'>;
  recharges: StockRechargeOptions;
}): JobHandler<Record<string, never>> {
  const { finance, recurring, notifier, recharges } = deps;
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
    const drafts = await suggestStockRecharges(recharges, ctx);
    return { entries, reminders: bills.length, drafts };
  };
}

export interface StockRechargeOptions {
  figures: Pick<FinanceFigureRepository, 'settings' | 'stockSold'>;
  transfers: Pick<TransferRepository, 'suggest'>;
  companies: Pick<CompanyRepository, 'list'>;
  now?: () => Date;
}

/** The orders of a month's last days have come in by then. */
const RECHARGE_FROM_DAY = 3;

/**
 * ICT-5: what each other company sold last month, at the cost the purchasing company paid, as a
 * draft transfer for an admin. Each company and month has one draft ever, also when an admin said
 * no, so any day of the month catches up. Internal: whether VAT is due is the admin's choice. A
 * month in which more came back than was sold gets it the other way round (ADR-118 2).
 */
async function suggestStockRecharges(
  { figures, transfers, companies, now = () => new Date() }: StockRechargeOptions,
  ctx: TenantContext,
): Promise<number> {
  const today = londonDate(now());
  if (Number(today.slice(8)) < RECHARGE_FROM_DAY) return 0;
  if (!(await figures.settings(ctx)).stockRecharge) return 0;
  const buyer = (await companies.list(ctx)).find((c) => c.isPurchasingCompany);
  if (buyer === undefined) return 0;
  const month = monthBefore(today);
  const label = `${month.from.slice(5, 7)}/${month.from.slice(0, 4)}`;
  let drafts = 0;
  for (const { companyId, cogs } of await figures.stockSold(ctx, month)) {
    if (companyId === buyer.id || cogs === 0n) continue;
    const sold = cogs > 0n;
    const made = await transfers.suggest(ctx, {
      clientRef: rechargeRef(ctx.workspaceId, companyId, month.from),
      fromCompanyId: sold ? buyer.id : companyId,
      toCompanyId: sold ? companyId : buyer.id,
      type: 'stock_recharge',
      date: month.to,
      description: `Stock ${sold ? 'sold' : 'put back'} in ${label}, at cost`,
      lines: [
        {
          description: sold
            ? `Cost of goods sold in ${label}`
            : `Cost of goods put back in ${label}, less those sold`,
          net: sold ? cogs : -cogs,
          vat: 'internal',
        },
      ],
    });
    if (made) drafts += 1;
  }
  return drafts;
}

/** The same UUID for the same company and month, whoever runs the job and whenever. */
function rechargeRef(...of: string[]): string {
  const hash = createHash('sha256')
    .update(['stock-recharge', ...of].join(':'))
    .digest();
  hash.writeUInt8((hash.readUInt8(6) & 0x0f) | 0x80, 6);
  hash.writeUInt8((hash.readUInt8(8) & 0x3f) | 0x80, 8);
  const hex = hash.toString('hex');
  return [
    hex.slice(0, 8),
    hex.slice(8, 12),
    hex.slice(12, 16),
    hex.slice(16, 20),
    hex.slice(20, 32),
  ].join('-');
}

/**
 * finance.retention (T-1601, PRD 7.3): what is past its 6 years goes: expenses, payroll records,
 * the employees who left and have none, and files (EXP-6, PAY-6). The audit entry holds counts.
 */
export function financeRetentionHandler(deps: {
  finance: Pick<FinanceRepository, 'purgeExpired'>;
  payroll: Pick<PayrollRepository, 'purgeExpired'>;
  files: Pick<FileStore, 'purgeExpired'>;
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
    return purged;
  };
}

/**
 * Daily: one finance.daily and one finance.retention job per workspace. A closed one gets the second
 * only: no bill is made or reminded of any more, and what it must keep still ends (ADR-122 1).
 */
export async function sweepFinanceDaily({
  directory,
  queue,
  now = new Date(),
}: {
  directory: { listIds(): Promise<string[]>; listOpenIds(): Promise<string[]> };
  queue: Pick<JobQueue, 'send'>;
  now?: Date;
}): Promise<number> {
  const day = londonDate(now);
  const ids = await directory.listIds();
  const open = new Set(await directory.listOpenIds());
  for (const workspaceId of ids) {
    const jobs = open.has(workspaceId)
      ? [financeDailyJob, financeRetentionJob]
      : [financeRetentionJob];
    for (const job of jobs) {
      await queue.send(job, {
        ctx: { workspaceId, companyIds: [] },
        idempotencyKey: `${job.type}:${day}`,
        payload: {},
      });
    }
  }
  return ids.length;
}
