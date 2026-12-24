import { randomUUID } from 'node:crypto';
import { EXPENSE_IMPORT_COLUMNS, pence, type TenantContext } from '@omnibridge/core';
import { generateKekLine, parseKeyring } from '@omnibridge/crypto';
import { startRoleCluster, type RoleCluster } from '@omnibridge/testkit';
import { Kysely, PostgresDialect } from 'kysely';
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { AuditLog } from './audit.ts';
import { WorkspaceDataKeys } from './data-keys.ts';
import { ExpenseImporter } from './expense-import.ts';
import { FinanceRefused } from './finance-shared.ts';
import { FinanceRepository, type ExpenseInput } from './finance.ts';
import { migrateMain } from './migrate.ts';
import { PayrollRepository, type EmployeeInput } from './payroll.ts';
import { RecurringRepository, type RecurringInput } from './recurring.ts';
import type { MainDb } from './schema.ts';
import { withTenantTransaction } from './tenant.ts';

const BY = { actor: { kind: 'system' as const } };
const PAGE = { offset: 0, limit: 100 };

/**
 * The second half of M16 Finance I on real PostgreSQL (T-1601, ADR-102): recurring entries,
 * reminders, the supplier invoice import, payroll records and the 6-year purges. Every test has its
 * own workspace and moves one clock.
 */
describe('finance by the day (T-1601)', () => {
  let cluster: RoleCluster;
  let db: Kysely<MainDb>;
  let owner: pg.Pool;
  let finance: FinanceRepository;
  let recurring: RecurringRepository;
  let payroll: PayrollRepository;
  let importer: ExpenseImporter;
  let ctx: TenantContext;
  let purchasing = '';
  let second = '';
  let clock = new Date('2026-12-15T06:15:00.000Z');
  const day = (d: string) => {
    clock = new Date(`${d}T06:15:00.000Z`);
  };
  const only = (...companyIds: string[]): TenantContext => ({
    workspaceId: ctx.workspaceId,
    companyIds,
  });
  const refusal = (p: Promise<unknown>) =>
    p.then(
      () => 'saved',
      (err: unknown) => (err instanceof FinanceRefused ? err.code : String(err)),
    );
  const entries = async (recurringId: string) => {
    const { rows } = await owner.query<{ day: string; due: string | null; status: string }>(
      `SELECT occurrence_date::text AS day, due_date::text AS due, status FROM app.expenses
        WHERE recurring_id = $1 ORDER BY occurrence_date`,
      [recurringId],
    );
    return rows;
  };

  beforeAll(async () => {
    cluster = await startRoleCluster('db-main', 'omnibridge', ['ob_owner', 'ob_worker']);
    await migrateMain(cluster.connection('ob_owner'));
    // As the worker: the daily jobs run with its role, and the company policies bind it too.
    db = new Kysely<MainDb>({
      dialect: new PostgresDialect({
        pool: new pg.Pool({ ...cluster.connection('ob_worker'), max: 4 }),
      }),
    });
    owner = new pg.Pool({ connectionString: cluster.container.getConnectionUri(), max: 1 });
    const now = () => clock;
    finance = new FinanceRepository(db, {
      dataKeys: new WorkspaceDataKeys(parseKeyring('secrets', generateKekLine(1))),
      now,
    });
    recurring = new RecurringRepository(db, { now });
    payroll = new PayrollRepository(db, { now });
    importer = new ExpenseImporter(db, { now });
  }, 300_000);

  afterAll(async () => {
    await db.destroy();
    await owner.end();
    await cluster.container.stop();
  });

  beforeEach(async () => {
    day('2026-12-15');
    purchasing = randomUUID();
    second = randomUUID();
    ctx = { workspaceId: randomUUID(), companyIds: [purchasing, second] };
    await withTenantTransaction(db, ctx, async (trx) => {
      await trx
        .insertInto('app.workspaces')
        .values({ id: ctx.workspaceId, name: 'Finance' })
        .execute();
      for (const [id, name] of [
        [purchasing, 'First'],
        [second, 'Second'],
      ] as const) {
        await trx
          .insertInto('app.companies')
          .values({
            id,
            workspace_id: ctx.workspaceId,
            legal_name: `${name} Ltd`,
            trading_name: name,
            address_line1: '1 Test Street',
            address_city: 'Testville',
            address_postcode: 'TE1 1ST',
            is_purchasing_company: id === purchasing,
            is_fulfilment_provider: id === purchasing,
          })
          .execute();
      }
    });
  });

  // ---- Recurring entries (REC-1 to REC-3) ------------------------------------------------------

  const template = (over: Partial<RecurringInput> = {}): RecurringInput => ({
    supplier: { name: 'Harbour Lettings' },
    category: { name: 'Rent' },
    money: { basis: 'inclusive', amount: pence(120_000n), rateBp: 2_000 },
    frequency: 'monthly',
    startDate: '2026-12-31',
    dueAfterDays: 14,
    notes: 'Unit 4',
    autoPaid: false,
    ...over,
  });

  it('[REC-1][PL-2] every entry of a carrier’s template carries the mark, and an edit the next ones', async () => {
    day('2026-12-30');
    const t = await recurring.create(
      ctx,
      BY,
      template({ carrierInvoice: true, frequency: 'daily' }),
    );
    expect(t.carrierInvoice).toBe(true);
    const entry = async () => {
      const [made] = await recurring.createDue(ctx);
      return finance.getExpense(ctx, made?.expenseIds.at(-1) ?? '');
    };
    day('2026-12-31');
    expect(await entry()).toMatchObject({ carrierInvoice: true });
    const edited = await recurring.update(ctx, BY, t.id, { carrierInvoice: false });
    expect(edited.carrierInvoice).toBe(false);
    day('2027-01-01');
    expect(await entry()).toMatchObject({ carrierInvoice: false });
    await recurring.end(ctx, BY, t.id);
  });

  it('[AT-19][REC-2] a monthly template makes its entry on the due date, once', async () => {
    const t = await recurring.create(ctx, BY, template());
    expect(t).toMatchObject({ state: 'active', nextDate: '2026-12-31', companyId: purchasing });
    day('2026-12-30');
    expect(await recurring.createDue(ctx)).toEqual([]);

    day('2026-12-31');
    // Two runs at the same moment, then a third: still one entry.
    const runs = await Promise.all([recurring.createDue(ctx), recurring.createDue(ctx)]);
    const made = runs.flat();
    expect(made).toHaveLength(1);
    expect(made[0]).toMatchObject({ recurringId: t.id, companyId: purchasing });
    expect(await recurring.createDue(ctx)).toEqual([]);

    const entry = await finance.getExpense(ctx, made[0]?.expenseIds[0] ?? '');
    expect(entry).toMatchObject({
      recurringId: t.id,
      invoiceDate: '2026-12-31',
      dueDate: '2027-01-14',
      status: 'unpaid',
      notes: 'Unit 4',
      net: 100_000n,
      vat: 20_000n,
      gross: 120_000n,
    });
    expect(entry.history).toMatchObject([{ action: 'created', userName: null }]);
    const next = await recurring.list(ctx, {}, PAGE);
    expect(next.items[0]?.nextDate).toBe('2027-01-31');
  });

  it('[REC-1] a short month uses its last day, and a run after an outage fills every missed date', async () => {
    const t = await recurring.create(ctx, BY, template({ dueAfterDays: null, autoPaid: true }));
    day('2027-03-31');
    expect((await recurring.createDue(ctx))[0]?.expenseIds).toHaveLength(4);
    expect(await entries(t.id)).toEqual([
      { day: '2026-12-31', due: null, status: 'paid' },
      { day: '2027-01-31', due: null, status: 'paid' },
      { day: '2027-02-28', due: null, status: 'paid' },
      { day: '2027-03-31', due: null, status: 'paid' },
    ]);
  });

  it('[REC-1] entries stop after the end date, and dates before today are not filled in', async () => {
    const t = await recurring.create(
      ctx,
      BY,
      template({ frequency: 'weekly', startDate: '2026-12-01', endDate: '2026-12-28' }),
    );
    expect(t.nextDate).toBe('2026-12-15');
    day('2027-01-10');
    await recurring.createDue(ctx);
    expect((await entries(t.id)).map((e) => e.day)).toEqual(['2026-12-15', '2026-12-22']);
    const listed = await recurring.list(ctx, { state: 'ended' }, PAGE);
    expect(listed.items).toMatchObject([{ id: t.id, state: 'ended', nextDate: null }]);

    day('2026-12-15');
    expect(
      await refusal(recurring.create(ctx, BY, template({ endDate: '2026-12-30' }))),
      'before the start',
    ).toBe('end_before_start');
    expect(
      await refusal(
        recurring.create(ctx, BY, template({ startDate: '2026-01-31', endDate: '2026-11-30' })),
      ),
    ).toBe('no_entry_before_end');
  });

  it('[REC-3] an edit changes future entries only', async () => {
    const t = await recurring.create(ctx, BY, template({ startDate: '2026-12-15' }));
    await recurring.createDue(ctx);
    const edited = await recurring.update(ctx, BY, t.id, {
      money: { basis: 'exclusive', amount: pence(200_000n), rateBp: 0 },
      supplier: { name: 'Quay Lettings' },
    });
    expect(edited).toMatchObject({ gross: 200_000n, nextDate: '2027-01-15', notes: 'Unit 4' });
    day('2027-01-15');
    await recurring.createDue(ctx);
    const { items } = await finance.listExpenses(ctx, {}, PAGE);
    expect(items.map((e) => [e.invoiceDate, e.supplier.name, e.gross])).toEqual([
      ['2027-01-15', 'Quay Lettings', 200_000n],
      ['2026-12-15', 'Harbour Lettings', 120_000n],
    ]);
  });

  it('[REC-3] pausing or ending stops entries; resuming starts from today, with no back-fill', async () => {
    const t = await recurring.create(
      ctx,
      BY,
      template({ frequency: 'daily', startDate: '2026-12-15' }),
    );
    expect((await recurring.pause(ctx, BY, t.id)).state).toBe('paused');
    day('2026-12-20');
    expect(await recurring.createDue(ctx)).toEqual([]);
    expect(await recurring.resume(ctx, BY, t.id)).toMatchObject({
      state: 'active',
      nextDate: '2026-12-20',
    });
    await recurring.createDue(ctx);
    expect((await entries(t.id)).map((e) => e.day)).toEqual(['2026-12-20']);

    expect(await recurring.end(ctx, BY, t.id)).toMatchObject({ state: 'ended', nextDate: null });
    day('2026-12-25');
    expect(await recurring.createDue(ctx)).toEqual([]);
    expect(
      await Promise.all(
        [
          recurring.update(ctx, BY, t.id, { notes: 'late' }),
          recurring.pause(ctx, BY, t.id),
          recurring.resume(ctx, BY, t.id),
        ].map(refusal),
      ),
    ).toEqual(Array(3).fill('recurring_ended'));
    const { items } = await new AuditLog(db).list(
      ctx,
      { entityType: 'recurring_expense', entityId: t.id },
      { limit: 10 },
    );
    // FIN-3: newest first, each with what changed.
    expect(items.map((e) => [e.action, e.after?.state])).toEqual([
      ['recurring.edited', 'ended'],
      ['recurring.edited', 'active'],
      ['recurring.edited', 'paused'],
      ['recurring.created', 'active'],
    ]);
  });

  it('[REC-2][REC-3] an entry deleted today is not made again by resuming or a new frequency', async () => {
    const t = await recurring.create(
      ctx,
      BY,
      template({ frequency: 'daily', startDate: '2026-12-15' }),
    );
    const [made] = await recurring.createDue(ctx);
    await finance.deleteExpense(ctx, BY, made?.expenseIds[0] ?? '');
    await recurring.pause(ctx, BY, t.id);
    expect((await recurring.resume(ctx, BY, t.id)).nextDate).toBe('2026-12-16');
    expect((await recurring.update(ctx, BY, t.id, { frequency: 'weekly' })).nextDate).toBe(
      '2026-12-22',
    );
    expect(await recurring.createDue(ctx)).toEqual([]);

    // Nothing was made today: the new frequency may start today.
    const later = await recurring.create(ctx, BY, template({ startDate: '2026-12-10' }));
    expect(later.nextDate).toBe('2027-01-10');
    expect((await recurring.update(ctx, BY, later.id, { frequency: 'daily' })).nextDate).toBe(
      '2026-12-15',
    );
  });

  it('[EXP-4][PERM-3] a template for another company needs a reason, and only its own Finance users see it', async () => {
    expect(await refusal(recurring.create(ctx, BY, template({ companyId: second })))).toBe(
      'reason_required',
    );
    const t = await recurring.create(
      ctx,
      BY,
      template({ companyId: second, reason: 'This lease is held by Second' }),
    );
    expect((await recurring.list(only(purchasing), {}, PAGE)).total).toBe(0);
    expect(await refusal(recurring.list(only(purchasing), { companyId: second }, PAGE))).toBe(
      'not_found',
    );
    expect(await refusal(recurring.end(only(purchasing), BY, t.id))).toBe('not_found');
    expect((await recurring.list(only(second), { companyId: second }, PAGE)).total).toBe(1);
  });

  // ---- Bill reminders (EXP-5) ------------------------------------------------------------------

  const bill = (over: Partial<ExpenseInput> = {}): ExpenseInput => ({
    supplier: { name: 'Alder Trading' },
    category: { name: 'Utilities' },
    invoiceDate: '2026-12-01',
    dueDate: '2026-12-20',
    money: { basis: 'inclusive', amount: pence(6_000n), rateBp: 2_000 },
    status: 'unpaid',
    ...over,
  });

  it('[EXP-5] an unpaid bill is reminded 3 days before, on the day, then every 7 days while overdue', async () => {
    const made = await finance.createExpense(ctx, BY, bill());
    await finance.createExpense(ctx, BY, bill({ status: 'paid', paidDate: '2026-12-02' }));
    await finance.createExpense(ctx, BY, bill({ dueDate: null }));
    const sent: [string, boolean][] = [];
    for (let i = 0; i < 24; i++) {
      const d = new Date(Date.UTC(2026, 11, 15 + i)).toISOString().slice(0, 10);
      day(d);
      // Twice a day, as a retried job would: the second finds nothing.
      for (const r of [
        ...(await finance.takeBillReminders(ctx)),
        ...(await finance.takeBillReminders(ctx)),
      ]) {
        expect(r).toMatchObject({ id: made.id, companyId: purchasing });
        sent.push([d, r.overdue]);
      }
    }
    expect(sent).toEqual([
      ['2026-12-17', false],
      ['2026-12-20', false],
      ['2026-12-27', true],
      ['2027-01-03', true],
    ]);
  });

  it('[EXP-5] a missed day is caught up, and a new due date or company starts the reminders again', async () => {
    const made = await finance.createExpense(ctx, BY, bill());
    // The job did not run on the 17th or the 20th.
    day('2026-12-22');
    expect(await finance.takeBillReminders(ctx)).toMatchObject([{ id: made.id, overdue: true }]);
    day('2026-12-23');
    expect(await finance.takeBillReminders(ctx)).toEqual([]);
    expect((await finance.updateExpense(ctx, BY, made.id, { notes: 'x' })).reminded).toBe(true);
    expect(
      (await finance.updateExpense(ctx, BY, made.id, { dueDate: '2026-12-24' })).reminded,
    ).toBe(false);
    expect(await finance.takeBillReminders(ctx)).toMatchObject([{ id: made.id, overdue: false }]);
    const moved = await finance.moveExpense(ctx, BY, made.id, second, 'Belongs to Second really');
    expect(moved.reminded).toBe(false);
    expect(await finance.takeBillReminders(ctx)).toMatchObject([{ companyId: second }]);
    await finance.updateExpense(ctx, BY, made.id, { status: 'paid', paidDate: '2026-12-23' });
    day('2026-12-31');
    expect(await finance.takeBillReminders(ctx)).toEqual([]);
  });

  // ---- Import (IMP-1 to IMP-4) -----------------------------------------------------------------

  const HEADER = EXPENSE_IMPORT_COLUMNS.join(',');
  const line = (over: Partial<Record<(typeof EXPENSE_IMPORT_COLUMNS)[number], string>> = {}) => {
    const cells: Record<string, string> = {
      company: 'First',
      supplier: 'Alder Trading',
      invoice_number: 'INV-1',
      invoice_date: '2026-12-01',
      due_date: '31/12/2026',
      category: 'Utilities',
      description: 'Electricity',
      amount: '120.00',
      amount_includes_vat: 'Y',
      vat_rate: '20',
      vat_amount: '20.00',
      status: 'unpaid',
      ...over,
    };
    return EXPENSE_IMPORT_COLUMNS.map((c) => cells[c] ?? '').join(',');
  };
  const csv = (...lines: string[]) => ({
    text: [HEADER, ...lines].join('\n'),
    format: 'csv' as const,
    dropLines: [] as number[],
  });

  it('[AT-20][IMP-3] VAT out by more than a penny and a saved supplier + invoice number are refused, and nothing is saved', async () => {
    await finance.createExpense(
      ctx,
      BY,
      bill({ supplier: { name: 'ALDER  trading' }, invoiceNumber: 'inv-1' }),
    );
    const input = csv(
      line(),
      line({ invoice_number: 'INV-2', vat_amount: '20.02' }),
      line({ invoice_number: 'INV-3', vat_amount: '20.01' }),
    );
    const preview = await importer.preview(ctx, input);
    expect(preview).toMatchObject({ keptRows: 3, errorRows: 2, canCommit: false });
    expect(preview.rows.map((r) => r.errors.map((e) => e.code))).toEqual([
      ['duplicate_invoice'],
      ['vat_mismatch'],
      [],
    ]);
    expect(await refusal(importer.commit(ctx, BY, input))).toBe('import_has_errors');
    expect((await finance.listExpenses(ctx, {}, PAGE)).total).toBe(1);

    // Without the two bad lines the rest is saved, with the VAT as on the invoice.
    const ids = await importer.commit(ctx, BY, { ...input, dropLines: [2, 3] });
    expect(ids).toHaveLength(1);
    expect(await finance.getExpense(ctx, ids[0] ?? '')).toMatchObject({
      companyId: purchasing,
      supplier: { name: 'ALDER trading' },
      invoiceNumber: 'INV-3',
      dueDate: '2026-12-31',
      net: 9_999n,
      vat: 2_001n,
      gross: 12_000n,
      vatEdited: true,
      notes: 'Electricity',
      history: [{ action: 'created' }],
    });
  });

  it('[IMP-3] the same supplier, date and amount is a warning; a kept row is saved', async () => {
    await finance.createExpense(
      ctx,
      BY,
      bill({ money: { basis: 'inclusive', amount: pence(12_000n), rateBp: 2_000 } }),
    );
    const input = csv(line({ invoice_number: '' }));
    const preview = await importer.preview(ctx, input);
    expect(preview.rows[0]?.warnings).toEqual([{ code: 'possible_duplicate', column: null }]);
    expect(await importer.commit(ctx, BY, input)).toHaveLength(1);
  });

  it('[IMP-3] the same import sent twice at once is saved once', async () => {
    const input = csv(line(), line({ invoice_number: 'INV-2', supplier: 'New Supplier' }));
    const results = await Promise.all([
      refusal(importer.commit(ctx, BY, input)),
      refusal(importer.commit(ctx, BY, input)),
    ]);
    expect(results.sort()).toEqual(['import_has_errors', 'saved']);
    expect((await finance.listExpenses(ctx, {}, PAGE)).total).toBe(2);
  });

  it('[IMP-3][PERM-3] a company the user may not see is unknown, and its expenses are not given away as duplicates', async () => {
    await finance.createExpense(
      ctx,
      BY,
      bill({ companyId: second, reason: 'Second paid this one', invoiceNumber: 'INV-1' }),
    );
    const child = only(purchasing);
    const preview = await importer.preview(
      child,
      csv(line({ company: 'Second', invoice_number: 'INV-9' }), line()),
    );
    expect(preview.rows.map((r) => r.errors.map((e) => e.code))).toEqual([['unknown_company'], []]);
  });

  it('[EXP-4] an import that books to another company needs a typed reason, kept in the audit log', async () => {
    const input = csv(line({ company: 'second ltd' }), line({ invoice_number: 'INV-2' }));
    expect(await importer.preview(ctx, input)).toMatchObject({
      canCommit: true,
      needsReason: true,
    });
    expect(await refusal(importer.commit(ctx, BY, input))).toBe('reason_required');
    const ids = await importer.commit(ctx, BY, { ...input, reason: 'Second bought these itself' });
    const reasons = await Promise.all(
      ids.map(async (id) => (await finance.getExpense(ctx, id)).history[0]?.reason),
    );
    expect(reasons).toEqual(['Second bought these itself', null]);
    expect((await importer.preview(ctx, csv(line({ invoice_number: '9' })))).needsReason).toBe(
      false,
    );
  });

  it('[IMP-1] a full import of 2,000 rows is saved in one go, in seconds', async () => {
    const lines = Array.from({ length: 2_000 }, (_, i) =>
      line({ invoice_number: `B-${String(i)}`, supplier: `Supplier ${String(i % 40)}` }),
    );
    const started = Date.now();
    expect(await importer.commit(ctx, BY, csv(...lines))).toHaveLength(2_000);
    expect(Date.now() - started).toBeLessThan(20_000);
    expect((await finance.listExpenses(ctx, {}, PAGE)).totals.gross).toBe(2_000n * 12_000n);
  }, 60_000);

  // ---- Employees and payroll (PAY-1 to PAY-6, USR-10) --------------------------------------------

  const person = (over: Partial<EmployeeInput> = {}): EmployeeInput => ({
    name: 'Sam Example',
    reference: 'E-001',
    role: 'Packer',
    workMode: 'onsite',
    startDate: '2025-01-06',
    active: true,
    ...over,
  });
  const pay = (employeeId: string, month: string) => ({
    employeeId,
    month,
    paymentDate: `${month}-28`,
    totalCost: 250_000n,
    netPaid: 190_000n,
    providerReference: 'BrightPay 12',
  });

  it('[PAY-3][USR-10] the tables have no column for forbidden data and no link to a user', async () => {
    const { rows } = await owner.query<{ table: string; column: string }>(
      `SELECT table_name AS table, column_name AS column FROM information_schema.columns
        WHERE table_schema = 'app' AND table_name IN ('employees', 'payroll_records')
        ORDER BY table_name, ordinal_position`,
    );
    const of = (table: string) => rows.filter((r) => r.table === table).map((r) => r.column);
    // The whole list, so a new column has to be argued for here.
    expect(of('employees')).toEqual([
      'workspace_id',
      'id',
      'company_id',
      'name',
      'reference',
      'role',
      'work_mode',
      'start_date',
      'end_date',
      'active',
      'created_at',
      'updated_at',
    ]);
    expect(of('payroll_records')).toEqual([
      'workspace_id',
      'id',
      'company_id',
      'employee_id',
      'month',
      'payment_date',
      'total_cost_pence',
      'net_paid_pence',
      'provider_reference',
      'delete_after',
      'created_at',
      'updated_at',
    ]);
    const { rows: links } = await owner.query<{ to: string }>(
      `SELECT DISTINCT confrelid::regclass::text AS to FROM pg_constraint
        WHERE contype = 'f'
          AND conrelid IN ('app.employees'::regclass, 'app.payroll_records'::regclass) ORDER BY 1`,
    );
    expect(links.map((l) => l.to)).toEqual(['app.companies', 'app.employees', 'app.workspaces']);
  });

  it('[PAY-1][PAY-2] an employee is in the purchasing company by default, with one record per month', async () => {
    const e = await payroll.createEmployee(ctx, BY, person());
    expect(e).toMatchObject({ companyId: purchasing, endDate: null, active: true });
    expect(await refusal(payroll.createEmployee(ctx, BY, person({ reference: 'e-001' })))).toBe(
      'duplicate_reference',
    );
    // Another company numbers its own people.
    await payroll.createEmployee(ctx, BY, person({ companyId: second, name: 'Ali Example' }));
    const nov = await payroll.createPayroll(ctx, BY, pay(e.id, '2026-11'));
    expect(nov).toMatchObject({
      companyId: purchasing,
      month: '2026-11',
      employee: { name: 'Sam Example', reference: 'E-001' },
    });
    expect(await refusal(payroll.createPayroll(ctx, BY, pay(e.id, '2026-11')))).toBe(
      'duplicate_month',
    );
    const oct = await payroll.createPayroll(ctx, BY, pay(e.id, '2026-10'));
    expect(await refusal(payroll.updatePayroll(ctx, BY, oct.id, { month: '2026-11' }))).toBe(
      'duplicate_month',
    );
    expect(await refusal(payroll.updatePayroll(ctx, BY, oct.id, { netPaid: 250_001n }))).toBe(
      'net_above_total',
    );
    await payroll.updatePayroll(ctx, BY, oct.id, { totalCost: 260_000n });
    const listed = await payroll.listPayroll(
      ctx,
      { fromMonth: '2026-10', toMonth: '2026-11' },
      PAGE,
    );
    expect(listed.items.map((p) => p.month)).toEqual(['2026-11', '2026-10']);
    expect(listed.totals).toEqual({ totalCost: 510_000n, netPaid: 380_000n });
    expect((await payroll.listEmployees(ctx, { q: 'SAM' }, PAGE)).total).toBe(1);
    expect((await payroll.listEmployees(ctx, { q: 'e-0' }, PAGE)).total).toBe(2);
  });

  it('[PAY-4] past payroll stays with the company that paid it', async () => {
    const e = await payroll.createEmployee(ctx, BY, person());
    expect((await payroll.updateEmployee(ctx, BY, e.id, { companyId: second })).companyId).toBe(
      second,
    );
    await payroll.createPayroll(ctx, BY, pay(e.id, '2026-11'));
    expect(await refusal(payroll.updateEmployee(ctx, BY, e.id, { companyId: purchasing }))).toBe(
      'employee_has_payroll',
    );
    expect(await refusal(payroll.updateEmployee(ctx, BY, e.id, { endDate: '2024-01-01' }))).toBe(
      'end_before_start',
    );
  });

  it('[PAY-5][PERM-3] only the employee’s own company sees them and their pay', async () => {
    const e = await payroll.createEmployee(ctx, BY, person({ companyId: second }));
    const p = await payroll.createPayroll(ctx, BY, pay(e.id, '2026-11'));
    const other = only(purchasing);
    expect((await payroll.listEmployees(other, {}, PAGE)).total).toBe(0);
    expect(await payroll.listPayroll(other, {}, PAGE)).toMatchObject({
      total: 0,
      totals: { totalCost: 0n, netPaid: 0n },
    });
    expect(
      await Promise.all(
        [
          payroll.listPayroll(other, { companyId: second }, PAGE),
          payroll.updateEmployee(other, BY, e.id, { role: 'Manager' }),
          payroll.createPayroll(other, BY, pay(e.id, '2026-12')),
          payroll.updatePayroll(other, BY, p.id, { totalCost: 1n, netPaid: 1n }),
          payroll.deletePayroll(other, BY, p.id),
        ].map(refusal),
      ),
    ).toEqual(Array(5).fill('not_found'));
    expect((await payroll.listPayroll(only(second), {}, PAGE)).total).toBe(1);
  });

  it('[FIN-3] employee and payroll changes are in the audit log with before and after values', async () => {
    const e = await payroll.createEmployee(ctx, BY, person());
    await payroll.updateEmployee(ctx, BY, e.id, { role: 'Team lead' });
    await payroll.updateEmployee(ctx, BY, e.id, { role: 'Team lead' });
    const p = await payroll.createPayroll(ctx, BY, pay(e.id, '2026-11'));
    await payroll.updatePayroll(ctx, BY, p.id, { totalCost: 251_000n });
    await payroll.deletePayroll(ctx, BY, p.id);
    const { items } = await new AuditLog(db).list(ctx, {}, { limit: 20 });
    expect(items.map((i) => i.action)).toEqual([
      'payroll.deleted',
      'payroll.edited',
      'payroll.created',
      'employee.edited',
      'employee.created',
    ]);
    expect(items[1]).toMatchObject({
      before: { total_cost_pence: 250_000 },
      after: { total_cost_pence: 251_000 },
    });
    expect(items[3]).toMatchObject({ before: { role: 'Packer' }, after: { role: 'Team lead' } });
  });

  // ---- Kept 6 years, then deleted (EXP-6, PAY-6, PRD 7.3) --------------------------------------

  it('[EXP-6][PAY-6] expenses go 6 years after the invoice date and payroll 6 years after its month', async () => {
    const gone = await finance.createExpense(ctx, BY, bill({ invoiceDate: '2026-12-01' }));
    const kept = await finance.createExpense(ctx, BY, bill({ invoiceDate: '2026-12-02' }));
    const e = await payroll.createEmployee(ctx, BY, person({ endDate: '2026-11-30' }));
    const staying = await payroll.createEmployee(ctx, BY, person({ reference: 'E-002' }));
    await payroll.createPayroll(ctx, BY, pay(e.id, '2026-11'));

    day('2032-11-30');
    expect(await finance.purgeExpired(ctx)).toEqual({ deleted: 0, unpaid: [] });
    expect(await payroll.purgeExpired(ctx)).toEqual({ records: 0, employees: 0 });

    day('2032-12-01');
    expect(await finance.purgeExpired(ctx)).toEqual({ deleted: 1, unpaid: [gone.id] });
    // The leaver goes with their last record; a current employee stays.
    expect(await payroll.purgeExpired(ctx)).toEqual({ records: 1, employees: 1 });
    expect((await finance.listExpenses(ctx, {}, PAGE)).items.map((x) => x.id)).toEqual([kept.id]);
    expect((await payroll.listEmployees(ctx, {}, PAGE)).items.map((x) => x.id)).toEqual([
      staying.id,
    ]);
  });

  it('[EXP-6][PAY-6] a record already past its 6 years is refused, not taken and deleted the next day', async () => {
    expect(await refusal(finance.createExpense(ctx, BY, bill({ invoiceDate: '2020-12-15' })))).toBe(
      'invoice_too_old',
    );
    const made = await finance.createExpense(ctx, BY, bill({ invoiceDate: '2020-12-16' }));
    expect(
      await refusal(finance.updateExpense(ctx, BY, made.id, { invoiceDate: '2016-12-16' })),
    ).toBe('invoice_too_old');
    const preview = await importer.preview(ctx, csv(line({ invoice_date: '2016-12-01' })));
    expect(preview.rows[0]?.errors).toEqual([{ code: 'too_old', column: 'invoice_date' }]);

    const old = person({ startDate: '2015-01-05', endDate: '2020-12-15' });
    expect(await refusal(payroll.createEmployee(ctx, BY, old))).toBe('leaver_too_old');
    const e = await payroll.createEmployee(ctx, BY, { ...old, endDate: '2020-12-16' });
    expect(await refusal(payroll.updateEmployee(ctx, BY, e.id, { endDate: '2016-12-16' }))).toBe(
      'leaver_too_old',
    );
    expect(await refusal(payroll.createPayroll(ctx, BY, pay(e.id, '2020-11')))).toBe(
      'month_too_old',
    );
    const kept = await payroll.createPayroll(ctx, BY, pay(e.id, '2020-12'));
    expect(await refusal(payroll.updatePayroll(ctx, BY, kept.id, { month: '2016-12' }))).toBe(
      'month_too_old',
    );
    // What was taken outlives the next run of the purge.
    expect(await finance.purgeExpired(ctx)).toMatchObject({ deleted: 0 });
    expect(await payroll.purgeExpired(ctx)).toEqual({ records: 0, employees: 0 });
  });
});
