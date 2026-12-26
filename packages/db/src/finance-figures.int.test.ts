import { randomUUID } from 'node:crypto';
import {
  addDays,
  pence,
  type DayRange,
  type PnlRowsLine,
  type TenantContext,
} from '@omnibridge/core';
import { startRoleCluster, wholeTransactions, type RoleCluster } from '@omnibridge/testkit';
import { Kysely, PostgresDialect, sql, type RawBuilder } from 'kysely';
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { CatalogueRepository } from './catalogue.ts';
import { ChannelFinanceRepository, type ChannelEntry } from './channel-finance.ts';
import { FileRepository } from './files.ts';
import { FinanceFigureRepository, type VatSettlement } from './finance-figures.ts';
import { FinanceRefused } from './finance-shared.ts';
import { FinanceRepository, type FinanceOptions } from './finance.ts';
import { migrateMain } from './migrate.ts';
import { OrderIngest, type IncomingOrder } from './orders.ts';
import { RecurringRepository } from './recurring.ts';
import type { MainDb } from './schema.ts';
import { withTenantTransaction } from './tenant.ts';
import { TransferRepository } from './transfers.ts';

const NOW = new Date('2026-12-15T10:00:00.000Z');
const ALL = { offset: 0, limit: 500 };
/** No test here has bank details. */
const noKeys = {} as FinanceOptions['dataKeys'];
/** Stagger 1's last full quarter, and the one running on NOW. */
const Q3: DayRange = { from: '2026-07-01', to: '2026-09-30' };
const Q4: DayRange = { from: '2026-10-01', to: '2026-12-31' };

/**
 * T-1702 on real PostgreSQL (ADR-112 7 to 9): every figure is the sum of its rows, a filed period
 * never changes whoever writes and whenever, and what comes late counts in the next open one.
 */
describe('VAT periods, settlement and P&L (T-1702)', () => {
  let cluster: RoleCluster;
  let db: Kysely<MainDb>;
  let owner: pg.Pool;
  let figures: FinanceFigureRepository;
  let fees: ChannelFinanceRepository;
  let costs: FinanceRepository;
  let transfers: TransferRepository;
  let ctx: TenantContext;
  let first = '';
  let second = '';
  let amazon = '';
  let ebay = '';
  let by: { actor: { kind: 'user'; userId: string } };

  const only = (...companyIds: string[]): TenantContext => ({ ...ctx, companyIds });
  /** The refusal, or the database's own (SQLSTATE). */
  const refusal = (p: Promise<unknown>) =>
    p.then(
      () => 'saved',
      (err: unknown) =>
        err instanceof FinanceRefused ? err.code : ((err as { code?: string }).code ?? String(err)),
    );
  const raw = (statement: RawBuilder<unknown>) =>
    refusal(withTenantTransaction(db, ctx, (trx) => statement.execute(trx)));
  const line = (s: VatSettlement, name: string, rateBp: number | null = null) =>
    s.figures.find((f) => f.line === name && f.rateBp === rateBp)?.amount;

  /** A paid order of one line, with its ledger row, as ingest leaves it. */
  const sell = async (o: {
    account?: string;
    company?: string;
    on: string;
    gross: number;
    vat: number;
    /** Null: at a provisional 20%. */
    type?: 'standard' | 'reduced' | 'zero' | 'no_vat' | null;
    cogs?: number | null;
    quantity?: number;
  }) => {
    const { on, gross, vat, type = 'standard', cogs = null, quantity = 1 } = o;
    const [orderId, account, company] = [randomUUID(), o.account ?? amazon, o.company ?? first];
    const rate = { standard: 2_000, reduced: 500, zero: 0, no_vat: 0 }[type ?? 'standard'];
    await owner.query(
      `INSERT INTO app.orders (workspace_id, id, company_id, channel_account_id, provider,
         external_order_id, pii_subject, status, raw_status, placed_at, source_updated_at,
         tax_point_date, goods_pence, gross_pence, vat_pence, vat_recorded_at, stock_moves,
         origin, created_at, updated_at)
       VALUES ($1, $2, $3, $4, 'amazon', $5, $6, 'dispatched', 'Shipped', $7::date, $7::date,
         $7::date, $8, $8, $9, NULL, false, 'amazon', now(), now())`,
      [
        ctx.workspaceId,
        orderId,
        company,
        account,
        `O-${orderId.slice(0, 8)}`,
        `${account}:${orderId}`,
        on,
        gross,
        vat,
      ],
    );
    await owner.query(
      `INSERT INTO app.order_lines (workspace_id, id, company_id, order_id, line_no,
         external_line_id, title, quantity, unit_gross_pence, line_gross_pence, vat_type,
         vat_rate_bp, snapshot_at, cogs_pence, provisional_rate_bp, stored_unmapped, created_at)
       VALUES ($1, $2, $3, $4, 1, 'L1', 'Kettle', $5, $6, $6, $7, $8::bigint,
         CASE WHEN $8::bigint IS NULL THEN NULL ELSE now() END, $9, 2000, false, now())`,
      [
        ctx.workspaceId,
        randomUUID(),
        company,
        orderId,
        quantity,
        gross,
        type,
        type === null ? null : rate,
        cogs,
      ],
    );
    await owner.query(`UPDATE app.orders SET vat_recorded_at = now() WHERE id = $1`, [orderId]);
    await ledger({ orderId, company, on, gross, vat, type: type ?? 'standard', rate });
    return orderId;
  };
  const ledger = (r: {
    orderId: string;
    company?: string;
    refundId?: string;
    on: string;
    gross: number;
    vat: number;
    type?: string;
    rate?: number;
  }) =>
    owner.query(
      `INSERT INTO app.vat_ledger (workspace_id, id, company_id, order_id, refund_id, entry_key, kind,
         group_key, vat_type, rate_bp, provisional, gross_pence, vat_pence, net_pence,
         tax_point_date, period_date, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, 'g', $8, $9, false, $10, $11, $10::bigint - $11::bigint,
         $12::date, $12::date, now())`,
      [
        ctx.workspaceId,
        randomUUID(),
        r.company ?? first,
        r.orderId,
        r.refundId ?? null,
        randomUUID(),
        r.refundId === undefined ? 'sale' : 'refund',
        r.type ?? 'standard',
        r.rate ?? 2_000,
        r.gross,
        r.vat,
        r.on,
      ],
    );
  const refund = async (r: { orderId: string; on: string; gross: number; vat: number }) => {
    const id = randomUUID();
    await owner.query(
      `INSERT INTO app.refunds (workspace_id, id, company_id, order_id, external_refund_id,
         refunded_at, tax_point_date, amount_pence, vat_pence, created_at)
       VALUES ($1, $2, $3, $4, $5, $6::date, $6::date, $7, $8, now())`,
      [ctx.workspaceId, id, first, r.orderId, id, r.on, r.gross, r.vat],
    );
    await ledger({ ...r, refundId: id, gross: -r.gross, vat: -r.vat });
    return id;
  };
  /** A refund whose goods went back in stock on the day `on`, as RefundStock marks it. */
  const putBack = async (r: { orderId: string; quantity: number; on: string }) => {
    const refundId = await refund({ orderId: r.orderId, on: '2026-10-05', gross: 100, vat: 0 });
    await owner.query(
      `INSERT INTO app.refund_lines (workspace_id, id, company_id, refund_id, order_line_id,
         quantity, amount_pence)
       SELECT workspace_id, $2, company_id, $3, id, $4, 100 FROM app.order_lines
        WHERE workspace_id = $1 AND order_id = $5`,
      [ctx.workspaceId, randomUUID(), refundId, r.quantity, r.orderId],
    );
    await owner.query(
      `UPDATE app.refunds SET return_to_stock = true, returned_to_stock_on = $2 WHERE id = $1`,
      [refundId, r.on],
    );
    return refundId;
  };
  const fee = (over: Partial<ChannelEntry> & { on: string }): ChannelEntry => ({
    transactionRef: randomUUID(),
    line: 'fee:Commission',
    kind: 'fee',
    code: 'Commission',
    amount: -1_200,
    vat: null,
    orderRef: null,
    payoutRef: null,
    postedAt: new Date(`${over.on}T09:00:00.000Z`),
    ...over,
  });
  const charge = (...entries: ChannelEntry[]) =>
    fees.storeEntries(
      ctx,
      { channelAccountId: amazon, companyId: first, provider: 'amazon' },
      wholeTransactions(entries),
      NOW,
    );
  const bill = (over: {
    on: string;
    net?: number;
    company?: string;
    category?: string;
    carrier?: boolean;
  }) =>
    costs.createExpense(ctx, by, {
      companyId: over.company ?? first,
      reason: 'Booked where it belongs',
      supplier: { name: 'Paper Co' },
      supplierVatNumber: null,
      category: { name: over.category ?? 'Rent' },
      invoiceDate: over.on,
      dueDate: null,
      money: { basis: 'exclusive', amount: pence(BigInt(over.net ?? 1_000)), rateBp: 2_000 },
      invoiceNumber: null,
      status: 'unpaid',
      paidDate: null,
      notes: null,
      carrierInvoice: over.carrier ?? false,
    });
  const move = (
    on: string,
    net = 5_000,
    fromFirst = true,
    type: 'overhead_recharge' | 'stock_recharge' = 'overhead_recharge',
  ) =>
    transfers.create(ctx, by, {
      clientRef: randomUUID(),
      fromCompanyId: fromFirst ? first : second,
      toCompanyId: fromFirst ? second : first,
      type,
      date: on,
      description: 'Warehouse',
      lines: [{ description: 'Rent', net: BigInt(net), vat: 'standard' }],
    });
  const file = async (range: DayRange, company = first) => {
    const seen = await figures.settlement(ctx, company, range);
    return figures.file(ctx, by, company, range, seen.figuresKey);
  };

  beforeAll(async () => {
    cluster = await startRoleCluster('db-main', 'omnibridge', ['ob_owner', 'ob_app']);
    await migrateMain(cluster.connection('ob_owner'));
    db = new Kysely<MainDb>({
      dialect: new PostgresDialect({
        pool: new pg.Pool({ ...cluster.connection('ob_app'), max: 10 }),
      }),
    });
    owner = new pg.Pool({ connectionString: cluster.container.getConnectionUri(), max: 1 });
    figures = new FinanceFigureRepository(db, { now: () => NOW });
    fees = new ChannelFinanceRepository(db, { now: () => NOW });
    costs = new FinanceRepository(db, { dataKeys: noKeys, now: () => NOW });
    transfers = new TransferRepository(db, {
      now: () => NOW,
      render: () => Promise.resolve(new TextEncoder().encode('%PDF')),
    });
  }, 300_000);

  afterAll(async () => {
    await db.destroy();
    await owner.end();
    await cluster.container.stop();
  });

  // Each test has its own workspace: two companies, an Amazon and an eBay account in the first.
  beforeEach(async () => {
    const workspaceId = randomUUID();
    [first, second, amazon, ebay] = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
    ctx = { workspaceId, companyIds: [first, second] };
    const userId = randomUUID();
    by = { actor: { kind: 'user', userId } };
    await owner.query(`INSERT INTO app.users (id, email, name) VALUES ($1, $2, 'Test Admin')`, [
      userId,
      `${userId}@example.test`,
    ]);
    await owner.query(`INSERT INTO app.workspaces (id, name) VALUES ($1, 'Figures')`, [
      workspaceId,
    ]);
    for (const [i, id] of [first, second].entries()) {
      await owner.query(
        `INSERT INTO app.companies (id, workspace_id, legal_name, trading_name, address_line1,
           address_city, address_postcode) VALUES ($1, $2, $3, $4, '1 Road', 'Town', 'TE1 1ST')`,
        [id, workspaceId, `Company ${String(i)} Ltd`, `Company ${String(i)}`],
      );
    }
    for (const [id, provider] of [
      [amazon, 'amazon'],
      [ebay, 'ebay'],
    ]) {
      await owner.query(
        `INSERT INTO app.channel_accounts (id, workspace_id, company_id, provider, display_name)
         VALUES ($1, $2, $3, $4, $4)`,
        [id, workspaceId, first, provider],
      );
    }
    await owner.query(
      `INSERT INTO app.memberships (workspace_id, user_id, role) VALUES ($1, $2, 'admin')`,
      [workspaceId, userId],
    );
  });

  /** Something of every kind in both quarters. */
  const everything = async () => {
    for (const on of ['2026-08-10', '2026-11-10']) {
      const sale = await sell({ on, gross: 12_000, vat: 2_000, cogs: 1_500, quantity: 2 });
      await sell({ on, gross: 2_100, vat: 100, type: 'reduced', account: ebay });
      await sell({ on, gross: 700, vat: 0, type: 'zero', cogs: 100 });
      await sell({ on, gross: 300, vat: 0, type: 'no_vat', cogs: 50 });
      await refund({ orderId: sale, on: addDays(on, 3), gross: 1_200, vat: 200 });
      await charge(fee({ on }), fee({ on, line: 'fee:x', code: 'Unheard', amount: -500 }));
      await bill({ on });
      await bill({ on, net: 4_000, category: 'Stock purchases' });
      await bill({ on, net: 700, company: second });
      await move(on);
      await move(on, 800, false);
    }
    await fees.setInvoiceVat(ctx, by, { channelAccountId: amazon, month: '2026-08', vat: 260n });
  };

  it('[VQ-2][VQ-4][FIN-2] every line of a settlement is the sum of the rows behind it', async () => {
    await everything();
    const s = await figures.settlement(ctx, first, Q3);
    expect(line(s, 'sales_vat', 2_000)).toBe(2_000n);
    expect(line(s, 'sales_vat', 500)).toBe(100n);
    expect(line(s, 'refunds_vat')).toBe(-200n);
    expect([line(s, 'sales_net_zero'), line(s, 'sales_net_no_vat')]).toEqual([700n, 300n]);
    expect([line(s, 'transfers_output_vat'), line(s, 'transfers_input_vat')]).toEqual([
      1_000n,
      160n,
    ]);
    expect(line(s, 'expenses_vat')).toBe(1_000n);
    // 200 worked out from the fees, 60 more on the channel's invoice.
    expect([line(s, 'fees_vat'), line(s, 'channel_invoices_vat')]).toEqual([200n, 60n]);
    expect(s).toMatchObject({ payable: 2_900n, claimable: 1_420n, settlement: 1_480n });
    expect(s.period).toMatchObject({ state: 'open', dueOn: '2026-11-07', settlement: 1_480n });
    expect(s.checks).toEqual({ undecidedFeeTypes: 1, provisionalOrderLines: 0, lateRows: 0 });
    for (const f of s.figures) {
      const rows = await figures.vatRows(
        ctx,
        first,
        { ...Q3, line: f.line, ...(f.rateBp === null ? {} : { rateBp: f.rateBp }) },
        ALL,
      );
      expect([f.line, rows.sum]).toEqual([f.line, f.amount]);
      expect(rows.items.reduce((sum, r) => sum + r.amount, 0n)).toBe(f.amount);
      expect(rows.total).toBe(rows.items.length);
    }
    // By account: only what belongs to one.
    expect(s.accounts.map((a) => [a.channelAccountId, a.payable, a.claimable])).toEqual([
      [amazon, 1_800n, 260n],
      [ebay, 100n, 0n],
    ]);
    const onEbay = { ...Q3, line: 'sales_vat' as const, channelAccountId: ebay };
    expect((await figures.vatRows(ctx, first, onEbay, ALL)).sum).toBe(100n);
    // The rows of a page and the figure of all.
    const page = { ...Q3, line: 'expenses_vat' as const };
    expect(await figures.vatRows(ctx, first, page, { offset: 0, limit: 1 })).toMatchObject({
      total: 2,
      sum: 1_000n,
    });
  });

  it('[VQ-1][VQ-3] periods run from the first figure to the one running now', async () => {
    expect((await figures.periods(ctx, first)).items).toMatchObject([{ ...Q4, state: 'running' }]);
    await everything();
    const { cycle, confirmed, items } = await figures.periods(ctx, first);
    expect([cycle, confirmed]).toEqual(['stagger_1', false]);
    expect(items).toMatchObject([
      { ...Q4, state: 'running', settlement: 1_540n },
      { ...Q3, state: 'open', settlement: 1_480n },
    ]);
  });

  it('[VQ-3] only a period that is over is filed, once, with the figures the admin saw', async () => {
    await everything();
    const seen = await figures.settlement(ctx, first, Q3);
    const running = await figures.settlement(ctx, first, Q4);
    expect(await refusal(figures.file(ctx, by, first, Q4, running.figuresKey))).toBe(
      'period_not_over',
    );
    const part = { from: '2026-07-01', to: '2026-08-31' };
    const some = await figures.settlement(ctx, first, part);
    expect(some.period).toBeNull();
    expect(await refusal(figures.file(ctx, by, first, part, some.figuresKey))).toBe(
      'period_not_over',
    );
    await bill({ on: '2026-09-30' });
    expect(await refusal(figures.file(ctx, by, first, Q3, seen.figuresKey))).toBe(
      'figures_changed',
    );
    const filed = await file(Q3);
    expect(filed).toMatchObject({
      fromFiling: true,
      settlement: 1_280n,
      period: { state: 'filed', filedByName: 'Test Admin', settlement: 1_280n },
      history: [{ action: 'filed', settlement: 1_280n }],
    });
    expect(await refusal(figures.file(ctx, by, first, Q3, filed.figuresKey))).toBe(
      'period_already_filed',
    );
    // Read back from the filing, the same key and every figure.
    const again = await figures.settlement(ctx, first, Q3);
    expect(again).toEqual(filed);
    expect((await figures.periods(ctx, first)).items[1]).toMatchObject({ state: 'filed' });
  });

  it('[AT-17][VQ-3] nothing dated in a filed quarter is created, edited or deleted', async () => {
    await everything();
    const on = '2026-08-10';
    const { items } = await costs.listExpenses(ctx, {}, ALL);
    const old = items.find((e) => e.companyId === first && e.invoiceDate === on)?.id ?? '';
    const late =
      items.find((e) => e.companyId === first && e.invoiceDate === '2026-11-10')?.id ?? '';
    const moved = (await transfers.list(ctx, {}, ALL)).items;
    const posted = moved.find((t) => t.date === on);
    const open = moved.find((t) => t.date === '2026-11-10');
    const filed = await file(Q3);

    expect(await refusal(bill({ on }))).toBe('OBF01');
    expect(await refusal(costs.updateExpense(ctx, by, old, { invoiceNumber: 'x' }))).toBe('OBF01');
    expect(await refusal(costs.updateExpense(ctx, by, late, { invoiceDate: on }))).toBe('OBF01');
    expect(await refusal(costs.updateExpense(ctx, by, old, { invoiceDate: '2026-11-01' }))).toBe(
      'OBF01',
    );
    expect(await refusal(costs.deleteExpense(ctx, by, old))).toBe('OBF01');
    expect(await refusal(move(on))).toBe('OBF01');
    const why = 'Changed after filing';
    expect(
      await refusal(transfers.delete(ctx, by, posted?.id ?? '', posted?.version ?? 0, why)),
    ).toBe('OBF01');
    expect(
      await refusal(
        transfers.update(ctx, by, open?.id ?? '', open?.version ?? 0, why, { date: on }),
      ),
    ).toBe('OBF01');
    const august = { channelAccountId: amazon, month: '2026-08' };
    expect(await refusal(fees.setInvoiceVat(ctx, by, { ...august, vat: 1n }))).toBe('OBF01');
    expect(await refusal(fees.setInvoiceVat(ctx, by, { ...august, vat: null }))).toBe('OBF01');
    expect((await fees.listInvoiceVat(ctx, {}, ALL)).items.map((r) => [r.month, r.filed])).toEqual([
      ['2026-11', false],
      ['2026-08', true],
    ]);
    const setting = { accounting: 'marketplace_accounts_for_vat', from: '2026-09-30' } as const;
    expect(await refusal(figures.setChannelVat(ctx, by, amazon, setting))).toBe('period_filed');
    // Below the app: the database says no to any statement.
    const inQ3 = sql`WHERE company_id = ${first}::uuid AND period_date < '2026-10-01'`;
    expect(
      await raw(sql`UPDATE app.channel_entries SET net_pence = 0, gross_pence = vat_pence ${inQ3}`),
    ).toBe('OBF01');
    expect(
      await raw(sql`INSERT INTO app.channel_vat_settings
        VALUES (${ctx.workspaceId}::uuid, ${amazon}::uuid, '2026-01-01',
                'marketplace_accounts_for_vat', now())`),
    ).toBe('OBF01');
    // F-M17-T1702-01: an invoice total never moves, out of a filed month or company or anywhere.
    await fees.setInvoiceVat(ctx, by, { channelAccountId: amazon, month: '2026-11', vat: 5n });
    const total = (month: string) =>
      sql`WHERE channel_account_id = ${amazon}::uuid AND month = ${month}::date`;
    const moves = [
      sql`UPDATE app.channel_invoice_vat SET month = '2026-12-01' ${total('2026-08-01')}`,
      sql`UPDATE app.channel_invoice_vat SET company_id = ${second}::uuid ${total('2026-08-01')}`,
      sql`UPDATE app.channel_invoice_vat SET channel_account_id = ${ebay}::uuid
          ${total('2026-08-01')}`,
      sql`UPDATE app.channel_invoice_vat SET month = '2026-12-01' ${total('2026-11-01')}`,
    ];
    const answers: unknown[] = [];
    for (const statement of moves) answers.push(await raw(statement));
    expect(answers).toEqual(['23514', '23514', '23514', '23514']);
    expect(await raw(sql`UPDATE app.vat_filings SET settlement_pence = 0`)).toBe('23514');
    expect(await raw(sql`DELETE FROM app.vat_filings`)).toBe('42501');
    // The other company has not filed, and the quarter after is open.
    await bill({ on, company: second });
    await bill({ on: '2026-10-01' });
    expect(await figures.settlement(ctx, first, Q3)).toEqual(filed);
    // The rows still add up to what was filed.
    for (const f of filed.figures) {
      const rate = f.rateBp === null ? {} : { rateBp: f.rateBp };
      const rows = await figures.vatRows(ctx, first, { ...Q3, line: f.line, ...rate }, ALL);
      expect([f.line, rows.sum]).toEqual([f.line, f.amount]);
    }
  });

  it('[AT-17][FEE-2] a late fee counts in the next open quarter, labelled with its own day', async () => {
    await everything();
    const filed = await file(Q3);
    const before = await figures.settlement(ctx, first, Q4);
    await charge(fee({ on: '2026-09-28', amount: -2_400 }));
    expect(await figures.settlement(ctx, first, Q3)).toEqual(filed);
    const after = await figures.settlement(ctx, first, Q4);
    expect(after.claimable - before.claimable).toBe(400n);
    expect(after.checks.lateRows).toBe(1);
    const { items } = await figures.vatRows(ctx, first, { ...Q4, line: 'fees_vat' }, ALL);
    expect(items.find((r) => r.countedOn !== null)).toMatchObject({
      datedOn: '2026-09-28',
      countedOn: '2026-10-01',
      label: 'Referral fee',
      derived: true,
    });
    // The P&L has it on its own day.
    const september = { from: '2026-09-01', to: '2026-09-30', companyId: first };
    const pnl = await figures.pnlRows(ctx, { ...september, line: 'channel_fees' }, ALL);
    expect(pnl.sum).toBe(2_000n);
    // Filing the next one too: the fee goes past both.
    const later = new FinanceFigureRepository(db, { now: () => new Date('2027-01-05T10:00:00Z') });
    const q4 = await later.settlement(ctx, first, Q4);
    await later.file(ctx, by, first, Q4, q4.figuresKey);
    await charge(fee({ on: '2026-09-29' }));
    const { rows } = await owner.query<{ period_date: string }>(
      `SELECT period_date::text FROM app.channel_entries
        WHERE workspace_id = $1 AND posted_on = '2026-09-29'`,
      [ctx.workspaceId],
    );
    expect(rows).toEqual([{ period_date: '2027-01-01' }]);
  });

  it('[VQ-3][FEE-2] a fee type decided after filing changes open periods only, also what undoes a filed fee', async () => {
    const old = fee({ on: '2026-08-10', code: 'Unheard', amount: -1_200 });
    await charge(old, fee({ on: '2026-11-10', code: 'Unheard', amount: -2_400 }));
    const filed = await file(Q3);
    const type = (await fees.listFeeTypes(ctx, { undecided: true })).items[0]?.id ?? '';
    // The channel corrects the filed fee: what it said is taken back as it was filed.
    await charge({ ...old, amount: -600 });
    await fees.setFeeType(ctx, by, type, { treatment: 'uk_vat', includesVat: true });
    expect(await figures.settlement(ctx, first, Q3)).toEqual(filed);
    // 400 for November's, 100 for the corrected one, nothing given back that was never claimed.
    expect(line(await figures.settlement(ctx, first, Q4), 'fees_vat')).toBe(500n);
  });

  it('[VQ-3][FEE-2] after an unlock, the same decision again works out the fees that were filed', async () => {
    const old = fee({ on: '2026-08-10', code: 'Unheard', amount: -1_200 });
    await charge(old, fee({ on: '2026-08-11', code: 'Unheard', amount: -2_400 }));
    await file(Q3);
    const type = (await fees.listFeeTypes(ctx, { undecided: true })).items[0]?.id ?? '';
    const decide = () => fees.setFeeType(ctx, by, type, { treatment: 'uk_vat', includesVat: true });
    // Corrected and decided after filing, and the next quarter is filed too.
    await charge({ ...old, amount: -600 });
    await decide();
    const later = new FinanceFigureRepository(db, { now: () => new Date('2027-01-05T10:00:00Z') });
    const q4 = await later.settlement(ctx, first, Q4);
    await later.file(ctx, by, first, Q4, q4.figuresKey);
    const claimed = async (range: DayRange) =>
      line(await figures.settlement(ctx, first, range), 'fees_vat');
    await figures.unlock(ctx, by, first, Q3, 'Those fees have VAT after all');
    await decide();
    // The corrected fee is taken back in a filed quarter without VAT, so it gets none here either.
    expect([await claimed(Q3), await claimed(Q4)]).toEqual([400n, 100n]);
    // With both open, the fee and what takes it back get theirs: what is left is the right total.
    await figures.unlock(ctx, by, first, Q4, 'Those fees have VAT after all');
    await decide();
    expect([await claimed(Q3), await claimed(Q4)]).toEqual([600n, -100n]);
  });

  it('[VQ-3][AT-17] a filed bill can still be paid, noted and get another file, and nothing else', async () => {
    await everything();
    const files = new FileRepository(db);
    const { id } = await bill({ on: '2026-08-20' });
    const attach = async () => {
      const fileId = randomUUID();
      const meta = { contentType: 'application/pdf', sizeBytes: 4, keyVersion: 1 } as const;
      await files.insert(ctx, { id: fileId, ...meta, deleteAfter: null });
      return costs.addAttachment(ctx, by, id, { fileId, filename: 'proof.pdf' });
    };
    const kept = await attach();
    const filed = await file(Q3);
    const { figuresKey: key } = filed;

    const paid = { status: 'paid', paidDate: '2026-11-12', notes: 'Paid late' } as const;
    expect(await costs.updateExpense(ctx, by, id, paid)).toMatchObject(paid);
    expect(await costs.updateExpense(ctx, by, id, { status: 'unpaid' })).toMatchObject({
      status: 'unpaid',
      paidDate: null,
    });
    // Its own values sent again are no change.
    const same = { invoiceDate: '2026-08-20', supplier: { name: 'Paper Co' }, notes: null };
    expect(await costs.updateExpense(ctx, by, id, { ...same, ...paid })).toMatchObject(paid);
    await attach();

    const money = { basis: 'exclusive', amount: pence(1_000n), rateBp: 500 } as const;
    for (const patch of [
      { money },
      { supplier: { name: 'Somebody Else' } },
      { category: { name: 'Utilities' } },
      { dueDate: '2026-12-31' },
      { invoiceNumber: 'N-1' },
      { supplierVatNumber: 'GB1' },
      { carrierInvoice: true },
      { ...paid, paidDate: '2026-11-13', money },
    ])
      expect([patch, await refusal(costs.updateExpense(ctx, by, id, patch))]).toEqual([
        patch,
        'OBF01',
      ]);
    const moved = costs.moveExpense(ctx, by, id, second, 'To the other company');
    expect(await refusal(moved)).toBe('OBF01');
    expect(await refusal(costs.deleteExpense(ctx, by, id))).toBe('OBF01');
    expect(await refusal(costs.deleteAttachment(ctx, by, id, kept.id))).toBe('OBF01');
    // Below the app: neither with a paid date beside it, nor by giving the file to another bill.
    const one = sql`WHERE id = ${id}::uuid`;
    expect(
      await raw(
        sql`UPDATE app.expenses SET notes = 'x', vat_pence = 0, net_pence = gross_pence ${one}`,
      ),
    ).toBe('OBF01');
    const open = await bill({ on: '2026-11-20' });
    expect(
      await raw(sql`UPDATE app.expense_attachments SET expense_id = ${open.id}::uuid
                     WHERE id = ${kept.id}::uuid`),
    ).toBe('OBF01');
    const seen = await costs.getExpense(ctx, id);
    expect([seen.status, seen.notes, seen.attachments.length]).toEqual(['paid', 'Paid late', 2]);

    // The filing holds, and an unlock shows the same figures under the same key.
    expect(await figures.settlement(ctx, first, Q3)).toEqual(filed);
    const again = await figures.unlock(ctx, by, first, Q3, 'To compare the figures');
    expect([again.fromFiling, again.figuresKey]).toEqual([false, key]);
  });

  it('[VQ-3][AT-17] a bill is paid while its period is being filed: neither waits, the figures hold', async () => {
    const { id } = await bill({ on: '2026-08-20' });
    const seen = await figures.settlement(ctx, first, Q3);
    // As a filing does: the company's finance lock, held alone until the figures are in.
    let done: () => void = () => undefined;
    const gate = new Promise<void>((r) => (done = r));
    let held: () => void = () => undefined;
    const reached = new Promise<void>((r) => (held = r));
    const filing = withTenantTransaction(db, ctx, async (trx) => {
      await sql`SELECT app.finance_lock(${first}::uuid)`.execute(trx);
      held();
      await gate;
    });
    await reached;
    const paid = await Promise.race([
      refusal(costs.updateExpense(ctx, by, id, { status: 'paid', paidDate: '2026-12-01' })),
      new Promise((r) => setTimeout(r, 5_000, 'waited')),
    ]);
    done();
    await filing;
    expect(paid).toBe('saved');
    expect((await figures.file(ctx, by, first, Q3, seen.figuresKey)).fromFiling).toBe(true);
  });

  it('[VQ-3][EXP-6] a file of a filed quarter stays, but an infected one is still deleted', async () => {
    const files = new FileRepository(db);
    const { id } = await bill({ on: '2026-08-10' });
    const upload = async () => {
      const fileId = randomUUID();
      const meta = { contentType: 'application/pdf', sizeBytes: 4, keyVersion: 1 } as const;
      await files.insert(ctx, { id: fileId, ...meta, deleteAfter: null });
      return costs.addAttachment(ctx, by, id, { fileId, filename: 'bill.pdf' });
    };
    const [good, bad] = [await upload(), await upload()];
    await file(Q3);
    await files.setState(ctx, good.fileId, 'clean');
    await files.setState(ctx, bad.fileId, 'infected');
    expect(await refusal(costs.deleteAttachment(ctx, by, id, good.id))).toBe('OBF01');
    expect(await files.listExpired(ctx, new Date(Date.now() + 1_000))).toEqual([bad.fileId]);
    await files.delete(ctx, bad.fileId);
    expect((await costs.getExpense(ctx, id)).attachments.map((a) => a.id)).toEqual([good.id]);
  });

  it('[FIN-5] an account’s VAT setting and the channel sync never wait for each other', async () => {
    let written: () => void = () => undefined;
    const reached = new Promise<void>((r) => (written = r));
    // What the sync does: it has the finance lock, then its row's foreign key looks at the account.
    const syncing = refusal(
      withTenantTransaction(db, ctx, async (trx) => {
        await sql`SELECT app.vat_open_day(${first}::uuid, '2026-11-01'::date)`.execute(trx);
        written();
        await new Promise((r) => setTimeout(r, 400));
        await sql`SELECT 1 FROM app.channel_accounts WHERE id = ${amazon}::uuid
                     FOR KEY SHARE`.execute(trx);
      }),
    );
    await reached;
    const setting = { accounting: 'marketplace_accounts_for_vat', from: '2026-11-01' } as const;
    const saving = refusal(figures.setChannelVat(ctx, by, amazon, setting));
    expect(await Promise.all([syncing, saving])).toEqual(['saved', 'saved']);
  });

  it('[AT-17][VQ-3] unlocking needs a filing, is logged with its reason, and late rows stay', async () => {
    await everything();
    await file(Q3);
    await charge(fee({ on: '2026-09-28' }));
    const reason = 'The accountant found a missing bill';
    const unlocked = await figures.unlock(ctx, by, first, Q3, reason);
    expect(unlocked).toMatchObject({ fromFiling: false, period: { state: 'open' } });
    expect(unlocked.history.map((h) => [h.action, h.reason, h.userName])).toEqual([
      ['unlocked', reason, 'Test Admin'],
      ['filed', null, 'Test Admin'],
    ]);
    expect(await refusal(figures.unlock(ctx, by, first, Q3, reason))).toBe('period_not_filed');
    const { rows } = await owner.query<{ action: string; reason: string | null }>(
      `SELECT action, reason FROM app.audit_events
        WHERE workspace_id = $1 AND action LIKE 'vat_quarter.%' ORDER BY occurred_at, action`,
      [ctx.workspaceId],
    );
    expect(rows).toEqual([
      { action: 'vat_quarter.locked', reason: null },
      { action: 'vat_quarter.unlocked', reason },
    ]);
    // Open again, and filed a second time with the bill in it. The late fee stays in the next one.
    await bill({ on: '2026-08-20' });
    expect((await file(Q3)).settlement).toBe(1_280n);
    expect((await figures.settlement(ctx, first, Q4)).checks.lateRows).toBe(1);
  });

  it('[VQ-3] whatever is written while a period is being filed, no row is left out of it', async () => {
    for (let round = 0; round < 12; round += 1) {
      const range = Q3;
      const seen = await figures.settlement(ctx, first, range);
      const results = await Promise.all([
        refusal(figures.file(ctx, by, first, range, seen.figuresKey)),
        ...Array.from({ length: 3 }, () => refusal(bill({ on: '2026-08-15' }))),
        refusal(charge(fee({ on: '2026-08-16' }), fee({ on: '2026-08-17' }))),
        refusal(move('2026-08-18')),
      ]);
      expect(results.filter((r) => !['saved', 'OBF01', 'figures_changed'].includes(r))).toEqual([]);
      const held = await figures.settlement(ctx, first, range);
      if (!held.fromFiling) {
        expect(results[0]).toBe('figures_changed');
        await file(range);
      }
      const filed = await figures.settlement(ctx, first, range);
      expect(filed.fromFiling).toBe(true);
      for (const f of filed.figures) {
        const rate = f.rateBp === null ? {} : { rateBp: f.rateBp };
        const rows = await figures.vatRows(ctx, first, { ...range, line: f.line, ...rate }, ALL);
        expect([round, f.line, rows.sum]).toEqual([round, f.line, f.amount]);
      }
      await figures.unlock(ctx, by, first, range, 'The next round of the test');
    }
  });

  it('[VQ-3] a write that is under way when filing starts is in the figures or stops the filing', async () => {
    const seen = await figures.settlement(ctx, first, Q3);
    let done: () => void = () => undefined;
    const gate = new Promise<void>((r) => (done = r));
    let written: () => void = () => undefined;
    const reached = new Promise<void>((r) => (written = r));
    const supplier = (await bill({ on: '2026-11-01' })).supplier.id;
    const category = (await costs.listCategories(ctx))[0]?.id ?? '';
    const writing = withTenantTransaction(db, ctx, async (trx) => {
      await sql`
        INSERT INTO app.expenses (workspace_id, id, company_id, supplier_id, category_id,
          invoice_date, basis, net_pence, vat_pence, gross_pence, vat_rate_bp, vat_edited, status,
          created_at, updated_at)
        VALUES (${ctx.workspaceId}::uuid, ${randomUUID()}::uuid, ${first}::uuid, ${supplier}::uuid,
          ${category}::uuid, '2026-08-01', 'exclusive', 100, 20, 120, 2000, false, 'unpaid', now(), now())`.execute(
        trx,
      );
      written();
      await gate;
    });
    await reached;
    const filing = refusal(figures.file(ctx, by, first, Q3, seen.figuresKey));
    await new Promise((r) => setTimeout(r, 300));
    done();
    await writing;
    expect(await filing).toBe('figures_changed');
  });

  it('[VQ-3][FEE-1] a fee moved out of a filed quarter, or taken away, is put right in the open one', async () => {
    const moved = fee({
      on: '2026-09-30',
      transactionRef: 'T-moved',
      postedAt: new Date('2026-09-30T22:59:00.000Z'),
    });
    const { transactionRef, orderRef, payoutRef, postedAt } = fee({
      on: '2026-09-10',
      transactionRef: 'T-gone',
    });
    await charge(moved, fee({ on: '2026-09-10', transactionRef: 'T-gone' }));
    const claimed = (await file(Q3)).figures.find((f) => f.line === 'fees_vat')?.amount;
    expect(claimed).toBe(400n);
    await charge({ ...moved, postedAt: new Date('2026-09-30T23:00:00.000Z') });
    await fees.storeEntries(
      ctx,
      { channelAccountId: amazon, companyId: first, provider: 'amazon' },
      [{ transactionRef, orderRef, payoutRef, postedAt, parts: [] }],
      NOW,
    );
    // Moved: 200 back and 200 again, now in the quarter it belongs to. Taken away: 200 back.
    const q4 = await figures.settlement(ctx, first, Q4);
    expect([line(q4, 'fees_vat'), q4.checks.lateRows]).toEqual([-200n, 2]);
    expect((await figures.settlement(ctx, first, Q3)).figures).toEqual(
      expect.arrayContaining([expect.objectContaining({ line: 'fees_vat', amount: 400n })]),
    );
    // The P&L counts each on its own day.
    const costOf = async (range: DayRange) =>
      (await figures.pnlRows(ctx, { ...range, companyId: first, line: 'channel_fees' }, ALL)).sum;
    expect([await costOf(Q3), await costOf(Q4)]).toEqual([0n, 1_000n]);
  });

  it('[VQ-3][FEE-2] an old yes files nothing once there is something new to look at, also with the same amounts', async () => {
    const unheard = (code: string) => fee({ on: '2026-08-12', line: `fee:${code}`, code });
    const amounts = (s: VatSettlement) => s.figures.map((f) => [f.line, f.rateBp, f.amount]);
    /** What changes only a check changes the key, and the filing with the old one is refused. */
    const stopped = async (seen: VatSettlement) => {
      const now = await figures.settlement(ctx, first, Q3);
      expect(amounts(now)).toEqual(amounts(seen));
      expect(await refusal(figures.file(ctx, by, first, Q3, seen.figuresKey))).toBe(
        'figures_changed',
      );
      expect((await figures.settlement(ctx, first, Q3)).figuresKey).toBe(now.figuresKey);
      return now;
    };
    const orderId = await sell({ on: '2026-08-01', gross: 1_200, vat: 200, type: null });
    let seen = await figures.settlement(ctx, first, Q3);
    expect(seen.checks).toEqual({ undecidedFeeTypes: 0, provisionalOrderLines: 1, lateRows: 0 });

    await charge(unheard('NewThing'));
    seen = await stopped(seen);
    expect(seen.checks.undecidedFeeTypes).toBe(1);
    // One is decided and another one is new: as many as before, and still another question.
    const id = (await fees.listFeeTypes(ctx, { undecided: true })).items[0]?.id ?? '';
    await fees.setFeeType(ctx, by, id, { treatment: 'no_vat', includesVat: null });
    await charge(unheard('OtherThing'));
    seen = await stopped(seen);
    expect(seen.checks.undecidedFeeTypes).toBe(1);

    await owner.query(
      `UPDATE app.order_lines SET vat_type = 'standard', vat_rate_bp = 2000, snapshot_at = now()
        WHERE order_id = $1`,
      [orderId],
    );
    seen = await stopped(seen);
    expect(seen.checks.provisionalOrderLines).toBe(0);

    // Two late rows that cancel out.
    const Q2 = { from: '2026-04-01', to: '2026-06-30' };
    await file(Q2);
    await charge(fee({ on: '2026-06-10' }), fee({ on: '2026-06-10', amount: 1_200 }));
    seen = await stopped(seen);
    expect(seen.checks.lateRows).toBe(2);
    expect((await file(Q3)).fromFiling).toBe(true);
  });

  it('[VQ-1] a new cycle leaves filed periods as they are and starts after them', async () => {
    await everything();
    expect(await figures.confirmCycle(ctx, by, first, 'stagger_1')).toEqual({
      appliesFrom: '2026-07-01',
    });
    expect((await figures.periods(ctx, first)).confirmed).toBe(true);
    const filed = await file(Q3);
    expect(await figures.confirmCycle(ctx, by, first, 'stagger_2')).toEqual({
      appliesFrom: '2026-10-01',
    });
    const { cycle, items } = await figures.periods(ctx, first);
    expect(cycle).toBe('stagger_2');
    expect(items.map((p) => [p.from, p.to, p.state])).toEqual([
      ['2026-11-01', '2027-01-31', 'running'],
      ['2026-10-01', '2026-10-31', 'open'],
      ['2026-07-01', '2026-09-30', 'filed'],
    ]);
    expect(await figures.settlement(ctx, first, Q3)).toEqual(filed);
    // Changed again before anything else is filed: the same start.
    expect(await figures.confirmCycle(ctx, by, first, 'monthly')).toEqual({
      appliesFrom: '2026-10-01',
    });
    expect((await figures.periods(ctx, first)).items).toHaveLength(4);
    // Nothing filed any more: the new cycle holds for all of it.
    await figures.unlock(ctx, by, first, Q3, 'Filed with the wrong cycle');
    expect(await figures.confirmCycle(ctx, by, first, 'stagger_3')).toEqual({
      appliesFrom: '2026-06-01',
    });
    expect((await figures.periods(ctx, first)).items.map((p) => p.from)).toEqual([
      '2026-12-01',
      '2026-09-01',
      '2026-06-01',
    ]);
  });

  it('[FEE-2] with an invoice total, what is claimed for a month is the invoice, late fees or not', async () => {
    const months = ['2026-07', '2026-08', '2026-09'];
    const invoice = { '2026-07': 900n, '2026-08': 0n, '2026-09': 1_234n } as Record<string, bigint>;
    for (const m of months)
      await charge(fee({ on: `${m}-10` }), fee({ on: `${m}-20`, amount: -90 }));
    for (const m of months)
      await fees.setInvoiceVat(ctx, by, {
        channelAccountId: amazon,
        month: m,
        vat: invoice[m] ?? null,
      });
    await file(Q3);
    for (const m of months) await charge(fee({ on: `${m}-25`, amount: -777 }));
    const claimed = async (range: DayRange) =>
      (await figures.settlement(ctx, first, range)).claimable;
    expect(await claimed(Q3)).toBe(2_134n);
    // The late fees and what the invoice held of them already: nothing twice.
    expect(await claimed(Q4)).toBe(0n);
    expect(
      (await figures.vatRows(ctx, first, { ...Q4, line: 'channel_invoices_vat' }, ALL)).items,
    ).toHaveLength(3);
    // In the P&L every fee is on its own day, and costs what it cost without the VAT claimed.
    const paid = BigInt(3 * (1_200 + 90 + 777));
    const pnl = { ...Q3, companyId: first, line: 'channel_fees' as const };
    expect((await figures.pnlRows(ctx, pnl, ALL)).sum).toBe(paid - 2_134n);
  });

  it('[FIN-5] from its day on, the marketplace accounts for the VAT of an account’s sales', async () => {
    const before = await sell({ on: '2026-10-31', gross: 1_200, vat: 200 });
    const after = await sell({ on: '2026-11-01', gross: 2_400, vat: 400 });
    await sell({ on: '2026-11-01', gross: 600, vat: 100, account: ebay });
    const setting = { accounting: 'marketplace_accounts_for_vat', from: '2026-11-01' } as const;
    expect(await figures.setChannelVat(ctx, by, amazon, setting)).toMatchObject({
      accounting: 'marketplace_accounts_for_vat',
      since: '2026-11-01',
    });
    // A refund goes with its sale, whenever it is.
    await refund({ orderId: before, on: '2026-11-20', gross: 120, vat: 20 });
    await refund({ orderId: after, on: '2026-11-20', gross: 240, vat: 40 });
    const s = await figures.settlement(ctx, first, Q4);
    expect([line(s, 'sales_vat', 2_000), line(s, 'refunds_vat')]).toEqual([300n, -20n]);
    expect(line(s, 'sales_net_marketplace')).toBe(1_800n);
    // They count in profit all the same.
    const pnl = await figures.profitAndLoss(ctx, { ...Q4, companyId: first });
    expect(pnl.totals.income).toBe(1_000n + 2_000n + 500n - 100n - 200n);
    // Back to the seller from a later day.
    const next = { accounting: 'seller_accounts_for_vat', from: '2027-01-01' } as const;
    expect(await figures.setChannelVat(ctx, by, amazon, next)).toMatchObject({
      since: '2026-11-01',
      next: { accounting: 'seller_accounts_for_vat', from: '2027-01-01' },
    });
    const back = { accounting: 'seller_accounts_for_vat', from: '2026-10-01' } as const;
    expect(await figures.setChannelVat(ctx, by, amazon, back)).toEqual({
      channelAccountId: amazon,
      companyId: first,
      accounting: 'seller_accounts_for_vat',
      since: null,
      next: null,
    });
  });

  it('[PL-1][PL-2][FIN-2] a P&L is the sum of its rows, on either cost basis', async () => {
    await everything();
    await owner.query(
      `INSERT INTO app.employees (workspace_id, id, company_id, name, reference, role, work_mode,
         start_date, active, created_at, updated_at)
       VALUES ($1, $2, $3, 'Test Person', 'E1', 'Packer', 'onsite', '2026-01-01', true, now(), now())`,
      [ctx.workspaceId, ctx.workspaceId, first],
    );
    await owner.query(
      `INSERT INTO app.payroll_records (workspace_id, id, company_id, employee_id, month,
         payment_date, total_cost_pence, net_paid_pence, created_at, updated_at)
       VALUES ($1, $2, $3, $1, '2026-11-01', '2026-11-28', 9000, 7000, now(), now())`,
      [ctx.workspaceId, randomUUID(), first],
    );
    const range = { from: '2026-11-01', to: '2026-11-30', companyId: first };
    const cogs = await figures.profitAndLoss(ctx, { ...range, compare: true });
    expect(cogs).toMatchObject({
      basis: 'cogs',
      companyIds: [first],
      before: { from: '2026-10-01', to: '2026-10-31' },
      stockPurchasesLeftOut: 4_000n,
      linesWithoutCogs: 1,
      transfersRemoved: 0n,
    });
    expect(cogs.totals).toEqual({
      income: 10_000n + 2_000n + 700n + 300n - 1_000n + 5_000n,
      costOfSales: 3_150n + 1_500n,
      grossProfit: 12_350n,
      overheads: 1_000n + 9_000n + 800n,
      netProfit: 1_550n,
    });
    expect(cogs.totalsBefore?.netProfit).toBe(0n);
    expect(cogs.figures.find((f) => f.line === 'ad_spend')).toMatchObject({
      amount: null,
      before: null,
    });
    const check = async (pnl: typeof cogs) => {
      for (const f of pnl.figures) {
        const rows = await figures.pnlRows(
          ctx,
          {
            ...range,
            line: f.line,
            ...(f.channelAccountId === null ? {} : { channelAccountId: f.channelAccountId }),
            ...(f.category === null ? {} : { categoryId: f.category.id }),
          },
          ALL,
        );
        expect([f.line, rows.sum]).toEqual([f.line, f.amount ?? 0n]);
      }
    };
    await check(cogs);
    await figures.updateSettings(ctx, by, { costBasis: 'purchases' });
    const purchases = await figures.profitAndLoss(ctx, range);
    expect(purchases.totals.costOfSales).toBe(4_000n + 1_500n);
    expect(purchases).toMatchObject({ stockPurchasesLeftOut: 0n, linesWithoutCogs: 0 });
    expect(purchases.figures.some((f) => f.line === 'cogs')).toBe(false);
    await check(purchases);
  });

  it('[PL-1][PRF-5] the P&L says how many order lines stand at a provisional VAT rate', async () => {
    await sell({ on: '2026-11-10', gross: 1_200, vat: 200, type: null });
    await sell({ on: '2026-11-11', gross: 1_200, vat: 200, type: null, company: second });
    await sell({ on: '2026-11-12', gross: 1_200, vat: 200 });
    await sell({ on: '2026-10-31', gross: 1_200, vat: 200, type: null });
    const november = { from: '2026-11-01', to: '2026-11-30' };
    const count = async (filter: object, c = ctx) =>
      (await figures.profitAndLoss(c, { ...november, ...filter })).linesWithProvisionalVat;
    expect(await count({})).toBe(2);
    expect(await count({ companyId: first })).toBe(1);
    expect(await count({}, only(second))).toBe(1);
    await figures.updateSettings(ctx, by, { costBasis: 'purchases' });
    expect(await count({})).toBe(2);
  });

  it('[PL-1][XP-2] a refund of the last penny of VAT is in the P&L’s rows and in the journals', async () => {
    const orderId = await sell({ on: '2026-11-10', gross: 1_200, vat: 200 });
    await refund({ orderId, on: '2026-11-12', gross: 1, vat: 1 });
    const november = { from: '2026-11-01', to: '2026-11-30' };
    const rows = await figures.pnlRows(ctx, { ...november, line: 'refunds' }, ALL);
    expect([rows.items.map((r) => [r.amount, r.vat]), rows.sum]).toEqual([[[0n, -1n]], 0n]);
    await figures.updateSettings(ctx, by, { xeroJournals: true });
    const { journals } = await figures.journals(ctx, first, november);
    const owed = journals
      .flatMap((j) => j.lines)
      .filter((l) => l.account.kind === 'line' && l.account.line === 'vat_output')
      .reduce((sum, l) => sum - l.amount, 0n);
    expect(owed).toBe(199n);
    for (const j of journals) expect(j.lines.reduce((sum, l) => sum + l.amount, 0n)).toBe(0n);
    expect(line(await figures.settlement(ctx, first, Q4), 'refunds_vat')).toBe(-1n);
  });

  it('[PL-2][SHP-7] a carrier’s invoice for labels is no second cost, and its VAT is claimed', async () => {
    await bill({ on: '2026-11-05' });
    const marked = await bill({
      on: '2026-11-30',
      net: 3_000,
      category: 'Postage & carriage',
      carrier: true,
    });
    expect(marked.carrierInvoice).toBe(true);
    const range = { from: '2026-11-01', to: '2026-11-30' };
    for (const costBasis of ['cogs', 'purchases'] as const) {
      await figures.updateSettings(ctx, by, { costBasis });
      for (const scope of [{ companyId: first }, {}]) {
        const pnl = await figures.profitAndLoss(ctx, { ...range, ...scope });
        expect(pnl.carrierInvoicesLeftOut).toBe(3_000n);
        expect(pnl.totals.overheads).toBe(1_000n);
        expect(pnl.figures.some((f) => f.category?.name === 'Postage & carriage')).toBe(false);
        const rows = await figures.pnlRows(
          ctx,
          { ...range, ...scope, line: 'carrier_invoices' },
          ALL,
        );
        expect([rows.sum, rows.items.map((r) => r.source.id)]).toEqual([3_000n, [marked.id]]);
      }
    }
    expect(line(await figures.settlement(ctx, first, Q4), 'expenses_vat')).toBe(800n);
    // Taken off again, it is a cost.
    await costs.updateExpense(ctx, by, marked.id, { carrierInvoice: false });
    const pnl = await figures.profitAndLoss(ctx, { ...range, companyId: first });
    expect([pnl.carrierInvoicesLeftOut, pnl.totals.overheads]).toEqual([0n, 4_000n]);
  });

  it('[PL-2][PL-3][ICT-5] on the COGS basis a stock recharge is in no P&L; on purchases it counts', async () => {
    await move('2026-11-10', 5_000, true, 'stock_recharge');
    await move('2026-11-12', 700);
    const range = { from: '2026-11-01', to: '2026-11-30' };
    const read = async () => {
      const [a, b, all] = await Promise.all([
        figures.profitAndLoss(ctx, { ...range, companyId: first }),
        figures.profitAndLoss(ctx, { ...range, companyId: second }),
        figures.profitAndLoss(ctx, range),
      ]);
      // Whatever the basis, combined is the sum without what was removed on both sides.
      expect(all.totals.income).toBe(a.totals.income + b.totals.income - all.transfersRemoved);
      expect(all.totals.netProfit).toBe(a.totals.netProfit + b.totals.netProfit);
      return [a, b, all] as const;
    };
    const [a, b, all] = await read();
    expect([a.totals.netProfit, b.totals.netProfit]).toEqual([700n, -700n]);
    expect(a.stockRechargesLeftOut).toEqual({ income: 5_000n, expense: 0n });
    expect(b.stockRechargesLeftOut).toEqual({ income: 0n, expense: 5_000n });
    expect(all.stockRechargesLeftOut).toEqual({ income: 5_000n, expense: 5_000n });
    expect(all.transfersRemoved).toBe(700n);
    const sum = async (l: PnlRowsLine, companyId?: string) =>
      (await figures.pnlRows(ctx, { ...range, line: l, ...(companyId ? { companyId } : {}) }, ALL))
        .sum;
    expect([
      await sum('stock_recharge_income', first),
      await sum('stock_recharge_expense', second),
      await sum('transfer_income', first),
      await sum('stock_recharge_income'),
      await sum('stock_recharge_expense'),
      await sum('transfer_income'),
    ]).toEqual([5_000n, 5_000n, 700n, 5_000n, 5_000n, 0n]);

    await figures.updateSettings(ctx, by, { costBasis: 'purchases' });
    const [pa, pb, pall] = await read();
    expect([pa.totals.netProfit, pb.totals.netProfit]).toEqual([5_700n, -5_700n]);
    expect(pall.transfersRemoved).toBe(5_700n);
    for (const p of [pa, pb, pall])
      expect(p.stockRechargesLeftOut).toEqual({ income: 0n, expense: 0n });
    expect([
      await sum('transfer_income', first),
      await sum('stock_recharge_income', first),
    ]).toEqual([5_700n, 0n]);
    // Its VAT is the same on both.
    expect(line(await figures.settlement(ctx, first, Q4), 'transfers_output_vat')).toBe(1_140n);
  });

  it('[PL-2][INV-3] goods put back in stock leave COGS on that day, at the order line’s cost', async () => {
    const orderId = await sell({
      on: '2026-07-01',
      gross: 12_000,
      vat: 2_000,
      cogs: 1_500,
      quantity: 3,
    });
    await putBack({ orderId, quantity: 1, on: '2026-08-31' });
    await putBack({ orderId, quantity: 1, on: '2026-09-01' });
    const cost = async (from: string, to: string, scope = {}) => {
      const pnl = await figures.profitAndLoss(ctx, { from, to, ...scope });
      const rows = await figures.pnlRows(ctx, { from, to, ...scope, line: 'cogs' }, ALL);
      const amount = pnl.figures.find((f) => f.line === 'cogs')?.amount;
      expect(rows.sum).toBe(amount ?? 0n);
      return amount;
    };
    expect(await cost('2026-07-01', '2026-07-31')).toBe(4_500n);
    expect(await cost('2026-08-01', '2026-08-31', { companyId: first })).toBe(-1_500n);
    expect(await cost('2026-09-01', '2026-09-30')).toBe(-1_500n);
    expect(await cost('2026-07-01', '2026-09-30', { companyId: second })).toBe(0n);
    const back = await figures.pnlRows(
      ctx,
      { from: '2026-08-01', to: '2026-08-31', line: 'cogs' },
      ALL,
    );
    expect(back.items).toMatchObject([
      { source: { kind: 'refund' }, label: 'Back in stock: Kettle', datedOn: '2026-08-31' },
    ]);
    // The recharge draft asks for the net cost.
    expect(await figures.stockSold(ctx, Q3)).toEqual([{ companyId: first, cogs: 1_500n }]);
    await figures.updateSettings(ctx, by, { costBasis: 'purchases' });
    expect(await cost('2026-07-01', '2026-09-30')).toBeUndefined();
    // A cancelled order sold nothing, so nothing of it comes back either.
    await figures.updateSettings(ctx, by, { costBasis: 'cogs' });
    await owner.query(`UPDATE app.orders SET status = 'cancelled' WHERE id = $1`, [orderId]);
    expect(await cost('2026-07-01', '2026-09-30')).toBe(0n);
  });

  it('[AT-18][PL-3] combined is the companies’ P&Ls without what they charged each other', async () => {
    await everything();
    const range = { from: '2026-07-01', to: '2026-12-31' };
    const [a, b, all] = await Promise.all([
      figures.profitAndLoss(ctx, { ...range, companyId: first }),
      figures.profitAndLoss(ctx, { ...range, companyId: second }),
      figures.profitAndLoss(ctx, range),
    ]);
    const moved = 2n * (5_000n + 800n);
    expect(all.transfersRemoved).toBe(moved);
    expect(all.companyIds).toHaveLength(2);
    expect(all.totals.income).toBe(a.totals.income + b.totals.income - moved);
    expect(all.totals.overheads).toBe(a.totals.overheads + b.totals.overheads - moved);
    expect(all.totals.netProfit).toBe(a.totals.netProfit + b.totals.netProfit);
    const rows = (line: PnlRowsLine) => figures.pnlRows(ctx, { ...range, line }, ALL);
    expect([(await rows('transfer_income')).sum, (await rows('transfer_expense')).sum]).toEqual([
      0n,
      0n,
    ]);
    // Somebody with one company: its own side counts, and says nothing of the other one.
    const mine = await figures.profitAndLoss(only(second), range);
    expect(mine.totals).toEqual(b.totals);
    expect([mine.companyIds, mine.transfersRemoved]).toEqual([[second], 0n]);
    const seen = await figures.pnlRows(only(second), { ...range, line: 'transfer_expense' }, ALL);
    expect(
      JSON.stringify(seen, (_k, v: unknown) => (typeof v === 'bigint' ? '' : v)),
    ).not.toContain(first);
  });

  it('[PL-1] what a refund gave back above the order’s total is a loss without VAT', async () => {
    const orderId = await sell({ on: '2026-11-10', gross: 1_200, vat: 200 });
    const id = randomUUID();
    await owner.query(
      `INSERT INTO app.refunds (workspace_id, id, company_id, order_id, external_refund_id,
         refunded_at, tax_point_date, amount_pence, vat_pence, created_at)
       VALUES ($1, $2, $3, $4, $2::uuid::text, '2026-11-12', '2026-11-12', 1500, 200, now())`,
      [ctx.workspaceId, id, first, orderId],
    );
    await ledger({ orderId, refundId: id, on: '2026-11-12', gross: -1_200, vat: -200 });
    await owner.query(`UPDATE app.orders SET amounts_differ = '{refund_above}' WHERE id = $1`, [
      orderId,
    ]);
    const pnl = await figures.profitAndLoss(ctx, { ...Q4, companyId: first });
    expect(pnl.totals.income).toBe(-300n);
    expect((await figures.settlement(ctx, first, Q4)).payable).toBe(0n);
  });

  it('[XP-2][AT-21] the journals balance and hold the profit of the P&L', async () => {
    await everything();
    await bill({ on: '2026-11-15', net: 900, category: 'Postage & carriage', carrier: true });
    await move('2026-11-16', 2_500, true, 'stock_recharge');
    await move('2026-11-17', 1_100, false, 'stock_recharge');
    const orderId = await sell({ on: '2026-08-01', gross: 600, vat: 100, cogs: 90, quantity: 2 });
    await putBack({ orderId, quantity: 1, on: '2026-11-18' });
    expect(await refusal(figures.journals(ctx, first, Q4))).toBe('xero_off');
    await figures.updateSettings(ctx, by, { xeroJournals: true });
    const range = { from: '2026-07-01', to: '2026-12-31' };
    for (const costBasis of ['cogs', 'purchases'] as const) {
      await figures.updateSettings(ctx, by, { costBasis });
      const { journals, company } = await figures.journals(ctx, first, range);
      expect(company).toBe('Company 0');
      expect(journals.length).toBeGreaterThan(8);
      for (const j of journals) expect(j.lines.reduce((sum, l) => sum + l.amount, 0n)).toBe(0n);
      const balance = /^(stock|vat_.*|.*_clearing|creditors)$/;
      const profit = journals
        .flatMap((j) => j.lines)
        .filter((l) => l.account.kind === 'category' || !balance.test(l.account.line))
        .reduce((sum, l) => sum - l.amount, 0n);
      const pnl = await figures.profitAndLoss(ctx, { ...range, companyId: first });
      expect(profit).toBe(pnl.totals.netProfit);
    }
    const codes = await figures.updateXeroAccounts(ctx, by, first, {
      lines: [
        { line: 'sales', code: '200' },
        { line: 'cogs', code: '310' },
      ],
      categories: [],
    });
    expect(codes.lines.find((l) => l.line === 'sales')?.code).toBe('200');
    const rent = codes.categories.find((c) => c.name === 'Rent')?.id ?? '';
    const more = await figures.updateXeroAccounts(ctx, by, first, {
      lines: [{ line: 'sales', code: null }],
      categories: [{ id: rent, code: '469' }],
    });
    expect(more.lines.filter((l) => l.code !== null)).toEqual([{ line: 'cogs', code: '310' }]);
    expect(more.categories.find((c) => c.id === rent)?.code).toBe('469');
    expect((await figures.xeroAccounts(ctx, second)).lines.every((l) => l.code === null)).toBe(
      true,
    );
    const unknown = { lines: [], categories: [{ id: randomUUID(), code: '1' }] };
    expect(await refusal(figures.updateXeroAccounts(ctx, by, first, unknown))).toBe('not_found');
  });

  it('[ICT-5] a month’s stock recharge is suggested once, as a draft, also after a no', async () => {
    await sell({
      on: '2026-11-10',
      gross: 1_200,
      vat: 200,
      cogs: 250,
      quantity: 2,
      company: second,
    });
    await sell({ on: '2026-12-01', gross: 1_200, vat: 200, cogs: 999, company: second });
    const month = { from: '2026-11-01', to: '2026-11-30' };
    expect(await figures.stockSold(ctx, month)).toEqual([{ companyId: second, cogs: 500n }]);
    const suggest = () =>
      transfers.suggest(ctx, {
        clientRef: '00000000-0000-4000-8000-000000000001',
        fromCompanyId: first,
        toCompanyId: second,
        type: 'stock_recharge',
        date: month.to,
        description: 'Stock sold in 11/2026',
        lines: [{ description: 'Stock at cost', net: 500n, vat: 'internal' }],
      });
    expect([await suggest(), await suggest()]).toEqual([true, false]);
    const { items } = await transfers.list(ctx, { state: 'draft' }, ALL);
    expect(items).toMatchObject([{ reference: null, net: 500n, vat: 0n, date: '2026-11-30' }]);
    // A draft counts nowhere.
    const pnl = { from: '2026-11-01', to: '2026-11-30', companyId: first };
    expect((await figures.profitAndLoss(ctx, pnl)).totals.income).toBe(0n);
    await transfers.decide(ctx, by, items[0]?.id ?? '', 1, 'dismiss');
    expect(await suggest()).toBe(false);
    expect((await transfers.list(ctx, {}, ALL)).total).toBe(0);
  });

  it('[VQ-3][REC-2] a recurring entry of a filed quarter is dated the first open day after it', async () => {
    let clock = new Date('2026-09-01T09:00:00Z');
    const recurring = new RecurringRepository(db, { now: () => clock });
    await recurring.create(ctx, by, {
      companyId: first,
      reason: 'Booked where it belongs',
      supplier: { name: 'Landlord' },
      supplierVatNumber: null,
      category: { name: 'Rent' },
      frequency: 'monthly',
      startDate: '2026-09-15',
      endDate: null,
      dueAfterDays: 7,
      autoPaid: false,
      money: { basis: 'exclusive', amount: pence(1_000n), rateBp: 2_000 },
      notes: null,
    });
    await file(Q3);
    clock = new Date('2026-10-20T09:00:00Z');
    expect((await recurring.createDue(ctx))[0]?.expenseIds).toHaveLength(2);
    const { items } = await costs.listExpenses(ctx, {}, ALL);
    expect(items.map((e) => [e.invoiceDate, e.dueDate]).sort()).toEqual([
      ['2026-10-01', '2026-10-08'],
      ['2026-10-15', '2026-10-22'],
    ]);
    expect(await recurring.createDue(ctx)).toEqual([]);
  });

  it('[VQ-3][EXP-5] reminders and the 6-year purge go on in a filed quarter', async () => {
    const { id } = await bill({ on: '2026-08-10' });
    await owner.query(`UPDATE app.expenses SET due_date = '2026-09-10' WHERE id = $1`, [id]);
    await file(Q3);
    expect(await costs.takeBillReminders(ctx)).toMatchObject([{ id, overdue: true }]);
    // Seven years later by the database's own clock: an old record, filed long ago.
    const { rows } = await owner.query<{ day: string }>(
      `SELECT (current_date - interval '7 years')::date::text AS day`,
    );
    const day = rows[0]?.day ?? '';
    await owner.query(`UPDATE app.expenses SET invoice_date = $2 WHERE id = $1`, [id, day]);
    await owner.query(
      `INSERT INTO app.vat_filings (workspace_id, id, company_id, period_from, period_to, figures,
         figures_key, settlement_pence, filed_at, filed_by)
       SELECT workspace_id, gen_random_uuid(), company_id, $2::date - 40, $2::date + 40, figures,
              figures_key, 0, now(), filed_by FROM app.vat_filings WHERE company_id = $1`,
      [first, day],
    );
    const later = new FinanceRepository(db, { dataKeys: noKeys });
    expect((await later.purgeExpired(ctx)).deleted).toBe(1);
  });

  it('[VQ-3][VAT-5] a refund that comes after its quarter was filed counts in the next one', async () => {
    const ingest = new OrderIngest(db, {
      catalogue: new CatalogueRepository(db),
      ports: {
        cancelPii: () => Promise.resolve(),
        shortenPii: () => Promise.resolve(),
        totalMismatch: () => Promise.resolve(),
        lateMapped: () => Promise.resolve(),
        regroup: () => Promise.resolve(),
      },
      now: () => NOW,
    });
    const at = new Date('2026-09-20T09:00:00Z');
    const order: IncomingOrder = {
      externalId: 'LATE-1',
      rawStatus: 'Shipped',
      state: 'dispatched',
      updatedAt: at,
      placedAt: at,
      paidAt: at,
      shipBy: null,
      dispatchedAt: at,
      deliveredAt: null,
      cancelledAt: null,
      discount: pence(0n),
      shipping: pence(0n),
      channelTotal: null,
      shipToCountry: 'GB',
      fba: true,
      cancelRequested: false,
      lines: [{ lineId: 'L1', sku: null, quantity: 1, title: null, linePrice: pence(1_200n) }],
      refunds: [],
      pii: { kind: 'stored', piiRef: randomUUID() },
    };
    await ingest.apply(ctx, amazon, [order]);
    const filed = await file(Q3);
    expect(filed.payable).toBe(200n);
    const refunds = [
      {
        refundId: 'R1',
        refundedAt: new Date('2026-09-29T09:00:00Z'),
        amount: pence(600n),
        lines: null,
      },
    ];
    await ingest.apply(ctx, amazon, [{ ...order, updatedAt: NOW, refunds }]);
    expect(await figures.settlement(ctx, first, Q3)).toEqual(filed);
    const q4 = await figures.vatRows(ctx, first, { ...Q4, line: 'refunds_vat' }, ALL);
    expect(q4.items).toMatchObject([
      { amount: -100n, datedOn: '2026-09-29', countedOn: '2026-10-01', source: { kind: 'refund' } },
    ]);
  });

  it('[TEN-1][PERM-3] another company’s or workspace’s figures are not there', async () => {
    await everything();
    const stranger: TenantContext = { workspaceId: randomUUID(), companyIds: [first] };
    for (const other of [only(second), stranger]) {
      expect(await refusal(figures.periods(other, first))).toBe('not_found');
      expect(await refusal(figures.settlement(other, first, Q3))).toBe('not_found');
      expect(await refusal(figures.vatRows(other, first, { ...Q3, line: 'fees_vat' }, ALL))).toBe(
        'not_found',
      );
      expect(await refusal(figures.file(other, by, first, Q3, '0'.repeat(64)))).toBe('not_found');
      expect(await refusal(figures.unlock(other, by, first, Q3, 'Not mine to open'))).toBe(
        'not_found',
      );
      expect(await refusal(figures.confirmCycle(other, by, first, 'monthly'))).toBe('not_found');
      expect(await refusal(figures.profitAndLoss(other, { ...Q3, companyId: first }))).toBe(
        'not_found',
      );
      expect(await refusal(figures.xeroAccounts(other, first))).toBe('not_found');
      expect(await refusal(figures.journals(other, first, Q3))).toBe('not_found');
      const setting = { accounting: 'marketplace_accounts_for_vat', from: '2026-12-01' } as const;
      expect(await refusal(figures.setChannelVat(other, by, amazon, setting))).toBe('not_found');
      expect((await figures.settings(other)).channelVat).toEqual([]);
    }
    const nobody = await figures.profitAndLoss(stranger, Q3);
    expect([nobody.companyIds, nobody.totals.netProfit]).toEqual([[], 0n]);
  });
});
