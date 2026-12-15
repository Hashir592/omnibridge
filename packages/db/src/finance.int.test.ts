import { randomUUID } from 'node:crypto';
import { pence, type TenantContext } from '@omnibridge/core';
import { generateKekLine, parseKeyring } from '@omnibridge/crypto';
import { startRoleCluster, type RoleCluster } from '@omnibridge/testkit';
import { Kysely, PostgresDialect, sql } from 'kysely';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { WorkspaceDataKeys } from './data-keys.ts';
import { FileRepository } from './files.ts';
import { FinanceRefused } from './finance-shared.ts';
import { FinanceRepository, type ExpenseInput } from './finance.ts';
import { migrateMain } from './migrate.ts';
import type { MainDb } from './schema.ts';
import { withTenantTransaction } from './tenant.ts';

const NOW = new Date('2026-12-15T10:00:00.000Z');
const BANK = {
  accountName: 'PIIMARK-Alder Trading',
  sortCode: '102030',
  accountNumber: '87654321',
  iban: null,
};
const BY = { actor: { kind: 'system' as const } };

/**
 * The M16 finance tables on real PostgreSQL (T-1601, ADR-102): expenses per company, suppliers and
 * categories per workspace, bank details as ciphertext, money that always adds up.
 */
describe('finance records (T-1601)', () => {
  let cluster: RoleCluster;
  let db: Kysely<MainDb>;
  let owner: pg.Pool;
  let finance: FinanceRepository;
  let ctx: TenantContext;
  let purchasing = '';
  let second = '';

  const addWorkspace = async () => {
    const workspaceId = randomUUID();
    const companies = [randomUUID(), randomUUID()];
    const scoped: TenantContext = { workspaceId, companyIds: companies };
    await withTenantTransaction(db, scoped, async (trx) => {
      await trx.insertInto('app.workspaces').values({ id: workspaceId, name: 'Finance' }).execute();
      for (const [i, id] of companies.entries()) {
        await trx
          .insertInto('app.companies')
          .values({
            id,
            workspace_id: workspaceId,
            legal_name: `Company ${String(i)} Ltd`,
            trading_name: `Company ${String(i)}`,
            address_line1: '1 Test Street',
            address_city: 'Testville',
            address_postcode: 'TE1 1ST',
            is_purchasing_company: i === 0,
            is_fulfilment_provider: i === 0,
          })
          .execute();
      }
    });
    return { ctx: scoped, companies };
  };

  const input = (over: Partial<ExpenseInput> = {}): ExpenseInput => ({
    supplier: { name: 'Alder Trading' },
    category: { name: 'Stock purchases' },
    invoiceDate: '2026-12-01',
    dueDate: '2026-12-31',
    money: { basis: 'inclusive', amount: pence(12_000n), rateBp: 2_000 },
    status: 'unpaid',
    ...over,
  });
  const refusal = (p: Promise<unknown>) =>
    p.then(
      () => 'saved',
      (err: unknown) => (err instanceof FinanceRefused ? err.code : String(err)),
    );

  beforeAll(async () => {
    cluster = await startRoleCluster('db-main', 'omnibridge', ['ob_owner', 'ob_app']);
    await migrateMain(cluster.connection('ob_owner'));
    db = new Kysely<MainDb>({
      dialect: new PostgresDialect({
        pool: new pg.Pool({ ...cluster.connection('ob_app'), max: 4 }),
      }),
    });
    owner = new pg.Pool({ connectionString: cluster.container.getConnectionUri(), max: 1 });
    finance = new FinanceRepository(db, {
      dataKeys: new WorkspaceDataKeys(parseKeyring('secrets', generateKekLine(1))),
      now: () => NOW,
    });
    const w = await addWorkspace();
    ctx = w.ctx;
    [purchasing = '', second = ''] = w.companies;
  }, 300_000);

  afterAll(async () => {
    await db.destroy();
    await owner.end();
    await cluster.container.stop();
  });

  it('[TEN-1][EXP-2] expenses and templates are company-scoped; suppliers and categories are shared', async () => {
    const { rows } = await owner.query<{ table: string; company: boolean }>(
      `SELECT c.table_name AS table, bool_or(c.column_name = 'company_id') AS company
         FROM information_schema.columns c
        WHERE c.table_schema = 'app'
          AND c.table_name IN ('expenses', 'expense_attachments', 'recurring_expenses',
                               'suppliers', 'expense_categories')
        GROUP BY 1 ORDER BY 1`,
    );
    expect(rows).toEqual([
      { table: 'expense_attachments', company: true },
      { table: 'expense_categories', company: false },
      { table: 'expenses', company: true },
      { table: 'recurring_expenses', company: true },
      { table: 'suppliers', company: false },
    ]);
    // ADR-051: the company policies bind the role group, so the worker is scoped like the web app.
    const { rows: policies } = await owner.query<{ name: string; roles: string }>(
      `SELECT policyname AS name, roles::text AS roles FROM pg_policies
        WHERE schemaname = 'app' AND permissive = 'RESTRICTIVE'
          AND tablename IN ('expenses', 'expense_attachments', 'recurring_expenses') ORDER BY 1`,
    );
    expect(policies).toEqual([
      { name: 'expense_attachments_scope', roles: '{ob_tenant_rw}' },
      { name: 'expenses_scope', roles: '{ob_tenant_rw}' },
      { name: 'recurring_expenses_scope', roles: '{ob_tenant_rw}' },
    ]);
  });

  it('[EXP-2] the seed categories are there once, with Payroll and Intercompany as system ones', async () => {
    const w = await addWorkspace();
    const [first] = await Promise.all([
      finance.listCategories(w.ctx),
      finance.listCategories(w.ctx),
    ]);
    expect(first.filter((c) => !c.system).map((c) => c.name)).toEqual([
      'Other',
      'Packaging & consumables',
      'Postage & carriage',
      'Professional fees',
      'Rent',
      'Software & subscriptions',
      'Stock purchases',
      'Utilities',
    ]);
    expect(first.filter((c) => c.system).map((c) => c.name)).toEqual(['Intercompany', 'Payroll']);
    expect(await finance.listCategories(w.ctx)).toEqual(first);
  });

  it('[EXP-2] a name typed twice, in any case or spacing, is one supplier and one category', async () => {
    const a = await finance.createExpense(
      ctx,
      BY,
      input({ supplier: { name: 'Birch  Supplies' }, category: { name: 'Tools' } }),
    );
    const b = await finance.createExpense(
      ctx,
      BY,
      input({ supplier: { name: 'birch supplies' }, category: { name: 'TOOLS' } }),
    );
    expect(b.supplier).toEqual(a.supplier);
    expect(b.category).toEqual(a.category);
    expect(a.supplier.name).toBe('Birch Supplies');
    for (const category of ['Payroll', 'intercompany']) {
      expect(
        await refusal(finance.createExpense(ctx, BY, input({ category: { name: category } }))),
      ).toBe('system_category');
    }
  });

  it('[EXP-1][FIN-1] the saved row adds up, and the database refuses one that does not', async () => {
    const row = await finance.createExpense(ctx, BY, input());
    expect(row).toMatchObject({ net: 10_000n, vat: 2_000n, gross: 12_000n, vatEdited: false });
    const edited = await finance.createExpense(
      ctx,
      BY,
      input({
        money: { basis: 'exclusive', amount: pence(999n), rateBp: 2_000, vat: pence(199n) },
      }),
    );
    expect(edited).toMatchObject({ net: 999n, vat: 199n, gross: 1_198n, vatEdited: true });
    await expect(
      owner.query('UPDATE app.expenses SET gross_pence = gross_pence + 1 WHERE id = $1', [row.id]),
    ).rejects.toThrow(/expenses_adds_up/);
  });

  it('[EXP-4] an expense is booked to the purchasing company; any other needs a reason', async () => {
    const own = await finance.createExpense(ctx, BY, input());
    expect(own.companyId).toBe(purchasing);
    expect(await refusal(finance.createExpense(ctx, BY, input({ companyId: second })))).toBe(
      'reason_required',
    );
    const other = await finance.createExpense(
      ctx,
      BY,
      input({ companyId: second, reason: 'Their own warehouse rent' }),
    );
    expect(other.companyId).toBe(second);
    const { history } = await finance.getExpense(ctx, other.id);
    expect(history[0]).toMatchObject({ action: 'created', reason: 'Their own warehouse rent' });
  });

  it('[EXP-4][PERM-3] a move needs a reason and both companies, and its attachments go with it', async () => {
    const row = await finance.createExpense(ctx, BY, input());
    const file = randomUUID();
    await new FileRepository(db).insert(ctx, {
      id: file,
      contentType: 'application/pdf',
      sizeBytes: 10,
      keyVersion: 1,
      deleteAfter: null,
    });
    await finance.addAttachment(ctx, BY, row.id, { fileId: file, filename: 'invoice.pdf' });
    expect(await refusal(finance.moveExpense(ctx, BY, row.id, second, '   '))).toBe(
      'reason_required',
    );
    // A user with only the first company can neither see the second nor move anything to it.
    const child: TenantContext = { workspaceId: ctx.workspaceId, companyIds: [purchasing] };
    expect(
      await refusal(finance.moveExpense(child, BY, row.id, second, 'Wrong company picked')),
    ).toBe('not_found');
    const moved = await finance.moveExpense(ctx, BY, row.id, second, 'Wrong company picked');
    expect(moved.companyId).toBe(second);
    expect(await refusal(finance.getExpense(child, row.id))).toBe('not_found');
    const detail = await finance.getExpense(ctx, row.id);
    expect(detail.attachments).toHaveLength(1);
    expect(detail.history[0]).toMatchObject({
      action: 'company_moved',
      reason: 'Wrong company picked',
      changes: [{ field: 'company_id', before: purchasing, after: second }],
    });
    // ARCHITECTURE 6.1: someone who may not see the old company is not told which one it was.
    const other: TenantContext = { workspaceId: ctx.workspaceId, companyIds: [second] };
    const { history } = await finance.getExpense(other, row.id);
    expect(history[0]?.changes).toEqual([
      { field: 'company_id', before: 'another company', after: second },
    ]);
    expect(JSON.stringify(history)).not.toContain(purchasing);
  });

  it('[FIN-3] create, edit, pay and delete are in the audit log with before and after values', async () => {
    const row = await finance.createExpense(ctx, BY, input({ invoiceNumber: 'A-1' }));
    await finance.updateExpense(ctx, BY, row.id, {
      money: { basis: 'inclusive', amount: pence(6_000n), rateBp: 2_000 },
      invoiceNumber: 'A-2',
    });
    await finance.updateExpense(ctx, BY, row.id, { status: 'paid', paidDate: '2026-12-10' });
    const { history } = await finance.getExpense(ctx, row.id);
    expect(history.map((h) => h.action)).toEqual(['paid', 'edited', 'created']);
    expect(history[1]?.changes).toEqual(
      expect.arrayContaining([
        { field: 'gross_pence', before: '12000', after: '6000' },
        { field: 'invoice_number', before: 'A-1', after: 'A-2' },
      ]),
    );
    expect(history[0]?.changes).toEqual(
      expect.arrayContaining([
        { field: 'status', before: 'unpaid', after: 'paid' },
        { field: 'paid_date', before: null, after: '2026-12-10' },
      ]),
    );
    await finance.deleteExpense(ctx, BY, row.id);
    const { rows } = await owner.query<{ before: Record<string, unknown>; after: unknown }>(
      `SELECT before, after FROM app.audit_events WHERE action = 'finance.deleted' AND entity_id = $1`,
      [row.id],
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]?.before).toMatchObject({ gross_pence: 6_000, supplier: 'Alder Trading' });
  });

  it('[EXP-1] paid needs a paid date, and an unpaid expense has none', async () => {
    expect(await refusal(finance.createExpense(ctx, BY, input({ status: 'paid' })))).toBe(
      'paid_date_required',
    );
    expect(await refusal(finance.createExpense(ctx, BY, input({ paidDate: '2026-12-02' })))).toBe(
      'paid_date_unpaid',
    );
    const row = await finance.createExpense(
      ctx,
      BY,
      input({ status: 'paid', paidDate: '2026-12-02' }),
    );
    const back = await finance.updateExpense(ctx, BY, row.id, { status: 'unpaid' });
    expect(back).toMatchObject({ status: 'unpaid', paidDate: null });
  });

  it('[EXP-3] bank details are ciphertext at rest, per supplier, and never in the audit log', async () => {
    const one = await finance.createSupplier(ctx, BY, { name: 'Cedar Ltd', vatNumber: null });
    const two = await finance.createSupplier(ctx, BY, { name: 'Dogwood Ltd', vatNumber: null });
    const saved = await finance.setBankDetails(ctx, BY, one.id, BANK);
    expect(saved.hasBankDetails).toBe(true);
    expect(await finance.bankDetails(ctx, one.id)).toEqual(BANK);
    expect(await finance.bankDetails(ctx, two.id)).toBeNull();
    const { rows } = await owner.query<{ raw: Buffer }>(
      'SELECT bank_details AS raw FROM app.suppliers WHERE id = $1',
      [one.id],
    );
    expect(rows[0]?.raw.toString('latin1')).not.toMatch(/87654321|102030|PIIMARK/);
    // Copied onto another supplier's row, the ciphertext does not open (the AAD names the row).
    await owner.query(
      `UPDATE app.suppliers t SET bank_details = s.bank_details, bank_key_version = s.bank_key_version
         FROM app.suppliers s WHERE s.id = $1 AND t.id = $2`,
      [one.id, two.id],
    );
    await expect(finance.bankDetails(ctx, two.id)).rejects.toThrow();
    const { rows: audit } = await owner.query<{ text: string }>(
      `SELECT coalesce(string_agg(before::text || after::text, ' '), '') AS text
         FROM app.audit_events WHERE entity_type = 'supplier'`,
    );
    expect(audit[0]?.text).not.toMatch(/87654321|102030|PIIMARK/);
    expect((await finance.setBankDetails(ctx, BY, one.id, null)).hasBankDetails).toBe(false);
  });

  it('[EXP-2] a supplier cannot take the name of another', async () => {
    const one = await finance.createSupplier(ctx, BY, { name: 'Elm Ltd', vatNumber: null });
    expect(
      await refusal(finance.createSupplier(ctx, BY, { name: 'ELM ltd', vatNumber: null })),
    ).toBe('duplicate_name');
    const two = await finance.createSupplier(ctx, BY, { name: 'Fir Ltd', vatNumber: null });
    expect(await refusal(finance.updateSupplier(ctx, BY, two.id, { name: 'Elm Ltd' }))).toBe(
      'duplicate_name',
    );
    expect(await finance.updateSupplier(ctx, BY, one.id, { name: 'ELM LTD' })).toMatchObject({
      name: 'ELM LTD',
    });
  });

  it('[FIN-2][PERM-3] a list and its totals cover the permitted companies only', async () => {
    const w = await addWorkspace();
    const [first = '', other = ''] = w.companies;
    await finance.createExpense(w.ctx, BY, input({ invoiceNumber: 'L-1' }));
    await finance.createExpense(w.ctx, BY, input({ dueDate: '2026-12-01', invoiceNumber: 'L-2' }));
    await finance.createExpense(
      w.ctx,
      BY,
      input({ companyId: other, reason: 'Second company bill', invoiceNumber: 'M-1' }),
    );
    const all = await finance.listExpenses(w.ctx, {}, { offset: 0, limit: 2 });
    expect(all.items).toHaveLength(2);
    expect(all.total).toBe(3);
    // The totals are those of every matching row, not of the page.
    expect(all.totals).toEqual({ net: 30_000n, vat: 6_000n, gross: 36_000n });
    const child: TenantContext = { workspaceId: w.ctx.workspaceId, companyIds: [first] };
    const some = await finance.listExpenses(child, {}, { offset: 0, limit: 50 });
    expect(some.total).toBe(2);
    expect(some.totals.gross).toBe(24_000n);
    const late = await finance.listExpenses(w.ctx, { overdue: true }, { offset: 0, limit: 50 });
    expect(late.items.map((e) => [e.invoiceNumber, e.overdue])).toEqual([['L-2', true]]);
    const byNumber = await finance.listExpenses(w.ctx, { q: 'm-' }, { offset: 0, limit: 50 });
    expect(byNumber.items.map((e) => e.invoiceNumber)).toEqual(['M-1']);
    // A wildcard typed in the search is a character, not a pattern.
    expect((await finance.listExpenses(w.ctx, { q: '%' }, { offset: 0, limit: 50 })).total).toBe(0);
  });

  it('[EXP-6] a file is kept 6 years from the invoice date, and a removed one goes at the next purge', async () => {
    const files = new FileRepository(db);
    const attach = async (expenseId: string) => {
      const id = randomUUID();
      await files.insert(ctx, {
        id,
        contentType: 'application/pdf',
        sizeBytes: 10,
        keyVersion: 1,
        deleteAfter: null,
      });
      const a = await finance.addAttachment(ctx, BY, expenseId, {
        fileId: id,
        filename: 'invoice.pdf',
      });
      return { file: id, attachment: a.id };
    };
    const row = await finance.createExpense(ctx, BY, input({ invoiceDate: '2026-02-28' }));
    const kept = await attach(row.id);
    expect((await files.get(ctx, kept.file))?.deleteAfter).toEqual(
      new Date('2032-02-28T00:00:00.000Z'),
    );
    await finance.updateExpense(ctx, BY, row.id, { invoiceDate: '2026-07-01' });
    // Midnight in London, in summer time.
    expect((await files.get(ctx, kept.file))?.deleteAfter).toEqual(
      new Date('2032-06-30T23:00:00.000Z'),
    );
    const gone = await attach(row.id);
    await finance.deleteAttachment(ctx, BY, row.id, gone.attachment);
    expect(await files.listExpired(ctx, NOW)).toContain(gone.file);
    // An infected file is not kept, whatever happens to its expense afterwards.
    const infected = await attach(row.id);
    await files.setState(ctx, infected.file, 'infected');
    await finance.updateExpense(ctx, BY, row.id, { invoiceDate: '2026-07-02' });
    expect(await files.listExpired(ctx, new Date(Date.now() + 1_000))).toContain(infected.file);
    await finance.deleteExpense(ctx, BY, row.id);
    expect(await files.listExpired(ctx, NOW)).toEqual(
      expect.arrayContaining([gone.file, kept.file]),
    );
  });

  it('[TEN-1] another workspace’s supplier, category, company and expense are not there', async () => {
    const w = await addWorkspace();
    const theirs = await finance.createExpense(w.ctx, BY, input({ category: { name: 'Theirs' } }));
    for (const over of [
      { supplier: { id: theirs.supplier.id } },
      { category: { id: theirs.category.id } },
      { companyId: theirs.companyId, reason: 'Aimed at another workspace' },
    ]) {
      expect(await refusal(finance.createExpense(ctx, BY, input(over)))).toBe('not_found');
    }
    expect(await refusal(finance.getExpense(ctx, theirs.id))).toBe('not_found');
    expect(await refusal(finance.deleteExpense(ctx, BY, theirs.id))).toBe('not_found');
    // And the composite keys hold even for the table owner.
    await expect(
      withTenantTransaction(db, ctx, (trx) =>
        sql`UPDATE app.expenses SET supplier_id = ${theirs.supplier.id}::uuid`.execute(trx),
      ),
    ).rejects.toThrow(/foreign key/);
  });

  it('[EXP-7] a stock purchase moves no stock', async () => {
    await finance.createExpense(ctx, BY, input({ category: { name: 'Stock purchases' } }));
    const { rows } = await owner.query<{ n: string }>(
      'SELECT count(*) AS n FROM app.stock_movements WHERE workspace_id = $1',
      [ctx.workspaceId],
    );
    expect(rows[0]?.n).toBe('0');
  });
});
