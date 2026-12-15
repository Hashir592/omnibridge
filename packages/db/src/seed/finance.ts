import { addDays, londonDate, pence } from '@omnibridge/core';
import type { Kysely } from 'kysely';
import {
  PayrollRepository,
  RecurringRepository,
  Tenancy,
  type ExpenseInput,
  type FinanceRepository,
  type MainDb,
} from '../index.ts';

const BY = { actor: { kind: 'system' as const } };

/**
 * DEV ONLY finance rows (T-1601) for one workspace: synthetic suppliers with a paid, a due
 * and an overdue bill, a recurring rent and one employee with two months of payroll. Added once:
 * a workspace that has any expense is left as it is.
 */
export async function seedFinance(
  db: Kysely<MainDb>,
  deps: { workspaceId: string; finance: FinanceRepository; now?: () => Date },
): Promise<{ expenses: number }> {
  const now = deps.now ?? (() => new Date());
  const today = londonDate(now());
  const inclusive = (amount: bigint, rateBp: number) => ({
    basis: 'inclusive' as const,
    amount: pence(amount),
    rateBp,
  });
  const bills: ExpenseInput[] = [
    {
      supplier: { name: 'Example Packaging' },
      category: { name: 'Packaging & consumables' },
      invoiceDate: addDays(today, -40),
      money: inclusive(18_600n, 2_000),
      invoiceNumber: 'EP-1001',
      status: 'paid',
      paidDate: addDays(today, -12),
    },
    {
      supplier: { name: 'Example Energy' },
      category: { name: 'Utilities' },
      invoiceDate: addDays(today, -20),
      dueDate: addDays(today, 2),
      money: inclusive(31_500n, 500),
      invoiceNumber: 'EE-2207',
      status: 'unpaid',
    },
    {
      supplier: { name: 'Example Wholesale' },
      category: { name: 'Stock purchases' },
      invoiceDate: addDays(today, -45),
      dueDate: addDays(today, -15),
      money: { basis: 'exclusive', amount: pence(240_000n), rateBp: 2_000 },
      invoiceNumber: 'EW-88',
      notes: 'Spring order',
      status: 'unpaid',
    },
  ];
  return new Tenancy(db).runWorkspace({ workspaceId: deps.workspaceId }, async (ctx) => {
    const { total } = await deps.finance.listExpenses(ctx, {}, { offset: 0, limit: 1 });
    if (total > 0) return { expenses: 0 };
    for (const bill of bills) await deps.finance.createExpense(ctx, BY, bill);
    await new RecurringRepository(db, { now }).create(ctx, BY, {
      supplier: { name: 'Example Lettings' },
      category: { name: 'Rent' },
      money: inclusive(150_000n, 2_000),
      frequency: 'monthly',
      startDate: addDays(today, 7),
      dueAfterDays: 14,
      autoPaid: false,
    });
    const payroll = new PayrollRepository(db, { now });
    const employee = await payroll.createEmployee(ctx, BY, {
      name: 'Sam Example',
      reference: 'E-001',
      role: 'Warehouse',
      workMode: 'onsite',
      startDate: addDays(today, -400),
      active: true,
    });
    for (const back of [2, 1]) {
      const month = monthsBefore(today, back);
      await payroll.createPayroll(ctx, BY, {
        employeeId: employee.id,
        month,
        paymentDate: `${month}-28`,
        totalCost: 245_000n,
        netPaid: 188_000n,
      });
    }
    return { expenses: bills.length };
  });
}

/** The month `n` before the day's own, YYYY-MM. */
function monthsBefore(day: string, n: number): string {
  const at = new Date(Date.UTC(Number(day.slice(0, 4)), Number(day.slice(5, 7)) - 1 - n, 1));
  return at.toISOString().slice(0, 7);
}
