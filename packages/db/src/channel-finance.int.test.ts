import { randomUUID } from 'node:crypto';
import { feeAmounts, pence, type FeeRule, type TenantContext } from '@omnibridge/core';
import { startRoleCluster, wholeTransactions, type RoleCluster } from '@omnibridge/testkit';
import { Kysely, PostgresDialect, sql } from 'kysely';
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  ChannelFinanceRepository,
  type ChannelEntry,
  type ChannelPayout,
  type FinanceAccount,
} from './channel-finance.ts';
import { FinanceRefused } from './finance-shared.ts';
import { migrateMain } from './migrate.ts';
import type { MainDb } from './schema.ts';
import { withTenantTransaction } from './tenant.ts';
import { TransferRepository, type TransferInput, type TransferRecord } from './transfers.ts';

const NOW = new Date('2026-12-15T10:00:00.000Z');
const ALL = { offset: 0, limit: 200 };

/**
 * T-1701 on real PostgreSQL (ADR-112): channel rows once each and never changed, their VAT, the
 * payouts they add up to, and transfers only for somebody with both companies.
 */
describe('channel finance and transfers (T-1701)', () => {
  let cluster: RoleCluster;
  let db: Kysely<MainDb>;
  let owner: pg.Pool;
  let finance: ChannelFinanceRepository;
  let transfers: TransferRepository;
  let drawn: TransferRecord[] = [];
  let ctx: TenantContext;
  let first = '';
  let second = '';
  let amazon: FinanceAccount;
  let ebay: FinanceAccount;
  let by: { actor: { kind: 'user'; userId: string } };

  const only = (...companyIds: string[]): TenantContext => ({ ...ctx, companyIds });
  const refusal = (p: Promise<unknown>) =>
    p.then(
      () => 'saved',
      (err: unknown) => (err instanceof FinanceRefused ? err.code : String(err)),
    );
  const entry = (over: Partial<ChannelEntry> = {}): ChannelEntry => ({
    transactionRef: 'T-1',
    line: 'fee:Commission',
    kind: 'fee',
    code: 'Commission',
    amount: -1_200,
    vat: null,
    orderRef: null,
    payoutRef: null,
    postedAt: new Date('2026-12-10T09:00:00.000Z'),
    ...over,
  });
  const store = (account: FinanceAccount, rows: readonly ChannelEntry[]) =>
    finance.storeEntries(ctx, account, wholeTransactions(rows), NOW);
  const payout = (over: Partial<ChannelPayout> = {}): ChannelPayout => ({
    payoutRef: 'P-1',
    state: 'paid',
    net: 8_800,
    opening: 0,
    periodFrom: new Date('2026-12-01T00:00:00.000Z'),
    periodTo: new Date('2026-12-14T00:00:00.000Z'),
    paidAt: new Date('2026-12-14T12:00:00.000Z'),
    ...over,
  });
  const rowsOf = async (account: FinanceAccount) => {
    const { rows } = await owner.query<{ line: string; revision: string; amount_pence: string }>(
      `SELECT line, revision, amount_pence FROM app.channel_entries
        WHERE channel_account_id = $1 ORDER BY transaction_ref, line, revision`,
      [account.channelAccountId],
    );
    return rows.map((r) => [r.line, Number(r.revision), Number(r.amount_pence)]);
  };

  beforeAll(async () => {
    cluster = await startRoleCluster('db-main', 'omnibridge', ['ob_owner', 'ob_app']);
    await migrateMain(cluster.connection('ob_owner'));
    db = new Kysely<MainDb>({
      dialect: new PostgresDialect({
        pool: new pg.Pool({ ...cluster.connection('ob_app'), max: 4 }),
      }),
    });
    owner = new pg.Pool({ connectionString: cluster.container.getConnectionUri(), max: 1 });
    finance = new ChannelFinanceRepository(db, { now: () => NOW });
    transfers = new TransferRepository(db, {
      now: () => NOW,
      render: (record) => {
        drawn.push(record);
        return Promise.resolve(new TextEncoder().encode(`%PDF v${String(record.version)}`));
      },
    });
  }, 300_000);

  afterAll(async () => {
    await db.destroy();
    await owner.end();
    await cluster.container.stop();
  });

  // Each test has its own workspace: two companies, an Amazon and an eBay account in the first.
  beforeEach(async () => {
    drawn = [];
    const workspaceId = randomUUID();
    [first, second] = [randomUUID(), randomUUID()];
    ctx = { workspaceId, companyIds: [first, second] };
    amazon = { channelAccountId: randomUUID(), companyId: first, provider: 'amazon' };
    ebay = { channelAccountId: randomUUID(), companyId: first, provider: 'ebay' };
    const userId = randomUUID();
    by = { actor: { kind: 'user', userId } };
    await owner.query(`INSERT INTO app.users (id, email, name) VALUES ($1, $2, 'Test Admin')`, [
      userId,
      `${userId}@example.test`,
    ]);
    await withTenantTransaction(db, ctx, async (trx) => {
      await trx.insertInto('app.workspaces').values({ id: workspaceId, name: 'Fees' }).execute();
      for (const [i, id] of [first, second].entries()) {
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
          })
          .execute();
      }
      for (const a of [amazon, ebay]) {
        await trx
          .insertInto('app.channel_accounts')
          .values({
            id: a.channelAccountId,
            workspace_id: workspaceId,
            company_id: a.companyId,
            provider: a.provider,
            display_name: a.provider,
          })
          .execute();
      }
    });
    await owner.query(
      `INSERT INTO app.memberships (workspace_id, user_id, role) VALUES ($1, $2, 'admin')`,
      [workspaceId, userId],
    );
  });

  it('[FEE-1] a transaction read again is the same row; a corrected one adds rows and changes none', async () => {
    expect(await store(amazon, [entry()])).toEqual({ added: 1 });
    expect(await store(amazon, [entry()])).toEqual({ added: 0 });
    expect(await rowsOf(amazon)).toEqual([['fee:Commission', 1, -1_200]]);

    await store(amazon, [entry({ amount: -900 })]);
    await store(amazon, [entry({ amount: -900 })]);
    expect(await rowsOf(amazon)).toEqual([
      ['fee:Commission', 1, -1_200],
      ['fee:Commission', 2, 1_200],
      ['fee:Commission', 3, -900],
    ]);

    // A part the channel no longer names is taken back; it can come again.
    const sale = entry({ line: 'sale:Principal', kind: 'sale', code: 'Principal', amount: 5_000 });
    await store(amazon, [sale]);
    await store(amazon, [sale]);
    const { totals, total } = await finance.listFees(ctx, {}, ALL);
    expect([total, totals.gross]).toEqual([4, 0n]);
    await store(amazon, [sale, entry({ amount: -900 })]);
    expect((await finance.listFees(ctx, {}, ALL)).totals.gross).toBe(900n);

    // The same number on another account is another transaction.
    await store(ebay, [entry({ code: 'AD_FEE' })]);
    expect(await rowsOf(ebay)).toHaveLength(1);
  });

  it('[FEE-1] a transaction that comes twice in one answer is stored once, the last one', async () => {
    const twice = [entry(), entry({ amount: -900 })];
    expect(await store(amazon, twice)).toEqual({ added: 1 });
    expect(await store(amazon, twice)).toEqual({ added: 0 });
    expect(await rowsOf(amazon)).toEqual([['fee:Commission', 1, -900]]);
  });

  /** Every row of the fee, as the sums of the Finance tab see them. */
  const feeSums = async () => {
    const { totals } = await finance.listFees(ctx, {}, ALL);
    return [totals.net, totals.vat, totals.gross];
  };

  it('[FEE-1][FEE-2] a correction while an admin sets the VAT rule never mixes the old rule with the new', async () => {
    await store(amazon, [entry({ line: 'fee:NewThing', code: 'NewThing' })]);
    const id = (await finance.listFeeTypes(ctx, {})).items[0]?.id ?? '';
    const holder = await owner.connect();
    const waiting = async (sessions: number) => {
      for (;;) {
        const { rows } = await holder.query<{ n: string }>(
          'SELECT count(DISTINCT pid) AS n FROM pg_locks WHERE NOT granted',
        );
        if (Number(rows[0]?.n) >= sessions) return;
        await new Promise((r) => setTimeout(r, 20));
      }
    };
    // Both wait for the fee type, the admin first: the correction goes on once the rule is there.
    await holder.query('BEGIN');
    await holder.query('SELECT 1 FROM app.fee_types WHERE id = $1 FOR UPDATE', [id]);
    const deciding = finance.setFeeType(ctx, by, id, { treatment: 'uk_vat', includesVat: true });
    await waiting(1);
    const correcting = store(amazon, [
      entry({ line: 'fee:NewThing', code: 'NewThing', amount: -600 }),
    ]);
    await waiting(2);
    await holder.query('COMMIT');
    holder.release();
    await Promise.all([deciding, correcting]);
    expect(await feeSums()).toEqual([500n, 100n, 600n]);
  });

  it('[FEE-1] a fee the channel takes away is taken back, and nothing is stored for one never seen', async () => {
    const gone = (over: Partial<ChannelEntry> = {}) => {
      const { transactionRef, orderRef, payoutRef, postedAt } = entry(over);
      return { transactionRef, orderRef, payoutRef, postedAt, parts: [] };
    };
    await store(amazon, [entry()]);
    await finance.storeEntries(ctx, amazon, [gone(), gone({ transactionRef: 'T-new' })], NOW);
    await finance.storeEntries(ctx, amazon, [gone()], NOW);
    expect(await rowsOf(amazon)).toEqual([
      ['fee:Commission', 1, -1_200],
      ['fee:Commission', 2, 1_200],
    ]);
    expect(await feeSums()).toEqual([0n, 0n, 0n]);
    // It can come back.
    await store(amazon, [entry()]);
    expect(await feeSums()).toEqual([1_000n, 200n, 1_200n]);
  });

  it('[FEE-1] of a transaction that comes twice in one answer the last copy counts whole', async () => {
    const sale = entry({ line: 'sale:Principal', kind: 'sale', code: 'Principal', amount: 5_000 });
    // The second copy has no fee any more.
    await store(amazon, [sale, entry(), sale]);
    expect(await rowsOf(amazon)).toEqual([['sale:Principal', 1, 5_000]]);
    await store(amazon, [sale, entry()]);
    await store(amazon, [sale, entry(), sale]);
    expect(await feeSums()).toEqual([0n, 0n, 0n]);
  });

  it('[FEE-1][VQ-3] a charge moved to another day in London, or to another order, is a correction', async () => {
    const at = (iso: string, over: Partial<ChannelEntry> = {}) =>
      entry({ postedAt: new Date(iso), orderRef: 'A-1', ...over });
    const april = { from: '2026-04-01', to: '2026-04-30' };
    const may = { from: '2026-05-01', to: '2026-05-31' };
    const gross = async (range: object) => (await finance.listFees(ctx, range, ALL)).totals.gross;
    await store(amazon, [at('2026-04-30T22:59:00.000Z')]);
    // Another minute, or the same one written differently, is the same day: no new row.
    expect(await store(amazon, [at('2026-04-30T23:59:00.000+01:00')])).toEqual({ added: 0 });
    expect(await store(amazon, [at('2026-04-30T08:00:00.000Z')])).toEqual({ added: 0 });
    expect([await gross(april), await gross(may)]).toEqual([1_200n, 0n]);
    expect(await store(amazon, [at('2026-04-30T23:00:00.000Z')])).toEqual({ added: 2 });
    expect([await gross(april), await gross(may)]).toEqual([0n, 1_200n]);

    const perOrder = async () => {
      const { items } = await finance.listFees(ctx, {}, ALL);
      const sum = (ref: string) =>
        items.reduce((n, f) => (f.order?.orderRef === ref ? n + f.gross : n), 0n);
      return [sum('A-1'), sum('A-2')];
    };
    await store(amazon, [at('2026-04-30T23:00:00.000Z', { orderRef: 'A-2' })]);
    expect(await perOrder()).toEqual([0n, 1_200n]);
  });

  it('[FEE-1] nobody can change or delete what the channel said', async () => {
    await store(amazon, [entry()]);
    const run = (statement: ReturnType<typeof sql>) =>
      withTenantTransaction(db, ctx, (trx) => statement.execute(trx)).then(
        () => 'done',
        (err: unknown) => (err as { code?: string }).code,
      );
    expect(await run(sql`UPDATE app.channel_entries SET amount_pence = 0`)).toBe('23514');
    expect(await run(sql`UPDATE app.channel_entries SET posted_on = '2020-01-01'`)).toBe('23514');
    expect(await run(sql`DELETE FROM app.channel_entries`)).toBe('42501');
    expect(await run(sql`DELETE FROM app.channel_payouts`)).toBe('42501');
  });

  it('[FEE-2] an unknown fee type claims no VAT and is listed until an admin decides', async () => {
    const rows = [
      entry(),
      entry({ transactionRef: 'T-2', line: 'fee:NewThing', code: 'NewThing', amount: -1_000 }),
      entry({
        transactionRef: 'T-3',
        line: 'fee:NewThing',
        code: 'NewThing',
        amount: -600,
        vat: -100,
      }),
    ];
    await store(amazon, rows);
    const undecided = await finance.listFees(ctx, { vatSource: 'undecided' }, ALL);
    expect(undecided.items).toMatchObject([
      { net: 1_000n, vat: 0n, gross: 1_000n, reverseChargeVat: 0n, treatment: null },
    ]);
    const types = await finance.listFeeTypes(ctx, {});
    expect(types.undecided).toBe(1);
    expect(types.items[0]).toMatchObject({ code: 'NewThing', treatment: null, feeCount: 2 });

    const decided = await finance.setFeeType(ctx, by, types.items[0]?.id ?? '', {
      treatment: 'uk_vat',
      includesVat: false,
    });
    expect(decided).toMatchObject({ decidedBy: 'admin', treatment: 'uk_vat', gross: 1_800n });
    const { items } = await finance.listFees(ctx, { feeTypeId: decided.id }, ALL);
    // The channel's own figure stays; the other one is worked out.
    expect(items.map((f) => [f.net, f.vat, f.gross, f.vatSource]).sort()).toEqual(
      [
        [1_000n, 200n, 1_200n, 'derived'],
        [500n, 100n, 600n, 'channel'],
      ].sort(),
    );
    expect((await finance.listFeeTypes(ctx, { undecided: true })).items).toEqual([]);
    const { rows: audit } = await owner.query(
      `SELECT 1 FROM app.audit_events WHERE workspace_id = $1 AND action = 'fee_type.decided'`,
      [ctx.workspaceId],
    );
    expect(audit).toHaveLength(1);
  });

  it('[FEE-2][FEE-3] working out again in the database gives what core gives, for every rule', async () => {
    const amounts = [1, 2, 3, 4, 5, 7, 25, 33, 99, 1_199, 1_200, 98_765];
    const vats = [null, 0, -1];
    const rows = amounts.flatMap((n) =>
      [-n, n].flatMap((amount) =>
        vats.map((vat, v) =>
          entry({
            transactionRef: `R${String(amount)}/${String(v)}`,
            line: 'fee:AD_FEE',
            code: 'AD_FEE',
            amount,
            vat: vat === null ? null : vat * Math.sign(-amount) + 0,
          }),
        ),
      ),
    );
    await store(ebay, rows);
    const id = (await finance.listFeeTypes(ctx, {})).items[0]?.id ?? '';
    const rules: FeeRule[] = [
      { treatment: 'reverse_charge', includesVat: null },
      { treatment: 'uk_vat', includesVat: true },
      { treatment: 'reverse_charge', includesVat: null },
      { treatment: 'no_vat', includesVat: null },
      { treatment: 'uk_vat', includesVat: false },
    ];
    for (const rule of rules) {
      await finance.setFeeType(ctx, by, id, rule);
      const { items } = await finance.listFees(ctx, {}, ALL);
      const got = new Map(items.map((f) => [f.transactionRef, f]));
      for (const r of rows) {
        const want = feeAmounts(
          pence(BigInt(-r.amount)),
          r.vat === null ? null : pence(BigInt(-r.vat)),
          rule,
        );
        expect(got.get(r.transactionRef), r.transactionRef).toMatchObject({
          treatment: want.treatment,
          vatSource: want.source,
          net: want.net,
          vat: want.vat,
          gross: want.gross,
          reverseChargeVat: want.reverseChargeVat,
        });
      }
    }
  });

  it('[FEE-1][FIN-2] the totals are those of every matching row, and an order is linked when it is here', async () => {
    const rows = Array.from({ length: 5 }, (_, i) =>
      entry({ transactionRef: `T-${String(i)}`, amount: -120 * (i + 1), orderRef: 'A-1' }),
    );
    await store(amazon, rows);
    const page = await finance.listFees(ctx, {}, { offset: 0, limit: 2 });
    expect([page.items.length, page.total, page.totals.gross]).toEqual([2, 5, 1_800n]);
    expect(page.items[0]?.order).toEqual({ id: null, orderRef: 'A-1' });
    expect((await finance.listFees(ctx, { from: '2026-12-11' }, ALL)).total).toBe(0);
    expect((await finance.listFees(ctx, { orderId: randomUUID() }, ALL)).total).toBe(0);
  });

  it('[FEE-4] a payout is its rows, and what they do not explain is shown', async () => {
    const inPayout = { transactionRef: 'T-9', payoutRef: 'P-1' };
    await finance.storePayouts(ctx, amazon, [payout({ opening: 500, net: 9_000 })], NOW);
    expect(await finance.payoutsToRead(ctx, amazon.channelAccountId, NOW, NOW)).toEqual(['P-1']);
    await store(amazon, [
      entry({
        ...inPayout,
        line: 'sale:Principal',
        kind: 'sale',
        code: 'Principal',
        amount: 12_000,
      }),
      entry({ ...inPayout }),
      entry({ ...inPayout, line: 'refund:x', kind: 'refund', code: 'Refund', amount: -2_000 }),
      entry({ ...inPayout, line: 'reserve:x', kind: 'reserve', code: 'Reserve', amount: -400 }),
    ]);
    await finance.payoutRead(ctx, amazon.channelAccountId, 'P-1', new Date(NOW.getTime() - 1));
    const { items, totals } = await finance.listPayouts(ctx, {}, ALL);
    const want = {
      grossSales: 12_000n,
      refunds: -2_000n,
      fees: -1_200n,
      feeVat: -200n,
      reserves: 100n,
      other: 0n,
      unexplained: 100n,
      net: 9_000n,
    };
    expect(items).toMatchObject([want]);
    expect(totals).toEqual(want);
    // It does not add up yet, so its rows are read again for two weeks.
    expect(await finance.payoutsToRead(ctx, amazon.channelAccountId, NOW, NOW)).toEqual(['P-1']);
    const later = new Date('2027-01-15T10:00:00.000Z');
    expect(await finance.payoutsToRead(ctx, amazon.channelAccountId, later, later)).toEqual([]);

    const id = items[0]?.id ?? '';
    const { rows } = await finance.getPayout(ctx, id, undefined, ALL);
    expect(rows.total).toBe(5);
    expect(rows.items.reduce((a, r) => a + r.amount, 0n)).toBe(8_900n);
    expect((await finance.getPayout(ctx, id, 'fee', ALL)).rows.items).toMatchObject([
      { kind: 'fee', label: 'Referral fee', amount: -1_200n },
    ]);
    expect(await refusal(finance.getPayout(only(second), id, undefined, ALL))).toBe('not_found');
  });

  it('[FEE-4] a row that learns its payout later joins it without a new row', async () => {
    await store(amazon, [entry()]);
    await finance.storePayouts(ctx, amazon, [payout()], NOW);
    await store(amazon, [entry({ payoutRef: 'P-1' })]);
    expect(await rowsOf(amazon)).toHaveLength(1);
    expect((await finance.listPayouts(ctx, {}, ALL)).items[0]?.fees).toBe(-1_200n);
    // Read by date again, without the payout: it stays in it.
    await store(amazon, [entry()]);
    expect((await finance.listPayouts(ctx, {}, ALL)).items[0]?.fees).toBe(-1_200n);
  });

  it('[FEE-2] the channel’s own invoice total sits next to what the fees counted', async () => {
    await store(amazon, [entry()]);
    const input = { channelAccountId: amazon.channelAccountId, month: '2026-12' };
    expect(await finance.setInvoiceVat(ctx, by, { ...input, vat: 210n })).toMatchObject({
      counted: 200n,
      invoice: 210n,
    });
    expect((await finance.listInvoiceVat(ctx, {}, ALL)).items).toHaveLength(1);
    expect(await finance.setInvoiceVat(ctx, by, { ...input, vat: null })).toMatchObject({
      invoice: null,
    });
    const other = { ...input, channelAccountId: ebay.channelAccountId, vat: 1n };
    expect(await refusal(finance.setInvoiceVat(only(second), by, other))).toBe('not_found');
  });

  it('[TEN-1][PERM-3] nothing of another company or workspace is seen', async () => {
    await store(amazon, [entry()]);
    await finance.storePayouts(ctx, amazon, [payout()], NOW);
    for (const other of [only(second), { ...ctx, workspaceId: randomUUID() }]) {
      expect((await finance.listFees(other, {}, ALL)).total).toBe(0);
      expect((await finance.listPayouts(other, {}, ALL)).total).toBe(0);
      expect((await finance.listInvoiceVat(other, {}, ALL)).total).toBe(0);
      expect(await finance.sources(other)).toEqual([]);
    }
    // A shared fee type counts only the fees the user may see.
    expect((await finance.listFeeTypes(only(second), {})).items[0]).toMatchObject({ feeCount: 0 });
  });

  const transfer = (over: Partial<TransferInput> = {}): TransferInput => ({
    clientRef: randomUUID(),
    fromCompanyId: first,
    toCompanyId: second,
    type: 'overhead_recharge',
    date: '2026-12-10',
    description: 'Warehouse, December',
    lines: [
      { description: 'Rent', net: 1_002n, vat: 'standard' },
      { description: 'Power', net: 1_001n, vat: 'standard' },
      { description: 'Loan', net: 5_000n, vat: 'internal' },
    ],
    ...over,
  });

  it('[ICT-1][ICT-2][ICT-3] a transfer is posted once, with VAT per rate, a number and a PDF', async () => {
    const input = transfer();
    const [a, b] = await Promise.all([
      transfers.create(ctx, by, input),
      transfers.create(ctx, by, input),
    ]);
    expect(b.id).toBe(a.id);
    // 20% of 2,003 is 401 once; per line it would be 200 + 200.
    expect(a).toMatchObject({ reference: 'ICT-00001', state: 'posted', net: 7_003n, vat: 401n });
    expect(a.gross).toBe(7_404n);
    expect(drawn).toHaveLength(1);
    expect(drawn[0]).toMatchObject({ from: { id: first }, to: { id: second }, version: 1 });
    expect((await transfers.pdf(ctx, a.id, 1)).pdf.toString()).toBe('%PDF v1');
    expect((await transfers.create(ctx, by, transfer())).reference).toBe('ICT-00002');
  });

  it('[ICT-4] an edit and a deletion keep every version, its reason and its PDF', async () => {
    const made = await transfers.create(ctx, by, transfer());
    const edited = await transfers.update(ctx, by, made.id, 1, 'The rent was wrong', {
      lines: [{ description: 'Rent', net: 2_000n, vat: 'standard' }],
    });
    expect(edited).toMatchObject({ version: 2, net: 2_000n, vat: 400n, reference: 'ICT-00001' });
    expect(await refusal(transfers.update(ctx, by, made.id, 1, 'Too late now', {}))).toBe(
      'version_conflict',
    );
    // Nothing changed: no new version.
    const same = await transfers.update(ctx, by, made.id, 2, 'Nothing at all', { date: made.date });
    expect(same.version).toBe(2);
    const gone = await transfers.delete(ctx, by, made.id, 2, 'Entered twice by mistake');
    expect(gone).toMatchObject({ state: 'deleted', version: 3 });
    expect(gone.history.map((h) => [h.version, h.action, h.reason, h.userName])).toEqual([
      [3, 'deleted', 'Entered twice by mistake', 'Test Admin'],
      [2, 'edited', 'The rent was wrong', 'Test Admin'],
      [1, 'created', null, 'Test Admin'],
    ]);
    expect(gone.history[1]?.changes.map((c) => c.field)).toEqual([
      'lines',
      'net_pence',
      'vat_pence',
    ]);
    expect(gone.pdfVersions.map((v) => v.version)).toEqual([2, 1]);
    expect((await transfers.pdf(ctx, made.id, 1)).pdf.toString()).toBe('%PDF v1');
    expect((await transfers.list(ctx, {}, ALL)).total).toBe(0);
    expect((await transfers.list(ctx, { state: 'deleted' }, ALL)).total).toBe(1);
    expect(await refusal(transfers.delete(ctx, by, made.id, 3, 'Once more please'))).toBe(
      'not_posted',
    );
  });

  it('[ICT-2][PERM-3] a transfer needs both of its companies, to see it and to make it', async () => {
    const made = await transfers.create(ctx, by, transfer());
    for (const one of [only(first), only(second), only()]) {
      expect((await transfers.list(one, {}, ALL)).total).toBe(0);
      expect(await refusal(transfers.get(one, made.id))).toBe('not_found');
      expect(await refusal(transfers.pdf(one, made.id, 1))).toBe('not_found');
      expect(await refusal(transfers.create(one, by, transfer()))).toBe('not_found');
      expect(await refusal(transfers.delete(one, by, made.id, 1, 'Not mine to do'))).toBe(
        'not_found',
      );
    }
    expect((await transfers.list(ctx, { companyId: second }, ALL)).total).toBe(1);
  });
});
