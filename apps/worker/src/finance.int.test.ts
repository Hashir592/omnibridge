import { randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { Notifier, pence, type TenantContext } from '@omnibridge/core';
import { generateKekLine, parseKeyring } from '@omnibridge/crypto';
import {
  AuditLog,
  CompanyRepository,
  createMainDb,
  FileRepository,
  FinanceFigureRepository,
  FinanceRepository,
  migrateMain,
  NotificationRepository,
  PayrollRepository,
  RecurringRepository,
  Tenancy,
  TransferRepository,
  WorkspaceDataKeys,
  WorkspaceRepository,
  type MainDbHandle,
} from '@omnibridge/db';
import { acceptUpload, EncryptedLocalFileStore, FileKeyStore } from '@omnibridge/files';
import { startRoleCluster, type RoleCluster } from '@omnibridge/testkit';
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { financeDailyHandler, financeRetentionHandler, sweepFinanceDaily } from './finance.ts';

const BY = { actor: { kind: 'system' as const } };
const PAGE = { offset: 0, limit: 20 };
const address = { line1: '1 Example Street', city: 'Testville', postcode: 'TE1 1ST' };

/** The daily finance jobs (T-1601) as the worker runs them: its own role, one transaction a job. */
describe('finance jobs (T-1601)', () => {
  let cluster: RoleCluster;
  let db: MainDbHandle;
  let owner: pg.Pool;
  let tenancy: Tenancy;
  let finance: FinanceRepository;
  let recurring: RecurringRepository;
  let payroll: PayrollRepository;
  let figures: FinanceFigureRepository;
  let transfers: TransferRepository;
  let store: EncryptedLocalFileStore;
  let daily: ReturnType<typeof financeDailyHandler>;
  let retention: ReturnType<typeof financeRetentionHandler>;
  let company = '';
  let ws = '';
  let clock = new Date();
  const emails: string[] = [];
  const root = mkdtempSync(join(tmpdir(), 'ob-finance-jobs-'));
  const now = () => clock;
  const day = (d: string) => {
    clock = new Date(`${d}T06:15:00.000Z`);
  };
  const inWs = <T>(fn: (ctx: TenantContext) => Promise<T>) =>
    tenancy.runWorkspace({ workspaceId: ws }, fn);
  const run = (handler: typeof daily) =>
    inWs((ctx) => handler({ ctx, payload: {} } as Parameters<typeof daily>[0]));
  const notices = async () =>
    (
      await inWs((c) =>
        new NotificationRepository(db.db).list(
          c,
          { userId: randomUUID(), tabs: 'all' },
          {},
          { limit: 50 },
        ),
      )
    ).items
      .filter((n) => n.state !== 'resolved')
      .map((n) => [n.type, n.severity, n.record.id, n.companyId]);

  beforeAll(async () => {
    cluster = await startRoleCluster('db-main', 'omnibridge', ['ob_owner', 'ob_worker']);
    await migrateMain(cluster.connection('ob_owner'));
    owner = new pg.Pool({ connectionString: cluster.container.getConnectionUri(), max: 1 });
    db = createMainDb({ ...cluster.connection('ob_worker'), max: 4 });
    tenancy = new Tenancy(db.db);
    const keyring = parseKeyring('secrets', generateKekLine(1));
    finance = new FinanceRepository(db.db, { dataKeys: new WorkspaceDataKeys(keyring), now });
    recurring = new RecurringRepository(db.db, { now });
    payroll = new PayrollRepository(db.db, { now });
    store = new EncryptedLocalFileStore({
      root,
      keys: new FileKeyStore(root, keyring),
      metadata: new FileRepository(db.db),
    });
    const notifier = new Notifier({
      store: new NotificationRepository(db.db),
      now,
      // What would be emailed: new, reopened or more serious (NTF-3).
      onRaised: (_ctx, raised, result) => {
        if (result.created || result.reopened || result.escalated) {
          emails.push(`${raised.type.code} ${raised.severity} ${raised.record.id}`);
        }
        return Promise.resolve();
      },
    });
    figures = new FinanceFigureRepository(db.db, { now });
    transfers = new TransferRepository(db.db, {
      now,
      render: () => Promise.reject(new Error('The worker makes no transfer record')),
    });
    const companies = new CompanyRepository(db.db);
    daily = financeDailyHandler({
      finance,
      recurring,
      notifier,
      recharges: { figures, transfers, companies, now },
    });
    retention = financeRetentionHandler({
      finance,
      payroll,
      files: store,
      notifier,
      audit: new AuditLog(db.db),
      now,
    });
  }, 300_000);

  afterAll(async () => {
    await db.destroy();
    await owner.end();
    await cluster.container.stop();
    rmSync(root, { recursive: true, force: true });
  });

  beforeEach(async () => {
    emails.length = 0;
    day('2026-12-15');
    ws = randomUUID();
    await tenancy.run({ workspaceId: ws, companyIds: [] }, (ctx) =>
      new WorkspaceRepository(db.db).create(ctx, { name: 'Finance jobs' }),
    );
    company = await inWs((c) =>
      new CompanyRepository(db.db).create(c, {
        legalName: 'First Ltd',
        tradingName: 'First',
        registeredAddress: address,
        isPurchasingCompany: true,
      }),
    );
  });

  const money = { basis: 'inclusive' as const, amount: pence(12_000n), rateBp: 2_000 };
  const bill = (over: object = {}) =>
    inWs((c) =>
      finance.createExpense(c, BY, {
        supplier: { name: 'Alder Trading' },
        category: { name: 'Utilities' },
        invoiceDate: '2026-12-01',
        dueDate: '2026-12-18',
        money,
        status: 'unpaid',
        ...over,
      }),
    );

  it('[ICT-5] from the 3rd, last month’s stock of the other companies is one draft each, once', async () => {
    const seller = await inWs((c) =>
      new CompanyRepository(db.db).create(c, {
        legalName: 'Second Ltd',
        tradingName: 'Second',
        registeredAddress: address,
      }),
    );
    const sold = (stock: { companyId: string; cogs: bigint }[]) =>
      vi.spyOn(figures, 'stockSold').mockResolvedValue(stock);
    const spy = sold([
      { companyId: company, cogs: 900n },
      { companyId: seller, cogs: 4_250n },
    ]);
    const drafts = async () =>
      (await inWs((c) => transfers.list(c, {}, PAGE))).items.map((t) => [
        t.state,
        t.fromCompanyId,
        t.toCompanyId,
        t.type,
        t.date,
        t.net,
        t.vat,
      ]);
    day('2026-12-02');
    await run(daily);
    expect(await drafts()).toEqual([]);
    await inWs((c) => figures.updateSettings(c, BY, { stockRecharge: false }));
    day('2026-12-03');
    await run(daily);
    expect(await drafts()).toEqual([]);
    await inWs((c) => figures.updateSettings(c, BY, { stockRecharge: true }));
    await run(daily);
    day('2026-12-04');
    await run(daily);
    const november = ['draft', company, seller, 'stock_recharge', '2026-11-30', 4_250n, 0n];
    expect(await drafts()).toEqual([november]);
    expect(spy).toHaveBeenLastCalledWith(expect.anything(), {
      from: '2026-11-01',
      to: '2026-11-30',
    });
    // An admin says no: not asked again for that month, but for the next one.
    const { items } = await inWs((c) => transfers.list(c, {}, PAGE));
    await inWs((c) => transfers.decide(c, BY, items[0]?.id ?? '', 1, 'dismiss'));
    await run(daily);
    expect(await drafts()).toEqual([]);
    sold([{ companyId: seller, cogs: 0n }]);
    day('2027-01-10');
    await run(daily);
    expect(await drafts()).toEqual([]);
    sold([{ companyId: seller, cogs: 100n }]);
    await run(daily);
    expect((await drafts()).map((d) => d[4])).toEqual(['2026-12-31']);
    // ADR-118 (2): more came back than was sold. The other way round, once, never a negative amount.
    sold([
      { companyId: company, cogs: -900n },
      { companyId: seller, cogs: -450n },
    ]);
    day('2027-02-03');
    await run(daily);
    sold([{ companyId: seller, cogs: 70n }]);
    await run(daily);
    expect((await drafts()).filter((d) => d[4] === '2027-01-31')).toEqual([
      ['draft', seller, company, 'stock_recharge', '2027-01-31', 450n, 0n],
    ]);
    const back = (await inWs((c) => transfers.list(c, {}, PAGE))).items.find(
      (t) => t.fromCompanyId === seller,
    );
    expect(back?.description).toBe('Stock put back in 01/2027, at cost');
    vi.restoreAllMocks();
  });

  it('[PLAT-2][REC-1] a closed workspace gets no recurring bill any more, also from a job that was waiting', async () => {
    await inWs((c) =>
      recurring.create(c, BY, {
        supplier: { name: 'Harbour Lettings' },
        category: { name: 'Rent' },
        money,
        frequency: 'monthly',
        startDate: '2026-12-20',
        autoPaid: true,
      }),
    );
    const become = (status: string) =>
      owner.query('UPDATE app.workspaces SET status = $2 WHERE id = $1', [ws, status]);
    const count = async () => (await inWs((c) => finance.listExpenses(c, {}, PAGE))).total;
    // A suspended client is still in business: its bills go on.
    await become('suspended');
    day('2026-12-20');
    await run(daily);
    expect(await count()).toBe(1);
    await become('archived');
    day('2027-02-20');
    await run(daily);
    expect(await count()).toBe(1);
    expect(emails).toHaveLength(1);
  });

  it('[AT-19][REC-2] a monthly template makes its entry once on the due date and notifies, each month', async () => {
    const t = await inWs((c) =>
      recurring.create(c, BY, {
        supplier: { name: 'Harbour Lettings' },
        category: { name: 'Rent' },
        money,
        frequency: 'monthly',
        startDate: '2026-12-20',
        autoPaid: true,
      }),
    );
    await run(daily);
    expect(await notices()).toEqual([]);

    day('2026-12-20');
    await run(daily);
    await run(daily);
    const count = async () => (await inWs((c) => finance.listExpenses(c, {}, PAGE))).total;
    expect(await count()).toBe(1);
    const sent = `finance.recurring_created info ${t.id}`;
    expect(emails).toEqual([sent]);

    day('2027-01-20');
    await run(daily);
    expect(await count()).toBe(2);
    // Told again, and still one notice for the template (NTF-5).
    expect(emails).toEqual([sent, sent]);
    expect(await notices()).toEqual([['finance.recurring_created', 'info', t.id, company]]);
  });

  it('[EXP-5][NTF-5] an unpaid bill keeps one notice: info until it is due, then a warning each week', async () => {
    const b = await bill();
    for (const d of ['2026-12-15', '2026-12-16', '2026-12-18', '2026-12-19', '2026-12-25']) {
      day(d);
      await run(daily);
      await run(daily);
      expect(await notices()).toHaveLength(1);
    }
    expect(emails).toEqual([
      `finance.bill_due info ${b.id}`,
      `finance.bill_due info ${b.id}`,
      `finance.bill_due warning ${b.id}`,
    ]);
    expect(await notices()).toEqual([['finance.bill_due', 'warning', b.id, company]]);
  });

  it('[EXP-6][PAY-6] after 6 years the expense, its file on disk, its reminder and the payroll go', async () => {
    const b = await bill();
    await run(daily);
    const fileId = await inWs(async (c) => {
      const id = await acceptUpload(
        { store, queue: { send: () => Promise.resolve(undefined) } as never },
        c,
        {
          bytes: Buffer.from('%PDF-1.7\n% a synthetic supplier invoice\n%%EOF\n'),
          filename: 'invoice.pdf',
          declaredType: 'application/pdf',
        },
      );
      await finance.addAttachment(c, BY, b.id, { fileId: id, filename: 'invoice.pdf' });
      const e = await payroll.createEmployee(c, BY, {
        name: 'Sam Example',
        reference: 'E-001',
        role: 'Packer',
        workMode: 'onsite',
        startDate: '2025-01-06',
        endDate: '2026-11-30',
        active: false,
      });
      await payroll.createPayroll(c, BY, {
        employeeId: e.id,
        month: '2026-11',
        paymentDate: '2026-11-28',
        totalCost: 250_000n,
        netPaid: 190_000n,
      });
      return id;
    });
    const path = join(
      root,
      readdirSync(root).find((d) => existsSync(join(root, d, `${fileId}.bin`))) ?? '',
      `${fileId}.bin`,
    );
    expect(existsSync(path)).toBe(true);
    // Bytes whose row never came (ADR-103 6): swept apart from this job; the listed file stays.
    const stray = join(dirname(path), `${randomUUID()}.bin`);
    writeFileSync(stray, 'synthetic');
    expect(await inWs((c) => store.purgeUnlisted(c, now()))).toBe(0);
    expect(await inWs((c) => store.purgeUnlisted(c, new Date('2032-11-30')))).toBe(1);
    expect(existsSync(stray)).toBe(false);
    expect(existsSync(path)).toBe(true);
    const purges = async () =>
      (
        await inWs((c) => new AuditLog(db.db).list(c, { action: 'finance.purged' }, { limit: 10 }))
      ).items.map((e) => e.after);

    day('2032-11-30');
    await run(retention);
    expect(existsSync(path)).toBe(true);
    expect(await purges()).toEqual([]);

    day('2032-12-01');
    await run(retention);
    await run(retention);
    expect(existsSync(path)).toBe(false);
    expect((await inWs((c) => finance.listExpenses(c, {}, PAGE))).total).toBe(0);
    expect((await inWs((c) => payroll.listEmployees(c, {}, PAGE))).total).toBe(0);
    expect(await notices()).toEqual([]);
    // One entry, with counts only.
    expect(await purges()).toEqual([{ expenses: 1, payroll_records: 1, employees: 1, files: 1 }]);
  });

  it('[REC-2][EXP-6][PLAT-2] the daily sweep queues both jobs once per workspace and London day, and for a closed one retention only', async () => {
    const sent: string[] = [];
    const n = await sweepFinanceDaily({
      directory: {
        listIds: () => Promise.resolve(['closed', 'w1', 'w2']),
        listOpenIds: () => Promise.resolve(['w1', 'w2']),
      },
      queue: {
        send: (
          job: { type: string },
          input: { ctx: { workspaceId: string }; idempotencyKey: string },
        ) => {
          sent.push(`${input.ctx.workspaceId} ${job.type} ${input.idempotencyKey}`);
          return Promise.resolve(undefined);
        },
      } as never,
      // 00:30 in London on 1 July, still 30 June in UTC.
      now: new Date('2027-06-30T23:30:00.000Z'),
    });
    expect(n).toBe(3);
    expect(sent).toEqual([
      'closed finance.retention finance.retention:2027-07-01',
      'w1 finance.daily finance.daily:2027-07-01',
      'w1 finance.retention finance.retention:2027-07-01',
      'w2 finance.daily finance.daily:2027-07-01',
      'w2 finance.retention finance.retention:2027-07-01',
    ]);
  });
});
