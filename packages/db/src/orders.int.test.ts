import { randomUUID } from 'node:crypto';
import { pence, type TenantContext } from '@omnibridge/core';
import { startRoleCluster, type RoleCluster } from '@omnibridge/testkit';
import { Kysely, PostgresDialect, sql } from 'kysely';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { CatalogueRepository } from './catalogue.ts';
import { FinanceFigureRepository } from './finance-figures.ts';
import { migrateMain } from './migrate.ts';
import { OrderReads, type OrderFilter } from './order-reads.ts';
import { OrderIngest, type IncomingOrder, type OrderIngestPorts } from './orders.ts';
import { OutboundWriteRepository } from './outbound.ts';
import { RefundStock } from './refund-stock.ts';
import type { MainDb } from './schema.ts';
import { StockEngine } from './stock.ts';
import { Tenancy, withBoundTenant, withTenantTransaction } from './tenant.ts';

const ROLES = ['ob_owner', 'ob_app'] as const;
const p = (n: number) => pence(BigInt(n));

/**
 * T-1001 order ingest on real PostgreSQL (ORD-3, ORD-4, VAT-1 to VAT-7, FA-10 to FA-12, FA-16):
 * the sink of the sync job, after the vault-first step. Every test drives `apply` the way a poll
 * does, including replays and late, out-of-order updates.
 */
describe('order ingest (T-1001)', () => {
  let cluster: RoleCluster;
  let db: Kysely<MainDb>;
  let catalogue: CatalogueRepository;
  let writes: OutboundWriteRepository;
  let clock = new Date('2026-11-10T12:00:00.000Z');
  const calls: { op: 'cancel' | 'shorten' | 'total'; orderId: string; detail: string }[] = [];
  const ports: OrderIngestPorts = {
    cancelPii: (_ctx, input) => {
      calls.push({ op: 'cancel', orderId: input.orderId, detail: input.piiSubject });
      return Promise.resolve();
    },
    shortenPii: (_ctx, input) => {
      const detail = input.real === true ? `${input.reason} real` : input.reason;
      calls.push({ op: 'shorten', orderId: input.orderId, detail });
      return Promise.resolve();
    },
    totalMismatch: (_ctx, input) => {
      calls.push({ op: 'total', orderId: input.orderId, detail: input.channelAccountId });
      return Promise.resolve();
    },
    lateMapped: (_ctx, input) => {
      late.push({ listingId: input.listingId, masterSkuId: input.masterSkuId, key: input.key });
      return Promise.resolve();
    },
    regroup: (_ctx, input) => {
      regroups.push(input.channelAccountId);
      return Promise.resolve();
    },
    addressChangedAfterLabel: (_ctx, input) => {
      addressChanged.push(input.orderId);
      return Promise.resolve();
    },
    trackingEnded: (_ctx, input) => {
      trackingEnded.push(input.orderId);
      return Promise.resolve();
    },
  };
  const trackingEnded: string[] = [];
  const regroups: string[] = [];
  const addressChanged: string[] = [];
  const late: { listingId: string; masterSkuId: string; key: string }[] = [];
  const oversold: string[] = [];
  let ingest: OrderIngest;
  let stock: StockEngine;

  interface World {
    ctx: TenantContext;
    company: string;
    account: string;
    std: string;
    zero: string;
    listings: { std: string; zero: string; unmapped: string };
  }

  const world = async (): Promise<World> => {
    const ctx: TenantContext = { workspaceId: randomUUID(), companyIds: [randomUUID()] };
    const company = ctx.companyIds[0] ?? '';
    const account = randomUUID();
    await withTenantTransaction(db, ctx, async (trx) => {
      await trx
        .insertInto('app.workspaces')
        .values({ id: ctx.workspaceId, name: 'Orders' })
        .execute();
      await trx
        .insertInto('app.companies')
        .values({
          id: company,
          workspace_id: ctx.workspaceId,
          legal_name: 'Orders Ltd',
          trading_name: 'Orders',
          address_line1: '1 Test Street',
          address_city: 'Testville',
          address_postcode: 'TE1 1ST',
        })
        .execute();
      await trx
        .insertInto('app.channel_accounts')
        .values({
          id: account,
          workspace_id: ctx.workspaceId,
          company_id: company,
          provider: 'ebay',
          display_name: 'ebay',
        })
        .execute();
      // Connected on 1 Nov: orders placed before it are cutover history (FA-16).
      await sql`UPDATE app.channel_accounts SET created_at = '2026-11-01T00:00:00Z'
                 WHERE id = ${account}::uuid`.execute(trx);
    });
    const std = await catalogue.createSku(
      ctx,
      {
        sku: 'STD-1',
        title: 'Standard',
        shortDescription: 's',
        weightG: 1,
        vatType: 'standard',
        firstCogs: { cogsPence: p(400), effectiveFrom: '2026-01-01' },
      },
      null,
      clock,
    );
    const zero = await catalogue.createSku(
      ctx,
      {
        sku: 'ZERO-1',
        title: 'Zero',
        shortDescription: 'z',
        weightG: 1,
        vatType: 'zero',
        firstCogs: { cogsPence: p(200), effectiveFrom: '2026-01-01' },
      },
      null,
      clock,
    );
    const found = await catalogue.upsertDiscovered(
      ctx,
      account,
      'ebay',
      ['STD-1', 'ZERO-1', 'NEW-ITEM'].map((code) => ({
        externalSku: code,
        externalId: `${code}-id`,
        title: null,
        fulfilment: null,
        inventoryApi: null,
        quantity: null,
      })),
      clock,
    );
    const listingOf = async (code: string) => {
      const { rows } = await withTenantTransaction(db, ctx, (trx) =>
        sql<{ id: string }>`SELECT id FROM app.listings WHERE external_sku = ${code}`.execute(trx),
      );
      return rows[0]?.id ?? '';
    };
    expect(found.autoMapped).toHaveLength(2);
    for (const sku of [std, zero]) {
      await stock.stockIn(ctx, sku, { quantity: 10, clientRef: randomUUID(), userId: null });
    }
    return {
      ctx,
      company,
      account,
      std,
      zero,
      listings: {
        std: await listingOf('STD-1'),
        zero: await listingOf('ZERO-1'),
        unmapped: await listingOf('NEW-ITEM'),
      },
    };
  };

  const order = (over: Partial<IncomingOrder> = {}): IncomingOrder => ({
    externalId: `ORD-${randomUUID().slice(0, 8)}`,
    rawStatus: 'NOT_STARTED/PAID',
    state: 'awaiting_dispatch',
    updatedAt: new Date('2026-11-10T09:00:00.000Z'),
    placedAt: new Date('2026-11-10T08:00:00.000Z'),
    paidAt: new Date('2026-11-10T08:01:00.000Z'),
    shipBy: null,
    dispatchedAt: null,
    deliveredAt: null,
    cancelledAt: null,
    discount: p(0),
    shipping: p(300),
    channelTotal: null,
    shipToCountry: 'GB',
    // eBay gives no fulfilment: the listing decides (INV-9).
    fba: null,
    cancelRequested: false,
    lines: [
      { lineId: 'L1', sku: 'STD-1', quantity: 1, title: 'Standard', linePrice: p(1200) },
      { lineId: 'L2', sku: 'ZERO-1', quantity: 1, title: 'Zero', linePrice: p(600) },
    ],
    refunds: [],
    pii: { kind: 'stored', piiRef: randomUUID() },
    ...over,
  });

  const q = async <T extends object>(w: World, query: ReturnType<typeof sql<T>>) =>
    (await withTenantTransaction(db, w.ctx, (trx) => query.execute(trx))).rows;
  const orderRow = async (w: World, externalId: string) =>
    (
      await q<Record<string, unknown>>(
        w,
        sql`SELECT * FROM app.orders WHERE external_order_id = ${externalId}`,
      )
    )[0];
  const ledger = (w: World, orderId: unknown) =>
    q<{
      kind: string;
      group_key: string;
      gross_pence: string;
      vat_pence: string;
      tax_point_date: string;
      period_date: string;
      provisional: boolean;
    }>(
      w,
      sql`SELECT kind, group_key, gross_pence, vat_pence, provisional,
                 to_char(tax_point_date, 'YYYY-MM-DD') AS tax_point_date,
                 to_char(period_date, 'YYYY-MM-DD') AS period_date
            FROM app.vat_ledger WHERE order_id = ${String(orderId)}::uuid ORDER BY created_at, group_key`,
    );
  const movements = (w: World, orderId: unknown) =>
    q<{ kind: string; order_line_id: string }>(
      w,
      sql`SELECT m.kind, m.order_line_id FROM app.stock_movements m
           JOIN app.order_lines l ON l.workspace_id = m.workspace_id AND l.id::text = m.order_line_id
          WHERE l.order_id = ${String(orderId)}::uuid ORDER BY m.created_at, m.kind`,
    );

  beforeAll(async () => {
    cluster = await startRoleCluster('db-main', 'omnibridge', ROLES);
    await migrateMain(cluster.connection('ob_owner'));
    db = new Kysely<MainDb>({
      dialect: new PostgresDialect({
        pool: new pg.Pool({ ...cluster.connection('ob_app'), max: 4 }),
      }),
    });
    catalogue = new CatalogueRepository(db);
    writes = new OutboundWriteRepository(db);
    stock = new StockEngine(db, {
      pushes: { enqueue: (ctx, input) => writes.insert(ctx, input, clock) },
      notifier: {
        raise: (_ctx, input) => {
          if (input.type === 'inventory.oversold') oversold.push(input.record.id);
          return Promise.resolve({ id: randomUUID(), created: true, reopened: false } as never);
        },
        resolve: () => Promise.resolve(true),
      },
      demand: {
        lockOrders: (ctx, listingId) => ingest.lockOrders(ctx, listingId),
        openLines: (ctx, listingId) => ingest.openLines(ctx, listingId),
        markOversold: (ctx, orderLineId) => ingest.markOversold(ctx, orderLineId),
      },
      now: () => clock,
    });
    ingest = new OrderIngest(db, { catalogue, stock, ports, now: () => clock });
  }, 300_000);

  afterAll(async () => {
    await db.destroy();
    await cluster.container.stop();
  });

  it('[AT-15][VAT-1][VAT-3][VAT-4] a paid order writes sale VAT per rate group at the tax point', async () => {
    const w = await world();
    const o = order();
    await ingest.apply(w.ctx, w.account, [o]);
    const row = await orderRow(w, o.externalId);
    expect(row).toMatchObject({
      status: 'awaiting_dispatch',
      gross_pence: '2100',
      vat_pence: '233',
    });
    const rows = await ledger(w, row?.id);
    expect(
      rows.map((r) => [r.kind, r.group_key, r.gross_pence, r.vat_pence, r.tax_point_date]),
    ).toEqual([
      ['sale', 'rate:2000', '1400', '233', '2026-11-10'],
      ['sale', 'zero:zero', '700', '0', '2026-11-10'],
    ]);
    const lines = await q<{
      vat_pence: string;
      vat_type: string;
      vat_rate_bp: string;
      cogs_pence: string;
    }>(
      w,
      sql`SELECT vat_pence, vat_type, vat_rate_bp, cogs_pence FROM app.order_lines
           WHERE order_id = ${String(row?.id)}::uuid ORDER BY line_no`,
    );
    expect(lines).toEqual([
      { vat_pence: '233', vat_type: 'standard', vat_rate_bp: '2000', cogs_pence: '400' },
      { vat_pence: '0', vat_type: 'zero', vat_rate_bp: '0', cogs_pence: '200' },
    ]);
  });

  it('[ORD-3][ORD-4] a replayed page and late, out-of-order updates never duplicate an order, line, ledger row or movement', async () => {
    const w = await world();
    const o = order();
    for (let i = 0; i < 3; i++) await ingest.apply(w.ctx, w.account, [o]);
    const dispatched = {
      ...o,
      state: 'dispatched' as const,
      rawStatus: 'FULFILLED/PAID',
      updatedAt: new Date('2026-11-11T09:00:00Z'),
      dispatchedAt: new Date('2026-11-11T09:00:00Z'),
    };
    await ingest.apply(w.ctx, w.account, [dispatched]);
    await ingest.apply(w.ctx, w.account, [dispatched]);
    // A late copy of the first update arrives after the dispatch: it never moves the order back.
    await ingest.apply(w.ctx, w.account, [o]);
    const row = await orderRow(w, o.externalId);
    expect(row).toMatchObject({ status: 'dispatched', raw_status: 'FULFILLED/PAID' });
    const counts = await q<{ orders: string; lines: string; events: string }>(
      w,
      sql`SELECT (SELECT count(*) FROM app.orders WHERE external_order_id = ${o.externalId}) AS orders,
                 (SELECT count(*) FROM app.order_lines WHERE order_id = ${String(row?.id)}::uuid) AS lines,
                 (SELECT count(*) FROM app.order_status_events WHERE order_id = ${String(row?.id)}::uuid) AS events`,
    );
    expect(counts[0]).toEqual({ orders: '1', lines: '2', events: '2' });
    expect(await ledger(w, row?.id)).toHaveLength(2);
    expect((await movements(w, row?.id)).map((m) => m.kind).sort()).toEqual([
      'dispatch',
      'dispatch',
      'reserve',
      'reserve',
    ]);
  });

  it('[AT-16][VAT-5] a £6 refund on a £12 standard line reduces output VAT by £1.00 in the refund quarter', async () => {
    const w = await world();
    const o = order({
      lines: [{ lineId: 'L1', sku: 'STD-1', quantity: 1, title: null, linePrice: p(1200) }],
      shipping: p(0),
    });
    await ingest.apply(w.ctx, w.account, [o]);
    const refunded = {
      ...o,
      state: 'dispatched' as const,
      dispatchedAt: new Date('2026-11-11T09:00:00Z'),
      updatedAt: new Date('2027-01-05T10:00:00Z'),
      refunds: [
        {
          refundId: 'R1',
          refundedAt: new Date('2027-01-05T10:00:00Z'),
          amount: p(600),
          lines: null,
        },
      ],
    };
    await ingest.apply(w.ctx, w.account, [refunded]);
    await ingest.apply(w.ctx, w.account, [refunded]);
    const row = await orderRow(w, o.externalId);
    expect(row).toMatchObject({ status: 'partly_refunded' });
    const rows = await ledger(w, row?.id);
    expect(
      rows
        .filter((r) => r.kind === 'refund')
        .map((r) => [r.gross_pence, r.vat_pence, r.tax_point_date]),
    ).toEqual([['-600', '-100', '2027-01-05']]);
  });

  it('[VAT-5] two £7 refunds on a £14 standard group give back 233p in total (FA-12 cap)', async () => {
    const w = await world();
    const o = order({
      lines: [{ lineId: 'L1', sku: 'STD-1', quantity: 2, title: null, linePrice: p(1400) }],
      shipping: p(0),
    });
    await ingest.apply(w.ctx, w.account, [o]);
    const r1 = {
      refundId: 'R1',
      refundedAt: new Date('2026-11-12T10:00:00Z'),
      amount: p(700),
      lines: null,
    };
    const r2 = {
      refundId: 'R2',
      refundedAt: new Date('2026-11-13T10:00:00Z'),
      amount: p(700),
      lines: null,
    };
    const shipped = {
      state: 'dispatched' as const,
      dispatchedAt: new Date('2026-11-11T09:00:00Z'),
    };
    await ingest.apply(w.ctx, w.account, [
      { ...o, ...shipped, updatedAt: new Date('2026-11-12T10:00:00Z'), refunds: [r1] },
    ]);
    await ingest.apply(w.ctx, w.account, [
      { ...o, ...shipped, updatedAt: new Date('2026-11-13T10:00:00Z'), refunds: [r1, r2] },
    ]);
    const row = await orderRow(w, o.externalId);
    expect(row).toMatchObject({ status: 'refunded' });
    const refunds = (await ledger(w, row?.id)).filter((r) => r.kind === 'refund');
    expect(refunds.map((r) => r.vat_pence)).toEqual(['-117', '-116']);
  });

  it('[VAT-6] an order cancelled before payment is captured has no VAT; its stock is released', async () => {
    const w = await world();
    const o = order({ state: 'pending_payment', rawStatus: 'NOT_STARTED/PENDING', paidAt: null });
    await ingest.apply(w.ctx, w.account, [o]);
    const cancelled = {
      ...o,
      state: 'cancelled' as const,
      rawStatus: 'CANCELED',
      updatedAt: new Date('2026-11-10T10:00:00Z'),
    };
    await ingest.apply(w.ctx, w.account, [cancelled]);
    await ingest.apply(w.ctx, w.account, [{ ...o, updatedAt: new Date('2026-11-10T11:00:00Z') }]);
    const row = await orderRow(w, o.externalId);
    expect(row).toMatchObject({ status: 'cancelled' });
    expect(await ledger(w, row?.id)).toEqual([]);
    expect((await movements(w, row?.id)).map((m) => m.kind).sort()).toEqual([
      'release',
      'release',
      'reserve',
      'reserve',
    ]);
  });

  it('[DEL-1][ORD-4] cancellation deletes the buyer record once; dispatch and delivery move its expiry', async () => {
    const w = await world();
    const cancelled = order();
    await ingest.apply(w.ctx, w.account, [cancelled]);
    const gone = {
      ...cancelled,
      state: 'cancelled' as const,
      updatedAt: new Date('2026-11-10T10:00:00Z'),
    };
    await ingest.apply(w.ctx, w.account, [gone]);
    await ingest.apply(w.ctx, w.account, [gone]);
    const shipped = order();
    await ingest.apply(w.ctx, w.account, [shipped]);
    const d1 = {
      ...shipped,
      state: 'dispatched' as const,
      dispatchedAt: new Date('2026-11-11T09:00:00Z'),
      updatedAt: new Date('2026-11-11T09:00:00Z'),
    };
    await ingest.apply(w.ctx, w.account, [d1]);
    await ingest.apply(w.ctx, w.account, [d1]);
    await ingest.apply(w.ctx, w.account, [
      {
        ...d1,
        state: 'delivered',
        deliveredAt: new Date('2026-11-12T09:00:00Z'),
        updatedAt: new Date('2026-11-12T09:00:00Z'),
      },
    ]);
    const cancelId = String((await orderRow(w, cancelled.externalId))?.id);
    const shipId = String((await orderRow(w, shipped.externalId))?.id);
    expect(calls.filter((c) => c.orderId === cancelId)).toEqual([
      { op: 'cancel', orderId: cancelId, detail: `${w.account}:${cancelled.externalId}` },
    ]);
    expect(calls.filter((c) => c.orderId === shipId).map((c) => c.detail)).toEqual([
      'dispatch',
      'delivery',
    ]);
  });

  it('[ORD-4] a refused or missing buyer record keeps the order with no customer details (FA-16, ADR-068)', async () => {
    const w = await world();
    const refused = order({ pii: { kind: 'refused' } });
    const none = order({ pii: { kind: 'none' } });
    await ingest.apply(w.ctx, w.account, [refused, none]);
    const r = await orderRow(w, refused.externalId);
    const n = await orderRow(w, none.externalId);
    expect(r?.pii_ref).toBeNull();
    expect(r?.pii_deleted_at).toBeInstanceOf(Date);
    expect(n).toMatchObject({ pii_ref: null, pii_deleted_at: null });
  });

  it('[AT-6][VAT-7] a later COGS or VAT-type change leaves earlier orders alone; snapshots are write-once', async () => {
    const w = await world();
    const before = order();
    await ingest.apply(w.ctx, w.account, [before]);
    await catalogue.setCogs(w.ctx, w.std, p(550), '2026-11-15', null, clock);
    await catalogue.updateSku(
      w.ctx,
      w.std,
      { vat: { vatType: 'reduced', effectiveFrom: '2026-11-15' } },
      null,
      clock,
    );
    const after = order({
      placedAt: new Date('2026-11-16T08:00:00Z'),
      updatedAt: new Date('2026-11-16T09:00:00Z'),
    });
    await ingest.apply(w.ctx, w.account, [after]);
    const line = async (externalId: string) =>
      (
        await q<{ id: string; cogs_pence: string; vat_type: string; vat_rate_bp: string }>(
          w,
          sql`SELECT l.id, l.cogs_pence, l.vat_type, l.vat_rate_bp FROM app.order_lines l
               JOIN app.orders o ON o.workspace_id = l.workspace_id AND o.id = l.order_id
              WHERE o.external_order_id = ${externalId} AND l.line_no = 1`,
        )
      )[0];
    expect(await line(before.externalId)).toMatchObject({
      cogs_pence: '400',
      vat_type: 'standard',
      vat_rate_bp: '2000',
    });
    expect(await line(after.externalId)).toMatchObject({
      cogs_pence: '550',
      vat_type: 'reduced',
      vat_rate_bp: '500',
    });
    const id = (await line(before.externalId))?.id ?? '';
    await expect(
      q(w, sql<object>`UPDATE app.order_lines SET cogs_pence = 999 WHERE id = ${id}::uuid`),
    ).rejects.toThrow(/write-once/);
    await expect(
      q(w, sql<object>`UPDATE app.order_lines SET vat_rate_bp = 500 WHERE id = ${id}::uuid`),
    ).rejects.toThrow(/write-once/);
  });

  it('[VAT-2][CAT-6] an unmapped line counts at the default rate and is provisional; mapping fills it once and back-fills stock (FA-11)', async () => {
    const w = await world();
    const o = order({
      lines: [{ lineId: 'L1', sku: 'NEW-ITEM', quantity: 2, title: null, linePrice: p(1200) }],
      shipping: p(0),
    });
    await ingest.apply(w.ctx, w.account, [o]);
    const row = await orderRow(w, o.externalId);
    expect(row).toMatchObject({ unmapped: true, vat_pence: '200' });
    expect(
      (await ledger(w, row?.id)).map((r) => [r.group_key, r.vat_pence, r.provisional]),
    ).toEqual([['rate:2000', '200', true]]);
    expect(await movements(w, row?.id)).toEqual([]);
    // Mapped to the zero-rated SKU: the snapshot fills with the order date's values, once.
    const change = await catalogue.mapListing(
      w.ctx,
      w.listings.unmapped,
      w.zero,
      'manual',
      null,
      clock,
    );
    expect(change).not.toBeNull();
    await stock.onListingMapped(w.ctx, {
      listingId: w.listings.unmapped,
      masterSkuId: w.zero,
      previousMasterSkuId: null,
    });
    expect(await ingest.fillSnapshots(w.ctx, w.listings.unmapped)).toEqual({ filled: 1 });
    expect(await ingest.fillSnapshots(w.ctx, w.listings.unmapped)).toEqual({ filled: 0 });
    const after = await orderRow(w, o.externalId);
    expect(after).toMatchObject({ unmapped: false, vat_pence: '0' });
    const rows = await ledger(w, row?.id);
    // The provisional group comes off and the zero group goes on, in the open period (VQ-3).
    expect(
      rows
        .filter((r) => r.kind === 'adjustment')
        .map((r) => [r.group_key, r.gross_pence, r.vat_pence]),
    ).toEqual([
      ['rate:2000', '-1200', '-200'],
      ['zero:zero', '1200', '0'],
    ]);
    expect((await movements(w, row?.id)).map((m) => m.kind)).toEqual(['reserve']);
  });

  it('[VAT-2][VAT-3][FIN-1] mapping many lines of one listing at once loses no VAT ledger row', async () => {
    for (const target of ['zero', 'reduced'] as const) {
      const w = await world();
      const lines = Array.from({ length: 8 }, (_, i) => ({
        lineId: `L${String(i + 1)}`,
        sku: 'NEW-ITEM',
        quantity: 1,
        title: null,
        linePrice: p(1200),
      }));
      const o = order({ lines, shipping: p(0) });
      await ingest.apply(w.ctx, w.account, [o]);
      // A refund made while the lines are provisional is re-based with them.
      await ingest.apply(w.ctx, w.account, [
        {
          ...o,
          state: 'dispatched',
          dispatchedAt: new Date('2026-11-11T09:00:00Z'),
          updatedAt: new Date('2026-11-12T09:00:00Z'),
          refunds: [
            {
              refundId: 'R1',
              refundedAt: new Date('2026-11-12T09:00:00Z'),
              amount: p(1200),
              lines: null,
            },
          ],
        },
      ]);
      let sku = w.zero;
      if (target === 'reduced') {
        sku = await catalogue.createSku(
          w.ctx,
          {
            sku: 'RED-1',
            title: 'Reduced',
            shortDescription: 'r',
            weightG: 1,
            vatType: 'reduced',
            firstCogs: { cogsPence: p(200), effectiveFrom: '2026-01-01' },
          },
          null,
          clock,
        );
      }
      await catalogue.mapListing(w.ctx, w.listings.unmapped, sku, 'manual', null, clock);
      expect(await ingest.fillSnapshots(w.ctx, w.listings.unmapped)).toEqual({ filled: 8 });
      const row = await orderRow(w, o.externalId);
      const totals = await q<{ group_key: string; gross: string; vat: string }>(
        w,
        sql`SELECT group_key, sum(gross_pence) AS gross, sum(vat_pence) AS vat FROM app.vat_ledger
             WHERE order_id = ${String(row?.id)}::uuid GROUP BY group_key ORDER BY group_key`,
      );
      // 8 x £12 less the £12 refund, all in the mapped group; the provisional group nets to 0.
      expect(totals.filter((t) => t.gross !== '0' || t.vat !== '0')).toEqual([
        target === 'zero'
          ? { group_key: 'zero:zero', gross: '8400', vat: '0' }
          : { group_key: 'rate:500', gross: '8400', vat: '400' },
      ]);
    }
  });

  it('[VAT-5][FIN-1] a refund that lists one line twice keeps the whole amount on that line', async () => {
    const w = await world();
    const o = order({ shipping: p(0) });
    await ingest.apply(w.ctx, w.account, [o]);
    await ingest.apply(w.ctx, w.account, [
      {
        ...o,
        state: 'dispatched',
        dispatchedAt: new Date('2026-11-11T09:00:00Z'),
        updatedAt: new Date('2026-11-12T09:00:00Z'),
        refunds: [
          {
            refundId: 'R1',
            refundedAt: new Date('2026-11-12T09:00:00Z'),
            amount: p(800),
            lines: [
              { lineId: 'L1', quantity: 1, amount: p(600) },
              { lineId: 'L1', quantity: 0, amount: p(200) },
            ],
          },
        ],
      },
    ]);
    const row = await orderRow(w, o.externalId);
    const stored = await q<{ quantity: string; amount_pence: string }>(
      w,
      sql`SELECT rl.quantity, rl.amount_pence FROM app.refund_lines rl
            JOIN app.refunds r ON r.workspace_id = rl.workspace_id AND r.id = rl.refund_id
           WHERE r.order_id = ${String(row?.id)}::uuid`,
    );
    expect(stored).toEqual([{ quantity: '1', amount_pence: '800' }]);
    const refunds = (await ledger(w, row?.id)).filter((r) => r.kind === 'refund');
    expect(refunds.map((r) => [r.group_key, r.gross_pence])).toEqual([['rate:2000', '-800']]);
  });

  /** A SKU code the channel sells before any scan has seen its listing. */
  const lateItem = async (w: World, vatType: 'zero' | 'standard' = 'zero', onHand = 10) => {
    const sku = await catalogue.createSku(
      w.ctx,
      {
        sku: 'LATE-ITEM',
        title: 'Late',
        shortDescription: 'l',
        weightG: 1,
        vatType,
        firstCogs: { cogsPence: p(300), effectiveFrom: '2026-01-01' },
      },
      null,
      clock,
    );
    await stock.stockIn(w.ctx, sku, { quantity: onHand, clientRef: randomUUID(), userId: null });
    return sku;
  };
  const discover = (w: World, code = 'LATE-ITEM', account = w.account) =>
    catalogue.upsertDiscovered(
      w.ctx,
      account,
      'ebay',
      [
        {
          externalSku: code,
          externalId: `${code}-id`,
          title: null,
          fulfilment: null,
          inventoryApi: null,
          quantity: null,
        },
      ],
      clock,
    );
  const lateOrder = (over: Partial<IncomingOrder> = {}, quantity = 1) =>
    order({
      lines: [{ lineId: 'L1', sku: 'LATE-ITEM', quantity, title: null, linePrice: p(1200) }],
      shipping: p(0),
      ...over,
    });
  /** What the catalogue.listing_mapped job runs (CAT-6). */
  const mapped = async (w: World, change: { listingId: string; masterSkuId: string }) => {
    await stock.onListingMapped(w.ctx, { ...change, previousMasterSkuId: null });
    return ingest.fillSnapshots(w.ctx, change.listingId);
  };
  const level = async (w: World, sku: string) =>
    (
      await q<{ on_hand: string; reserved: string }>(
        w,
        sql`SELECT on_hand, reserved FROM app.stock_levels WHERE master_sku_id = ${sku}::uuid`,
      )
    )[0];
  const totals = (w: World, orderId: unknown) =>
    q<{ group_key: string; gross: string; vat: string }>(
      w,
      sql`SELECT group_key, sum(gross_pence) AS gross, sum(vat_pence) AS vat FROM app.vat_ledger
           WHERE order_id = ${String(orderId)}::uuid GROUP BY group_key ORDER BY group_key`,
    );
  const shippedOn = (o: IncomingOrder): IncomingOrder => ({
    ...o,
    state: 'dispatched',
    rawStatus: 'FULFILLED/PAID',
    dispatchedAt: new Date('2026-11-11T09:00:00Z'),
    updatedAt: new Date('2026-11-11T09:00:00Z'),
  });

  it('[CAT-6][INV-3][VAT-2] an order stored before its listing is discovered is linked when the scan matches it', async () => {
    const w = await world();
    const sku = await lateItem(w);
    const o = lateOrder({}, 2);
    await ingest.apply(w.ctx, w.account, [o]);
    const id = (await orderRow(w, o.externalId))?.id;
    expect(await totals(w, id)).toEqual([{ group_key: 'rate:2000', gross: '1200', vat: '200' }]);
    const { autoMapped } = await discover(w);
    const change = autoMapped[0];
    if (change?.masterSkuId == null) throw new Error('not matched');
    expect(await mapped(w, { listingId: change.listingId, masterSkuId: sku })).toEqual({
      filled: 1,
    });
    // The job may run again: nothing moves or fills twice.
    expect(await mapped(w, { listingId: change.listingId, masterSkuId: sku })).toEqual({
      filled: 0,
    });
    expect(await orderRow(w, o.externalId)).toMatchObject({ unmapped: false, vat_pence: '0' });
    expect(await totals(w, id)).toEqual([
      { group_key: 'rate:2000', gross: '0', vat: '0' },
      { group_key: 'zero:zero', gross: '1200', vat: '0' },
    ]);
    expect(await level(w, sku)).toEqual({ on_hand: '10', reserved: '2' });
    // From here on it is an ordinary line: dispatch ships what it reserved.
    await ingest.apply(w.ctx, w.account, [shippedOn(o)]);
    expect(await level(w, sku)).toEqual({ on_hand: '8', reserved: '0' });
  });

  it('[CAT-6][INV-3][VAT-2] an order stored before its listing is discovered is linked when a person maps it', async () => {
    const w = await world();
    const o = lateOrder();
    await ingest.apply(w.ctx, w.account, [o]);
    expect((await discover(w)).autoMapped).toEqual([]);
    const [listing] = await q<{ id: string }>(
      w,
      sql`SELECT id FROM app.listings WHERE external_sku = 'LATE-ITEM'`,
    );
    const listingId = listing?.id ?? '';
    await catalogue.mapListing(w.ctx, listingId, w.zero, 'manual', null, clock);
    expect(await mapped(w, { listingId, masterSkuId: w.zero })).toEqual({ filled: 1 });
    expect(await orderRow(w, o.externalId)).toMatchObject({ unmapped: false, vat_pence: '0' });
    expect(await level(w, w.zero)).toEqual({ on_hand: '10', reserved: '1' });
  });

  it('[CAT-6][INV-3] an order dispatched before its listing was discovered takes its stock on mapping', async () => {
    const w = await world();
    const sku = await lateItem(w);
    const o = lateOrder({}, 3);
    await ingest.apply(w.ctx, w.account, [o]);
    await ingest.apply(w.ctx, w.account, [shippedOn(o)]);
    const listingId = (await discover(w)).autoMapped[0]?.listingId ?? '';
    expect(await mapped(w, { listingId, masterSkuId: sku })).toEqual({ filled: 1 });
    expect(await level(w, sku)).toEqual({ on_hand: '7', reserved: '0' });
  });

  it('[CAT-6][INV-3] back-fill leaves cancelled orders and history from before the account alone', async () => {
    const w = await world();
    const sku = await lateItem(w);
    const history = lateOrder({
      placedAt: new Date('2026-10-20T08:00:00Z'),
      updatedAt: new Date('2026-10-20T09:00:00Z'),
    });
    const cancelled = lateOrder();
    await ingest.apply(w.ctx, w.account, [history, cancelled]);
    await ingest.apply(w.ctx, w.account, [
      { ...cancelled, state: 'cancelled', updatedAt: new Date('2026-11-10T10:00:00Z') },
    ]);
    const listingId = (await discover(w)).autoMapped[0]?.listingId ?? '';
    // Their VAT snapshots still fill; their stock does not move.
    expect(await mapped(w, { listingId, masterSkuId: sku })).toEqual({ filled: 2 });
    expect(await level(w, sku)).toEqual({ on_hand: '10', reserved: '0' });
  });

  it('[CAT-6][TEN-5] a late line is linked only to a listing of its own channel account', async () => {
    const w = await world();
    const sku = await lateItem(w);
    const other = randomUUID();
    await withTenantTransaction(db, w.ctx, (trx) =>
      trx
        .insertInto('app.channel_accounts')
        .values({
          id: other,
          workspace_id: w.ctx.workspaceId,
          company_id: w.company,
          provider: 'ebay',
          display_name: 'other',
        })
        .execute(),
    );
    const o = lateOrder();
    await ingest.apply(w.ctx, w.account, [o]);
    const listingId = (await discover(w, 'LATE-ITEM', other)).autoMapped[0]?.listingId ?? '';
    expect(await mapped(w, { listingId, masterSkuId: sku })).toEqual({ filled: 0 });
    expect(await orderRow(w, o.externalId)).toMatchObject({ unmapped: true });
    expect(await level(w, sku)).toEqual({ on_hand: '10', reserved: '0' });
  });

  it('[INV-6][CAT-6] a back-fill that takes available below 0 flags the line and the order, and raises Oversold', async () => {
    const w = await world();
    const sku = await lateItem(w);
    const first = lateOrder({ placedAt: new Date('2026-11-10T07:00:00Z') }, 8);
    const second = lateOrder({ placedAt: new Date('2026-11-10T08:00:00Z') }, 5);
    const shipped = lateOrder({ placedAt: new Date('2026-11-10T06:00:00Z') }, 1);
    // Stored newest first: the earliest placed order still gets the stock.
    await ingest.apply(w.ctx, w.account, [second, first, shippedOn(shipped)]);
    oversold.length = 0;
    const listingId = (await discover(w)).autoMapped[0]?.listingId ?? '';
    await mapped(w, { listingId, masterSkuId: sku });
    await mapped(w, { listingId, masterSkuId: sku });
    expect(await level(w, sku)).toEqual({ on_hand: '9', reserved: '13' });
    const flags = async (o: IncomingOrder) => {
      const row = await orderRow(w, o.externalId);
      const [line] = await q<{ id: string; oversold: boolean }>(
        w,
        sql`SELECT id, oversold FROM app.order_lines WHERE order_id = ${String(row?.id)}::uuid`,
      );
      return { order: row?.oversold, line: line?.oversold, id: line?.id };
    };
    expect(await flags(first)).toMatchObject({ order: false, line: false });
    expect(await flags(shipped)).toMatchObject({ order: false, line: false });
    const hit = await flags(second);
    expect(hit).toMatchObject({ order: true, line: true });
    expect(oversold).toEqual([hit.id]);
  });

  it('[CAT-6][VAT-2] mapping links only the lines of its own SKU', async () => {
    const w = await world();
    const sku = await lateItem(w);
    const line = (lineId: string, code: string) => ({
      lineId,
      sku: code,
      quantity: 1,
      title: null,
      linePrice: p(1200),
    });
    const o = order({
      lines: [line('L1', 'LATE-ITEM'), line('L2', 'OTHER-LATE')],
      shipping: p(0),
    });
    await ingest.apply(w.ctx, w.account, [o]);
    const listingId = (await discover(w)).autoMapped[0]?.listingId ?? '';
    expect(await mapped(w, { listingId, masterSkuId: sku })).toEqual({ filled: 1 });
    const lines = await q<{ listing_id: string | null; vat_type: string | null }>(
      w,
      sql`SELECT l.listing_id, l.vat_type FROM app.order_lines l
            JOIN app.orders o ON o.workspace_id = l.workspace_id AND o.id = l.order_id
           WHERE o.external_order_id = ${o.externalId} ORDER BY l.line_no`,
    );
    expect(lines).toEqual([
      { listing_id: listingId, vat_type: 'zero' },
      { listing_id: null, vat_type: null },
    ]);
    expect(await orderRow(w, o.externalId)).toMatchObject({ unmapped: true });
    expect(await level(w, sku)).toEqual({ on_hand: '10', reserved: '1' });
  });

  it('[CAT-6][VAT-2] the snapshot step links late lines by itself, and marks an FBA listing as such', async () => {
    const w = await world();
    const sku = await lateItem(w);
    const o = lateOrder();
    await ingest.apply(w.ctx, w.account, [o]);
    const listingId = (await discover(w)).autoMapped[0]?.listingId ?? '';
    await q(
      w,
      sql<object>`UPDATE app.listings SET fulfilment = 'fba' WHERE id = ${listingId}::uuid`,
    );
    expect(await ingest.fillSnapshots(w.ctx, listingId)).toEqual({ filled: 1 });
    const [line] = await q<{ fba: boolean; master_sku_id: string }>(
      w,
      sql`SELECT l.fba, l.master_sku_id FROM app.order_lines l WHERE l.listing_id = ${listingId}::uuid`,
    );
    expect(line).toEqual({ fba: true, master_sku_id: sku });
    expect(await orderRow(w, o.externalId)).toMatchObject({ fba: true });
  });

  // ---- INV-9 (F-M10-end-23, ADR-082 3): an FBA line moves no stock at all ------------------------

  /** What an FBA sale must leave alone: the stock row, its movements and the Oversold flag. */
  const untouched = async (w: World, sku: string, externalId: string) => {
    const row = await orderRow(w, externalId);
    expect(await movements(w, row?.id)).toEqual([]);
    expect(await level(w, sku)).toEqual({ on_hand: '10', reserved: '0' });
    expect(row).toMatchObject({ fba: true, oversold: false });
    return row;
  };
  const fulfilment = (w: World, listingId: string, value: 'fba' | 'mfn') =>
    q(w, sql<object>`UPDATE app.listings SET fulfilment = ${value} WHERE id = ${listingId}::uuid`);

  it('[INV-9][INV-3][INV-6] an FBA order moves no stock: placed, dispatched, cancelled, or first seen shipped', async () => {
    const w = await world();
    oversold.length = 0;
    const lines = [line('L1', 'STD-1', 50, 60000n)];
    // 50 units against 10 on hand: a merchant order would be Oversold.
    const placed = order({ fba: true, lines });
    await ingest.apply(w.ctx, w.account, [placed]);
    await untouched(w, w.std, placed.externalId);
    await ingest.apply(w.ctx, w.account, [shippedOn(placed)]);
    const row = await untouched(w, w.std, placed.externalId);
    expect(row).toMatchObject({ status: 'dispatched' });
    const cancelled = order({ fba: true, lines });
    await ingest.apply(w.ctx, w.account, [cancelled]);
    await ingest.apply(w.ctx, w.account, [
      { ...cancelled, state: 'cancelled', updatedAt: new Date('2026-11-10T10:00:00Z') },
    ]);
    await untouched(w, w.std, cancelled.externalId);
    const shipped = shippedOn(order({ fba: true, lines }));
    await ingest.apply(w.ctx, w.account, [shipped]);
    await untouched(w, w.std, shipped.externalId);
    expect(oversold).toEqual([]);
  });

  it('[INV-9][VAT-3] an FBA order keeps its VAT, cost snapshot and refunds like any other', async () => {
    const w = await world();
    const o = order({ fba: true });
    const twin = order();
    await ingest.apply(w.ctx, w.account, [o, twin]);
    const refund = {
      refunds: [
        {
          refundId: 'R1',
          refundedAt: new Date('2026-11-12T09:00:00Z'),
          amount: p(1200),
          lines: [{ lineId: 'L1', quantity: 1, amount: p(1200) }],
        },
      ],
    };
    await ingest.apply(w.ctx, w.account, [
      { ...shippedOn(o), ...refund },
      { ...shippedOn(twin), ...refund },
    ]);
    const of = async (x: IncomingOrder) => {
      const id = (await orderRow(w, x.externalId))?.id;
      const snapshots = await q<object>(
        w,
        sql`SELECT line_no, vat_type, vat_rate_bp, vat_pence, cogs_pence, master_sku_id
              FROM app.order_lines WHERE order_id = ${String(id)}::uuid ORDER BY line_no`,
      );
      return { snapshots, totals: await totals(w, id) };
    };
    expect(await of(o)).toEqual(await of(twin));
    expect((await of(o)).totals.length).toBeGreaterThan(0);
  });

  it('[INV-9][CAT-6] an FBA order on an unmapped listing is never back-filled, before or after it ships', async () => {
    const w = await world();
    const sku = await lateItem(w);
    const waiting = lateOrder({ fba: true }, 2);
    const gone = shippedOn(lateOrder({ fba: true }, 2));
    await ingest.apply(w.ctx, w.account, [waiting, gone]);
    // Discovery has not seen the listing as FBA: the order's own word is enough.
    const listingId = (await discover(w)).autoMapped[0]?.listingId ?? '';
    expect(await mapped(w, { listingId, masterSkuId: sku })).toEqual({ filled: 2 });
    for (const o of [waiting, gone]) {
      const row = await untouched(w, sku, o.externalId);
      expect(row).toMatchObject({ unmapped: false });
    }
    await ingest.apply(w.ctx, w.account, [shippedOn(waiting)]);
    await untouched(w, sku, waiting.externalId);
  });

  it('[INV-9] when the channel does not say, the listing decides, at ingest and on back-fill', async () => {
    const w = await world();
    await fulfilment(w, w.listings.std, 'fba');
    const o = order({ lines: [line('L1', 'STD-1', 1, 1200n)] });
    await ingest.apply(w.ctx, w.account, [o]);
    await ingest.apply(w.ctx, w.account, [shippedOn(o)]);
    await untouched(w, w.std, o.externalId);
    const sku = await lateItem(w);
    const late = lateOrder();
    await ingest.apply(w.ctx, w.account, [late]);
    const listingId = (await discover(w)).autoMapped[0]?.listingId ?? '';
    await fulfilment(w, listingId, 'fba');
    await mapped(w, { listingId, masterSkuId: sku });
    await untouched(w, sku, late.externalId);
  });

  it('[INV-9][INV-3] a merchant order moves stock even when discovery last saw its listing as FBA', async () => {
    const w = await world();
    await fulfilment(w, w.listings.std, 'fba');
    const o = order({ fba: false, lines: [line('L1', 'STD-1', 2, 2400n)] });
    await ingest.apply(w.ctx, w.account, [o]);
    expect(await orderRow(w, o.externalId)).toMatchObject({ fba: false });
    expect(await level(w, w.std)).toEqual({ on_hand: '10', reserved: '2' });
    const sku = await lateItem(w);
    const late = lateOrder({ fba: false });
    await ingest.apply(w.ctx, w.account, [late]);
    const listingId = (await discover(w)).autoMapped[0]?.listingId ?? '';
    await fulfilment(w, listingId, 'fba');
    await mapped(w, { listingId, masterSkuId: sku });
    expect(await orderRow(w, late.externalId)).toMatchObject({ fba: false });
    expect(await level(w, sku)).toEqual({ on_hand: '10', reserved: '1' });
  });

  it('[INV-9] a listing switched to FBA later still ships and releases what it had reserved', async () => {
    const w = await world();
    const ships = order({ fba: false, lines: [line('L1', 'STD-1', 1, 1200n)] });
    const cancels = order({ fba: false, lines: [line('L1', 'STD-1', 3, 3600n)] });
    await ingest.apply(w.ctx, w.account, [ships, cancels]);
    expect(await level(w, w.std)).toEqual({ on_hand: '10', reserved: '4' });
    await fulfilment(w, w.listings.std, 'fba');
    await ingest.apply(w.ctx, w.account, [
      shippedOn(ships),
      { ...cancels, state: 'cancelled', updatedAt: new Date('2026-11-10T10:00:00Z') },
    ]);
    expect(await level(w, w.std)).toEqual({ on_hand: '9', reserved: '0' });
  });

  it('[INV-9] an unpaid FBA order whose lines change still moves nothing', async () => {
    const w = await world();
    const o = pending({ fba: true, lines: [line('L1', 'STD-1', 1, 1200n)] });
    await ingest.apply(w.ctx, w.account, [o]);
    await ingest.apply(w.ctx, w.account, [
      next(o, 1, { lines: [line('L1', 'STD-1', 4, 4800n), line('L2', 'ZERO-1', 2, 1200n)] }),
    ]);
    await untouched(w, w.std, o.externalId);
    expect(await level(w, w.zero)).toEqual({ on_hand: '10', reserved: '0' });
  });

  it('[INV-9][INV-3] a returned FBA unit never goes back on the shelf', async () => {
    const w = await world();
    const refund = (o: IncomingOrder): IncomingOrder => ({
      ...shippedOn(o),
      refunds: [
        {
          refundId: 'R1',
          refundedAt: new Date('2026-11-12T09:00:00Z'),
          amount: p(1200),
          lines: [{ lineId: 'L1', quantity: 1, amount: p(1200) }],
        },
      ],
    });
    const back = async (o: IncomingOrder) => {
      await ingest.apply(w.ctx, w.account, [o]);
      await ingest.apply(w.ctx, w.account, [refund(o)]);
      const [rl] = await q<{ id: string }>(
        w,
        sql`SELECT rl.id FROM app.refund_lines rl
              JOIN app.refunds r ON r.workspace_id = rl.workspace_id AND r.id = rl.refund_id
              JOIN app.orders o ON o.workspace_id = r.workspace_id AND o.id = r.order_id
             WHERE o.external_order_id = ${o.externalId}`,
      );
      return stock.returnToStock(w.ctx, {
        refundLineId: rl?.id ?? '',
        listingId: w.listings.std,
        quantity: 1,
      });
    };
    const lines = [line('L1', 'STD-1', 1, 1200n)];
    expect(await back(order({ fba: true, lines }))).toEqual({ applied: false });
    expect(await level(w, w.std)).toEqual({ on_hand: '10', reserved: '0' });
    expect(await back(order({ lines }))).toEqual({ applied: true });
    expect(await level(w, w.std)).toEqual({ on_hand: '10', reserved: '0' });
  });

  // ---- T-0902: "Return to stock" on a refund ----------------------------------------------------

  const refundOf = (
    refundId: string,
    lines: { lineId: string; quantity: number; amount: ReturnType<typeof p> }[] | null,
  ) => ({ refundId, refundedAt: new Date('2026-11-12T09:00:00Z'), amount: p(100), lines });
  const returned = (o: IncomingOrder, ...refunds: IncomingOrder['refunds']): IncomingOrder => ({
    ...shippedOn(o),
    updatedAt: new Date('2026-11-12T09:00:00Z'),
    refunds,
  });
  const tick = async (w: World, o: IncomingOrder, refundId = 'R1') => {
    const [row] = await q<{ order_id: string; id: string }>(
      w,
      sql`SELECT r.order_id, r.id FROM app.refunds r
            JOIN app.orders o ON o.workspace_id = r.workspace_id AND o.id = r.order_id
           WHERE o.external_order_id = ${o.externalId} AND r.external_refund_id = ${refundId}`,
    );
    return new RefundStock(db, stock).returnToStock(
      w.ctx,
      { actor: { kind: 'user', userId: randomUUID() } },
      row?.order_id ?? '',
      row?.id ?? '',
    );
  };
  const ticked = (w: World) =>
    q<{ external_refund_id: string; return_to_stock: boolean }>(
      w,
      sql`SELECT external_refund_id, return_to_stock FROM app.refunds ORDER BY 1`,
    );
  const returnAudit = (w: World) =>
    q<{ after: object }>(
      w,
      sql`SELECT after FROM app.audit_events WHERE action = 'refund.returned_to_stock'`,
    );
  const both = [
    { lineId: 'L1', quantity: 2, amount: p(60) },
    { lineId: 'L2', quantity: 1, amount: p(40) },
  ];
  const twoAndOne = () => [line('L1', 'STD-1', 2, 1200n), line('L2', 'ZERO-1', 1, 600n)];

  it('[INV-3][INV-4] a refund ticked twice, and by two users at once, puts each line back once and tells the other channels', async () => {
    const w = await world();
    const other = randomUUID();
    await withTenantTransaction(db, w.ctx, (trx) =>
      trx
        .insertInto('app.channel_accounts')
        .values({
          id: other,
          workspace_id: w.ctx.workspaceId,
          company_id: w.company,
          provider: 'website',
          display_name: 'shop',
        })
        .execute(),
    );
    await catalogue.upsertDiscovered(
      w.ctx,
      other,
      'website',
      [
        {
          externalSku: 'STD-1',
          externalId: 'shop-1',
          title: null,
          fulfilment: null,
          inventoryApi: null,
          quantity: null,
        },
      ],
      clock,
    );
    const shown = async () =>
      (
        await q<{ last_queued_qty: string | null }>(
          w,
          sql`SELECT last_queued_qty FROM app.listings WHERE channel_account_id = ${other}::uuid`,
        )
      )[0]?.last_queued_qty;
    const o = order({ lines: twoAndOne() });
    await ingest.apply(w.ctx, w.account, [o]);
    await ingest.apply(w.ctx, w.account, [returned(o, refundOf('R1', both))]);
    expect(await level(w, w.std)).toEqual({ on_hand: '8', reserved: '0' });
    expect(await shown()).toBe('8');
    // PL-2: what the order cost, less what comes back, in the same rows as the P&L.
    const days = { from: '2026-01-01', to: '2027-12-31' };
    const cost = async () => {
      const page = { offset: 0, limit: 20 };
      const figures = new FinanceFigureRepository(db);
      return (await figures.pnlRows(w.ctx, { ...days, line: 'cogs' }, page)).sum;
    };
    expect(await cost()).toBeGreaterThan(0n);

    const atOnce = await Promise.all([tick(w, o), tick(w, o)]);
    expect(atOnce.map((x) => x.moved).sort()).toEqual([false, true]);
    expect(await tick(w, o)).toEqual({ moved: false });
    expect(await level(w, w.std)).toEqual({ on_hand: '10', reserved: '0' });
    expect(await level(w, w.zero)).toEqual({ on_hand: '10', reserved: '0' });
    expect(await shown()).toBe('10');
    expect(await cost()).toBe(0n);
    // The day is on the refund itself: the P&L outlives the stock movements (3 years).
    const [kept] = await q<{ today: boolean }>(
      w,
      sql`SELECT returned_to_stock_on = (now() AT TIME ZONE 'Europe/London')::date AS today
            FROM app.refunds WHERE external_refund_id = 'R1'`,
    );
    expect(kept?.today).toBe(true);
    expect(await ticked(w)).toEqual([{ external_refund_id: 'R1', return_to_stock: true }]);
    expect((await returnAudit(w)).map((x) => x.after)).toEqual([
      { order_id: expect.any(String) as string, units: 3 },
    ]);
  });

  it('[INV-3][INV-9] refuses an FBA line, an order not dispatched, a refund without lines, a listing without a SKU and more than was sold: nothing moves', async () => {
    const w = await world();
    const refuse = async (o: IncomingOrder, code: string, refundId = 'R1') => {
      await expect(tick(w, o, refundId), code).rejects.toMatchObject({ code });
    };
    const store = async (o: IncomingOrder, shipped: IncomingOrder) => {
      await ingest.apply(w.ctx, w.account, [o]);
      await ingest.apply(w.ctx, w.account, [shipped]);
    };
    const one = [{ lineId: 'L1', quantity: 1, amount: p(100) }];
    const lines = [line('L1', 'STD-1', 1, 1200n)];

    const fba = order({ fba: true, lines });
    await store(fba, returned(fba, refundOf('R1', one)));
    await refuse(fba, 'fba');

    const open = order({ lines });
    await store(open, {
      ...open,
      updatedAt: new Date('2026-11-12T09:00:00Z'),
      refunds: [refundOf('R1', one)],
    });
    await refuse(open, 'not_dispatched');

    const amountOnly = order({ lines });
    await store(
      amountOnly,
      returned(
        amountOnly,
        refundOf('R1', null),
        refundOf('R2', [{ lineId: 'L1', quantity: 0, amount: p(100) }]),
      ),
    );
    await refuse(amountOnly, 'no_lines');
    await refuse(amountOnly, 'no_lines', 'R2');

    const mixed = order({ lines: [...lines, line('L2', 'NEW-ITEM', 1, 600n)] });
    await store(
      mixed,
      returned(
        mixed,
        refundOf(
          'R1',
          both.map((l) => ({ ...l, quantity: 1 })),
        ),
      ),
    );
    await refuse(mixed, 'unmapped');

    // Two refunds of a one-unit line: money came back twice, the goods once.
    const twice = order({ lines });
    await store(twice, returned(twice, refundOf('R1', one), refundOf('R2', one)));
    const before = await level(w, w.std);
    expect(await tick(w, twice)).toEqual({ moved: true });
    await refuse(twice, 'more_than_sold', 'R2');

    expect(Number((await level(w, w.std))?.on_hand)).toBe(Number(before?.on_hand) + 1);
    expect(await returnAudit(w)).toHaveLength(1);
    expect((await ticked(w)).filter((r) => r.return_to_stock)).toHaveLength(1);
    await expect(
      new RefundStock(db, stock).returnToStock(
        w.ctx,
        { actor: { kind: 'user', userId: randomUUID() } },
        randomUUID(),
        randomUUID(),
      ),
    ).rejects.toMatchObject({ code: 'not_found' });
  });

  it('[INV-3][CAT-5] goods come back to the SKU they left from, also when the listing sells another one now', async () => {
    const w = await world();
    const o = order({ lines: [line('L1', 'STD-1', 2, 1200n)] });
    await ingest.apply(w.ctx, w.account, [o]);
    await ingest.apply(w.ctx, w.account, [
      returned(o, refundOf('R1', [{ lineId: 'L1', quantity: 1, amount: p(100) }])),
    ]);
    await catalogue.unmapListing(w.ctx, w.listings.std, clock);
    await catalogue.mapListing(w.ctx, w.listings.std, w.zero, 'manual', null, clock);
    expect(await tick(w, o)).toEqual({ moved: true });
    expect(await level(w, w.std)).toEqual({ on_hand: '9', reserved: '0' });
    expect(await level(w, w.zero)).toEqual({ on_hand: '10', reserved: '0' });
  });

  it('[INV-3] a label voided after its goods were put back gives back only the rest', async () => {
    const w = await world();
    const o = order({ lines: [line('L1', 'STD-1', 2, 1200n)] });
    await ingest.apply(w.ctx, w.account, [o]);
    await ingest.apply(w.ctx, w.account, [
      returned(o, refundOf('R1', [{ lineId: 'L1', quantity: 1, amount: p(100) }])),
    ]);
    expect(await level(w, w.std)).toMatchObject({ on_hand: '8' });
    await tick(w, o);
    expect(await level(w, w.std)).toMatchObject({ on_hand: '9' });
    const { rows } = await withTenantTransaction(db, w.ctx, (trx) =>
      sql<{ id: string }>`
        SELECT l.id FROM app.order_lines l JOIN app.orders o ON o.id = l.order_id
         WHERE o.external_order_id = ${o.externalId}`.execute(trx),
    );
    const move = { orderLineId: rows[0]?.id ?? '', listingId: w.listings.std, quantity: 2 };
    const voided = { ...move, shipmentId: randomUUID() };
    expect(await stock.reverseDispatch(w.ctx, voided)).toEqual({ applied: true });
    // Two had left: one is back by the refund, one by the void.
    expect(await level(w, w.std)).toMatchObject({ on_hand: '10' });
    expect(await stock.reverseDispatch(w.ctx, voided)).toEqual({ applied: false });
    // Labelled again: the units leave again, and that label's void gives them all back.
    await stock.dispatch(w.ctx, move);
    expect(await level(w, w.std)).toMatchObject({ on_hand: '8' });
    await stock.reverseDispatch(w.ctx, { ...move, shipmentId: randomUUID() });
    expect(await level(w, w.std)).toMatchObject({ on_hand: '10' });
  });

  it('[INV-6][CAT-6] an order that has already shipped is never flagged Oversold by the back-fill', async () => {
    const w = await world();
    const sku = await lateItem(w, 'zero', 1);
    const o = lateOrder({}, 5);
    await ingest.apply(w.ctx, w.account, [shippedOn(o)]);
    oversold.length = 0;
    const listingId = (await discover(w)).autoMapped[0]?.listingId ?? '';
    await mapped(w, { listingId, masterSkuId: sku });
    expect(await level(w, sku)).toEqual({ on_hand: '-4', reserved: '0' });
    expect(await orderRow(w, o.externalId)).toMatchObject({ oversold: false });
    expect(oversold).toEqual([]);
  });

  it('[CAT-6][TEN-5] a page of one account reports only that account’s late lines', async () => {
    const w = await world();
    await lateItem(w);
    const other = randomUUID();
    await withTenantTransaction(db, w.ctx, (trx) =>
      trx
        .insertInto('app.channel_accounts')
        .values({
          id: other,
          workspace_id: w.ctx.workspaceId,
          company_id: w.company,
          provider: 'ebay',
          display_name: 'other',
        })
        .execute(),
    );
    await ingest.apply(w.ctx, w.account, [lateOrder()]);
    await discover(w);
    late.length = 0;
    await ingest.apply(w.ctx, other, [order()]);
    expect(late).toEqual([]);
    expect(await ingest.reportLateMapped(w.ctx, w.account)).toBe(1);
  });

  it('[CAT-6][INV-4] mapping locks stock before the listing, so a sale of the SKU cannot deadlock with it', async () => {
    const w = await world();
    const sku = await lateItem(w);
    await ingest.apply(w.ctx, w.account, [lateOrder()]);
    const listingId = (await discover(w)).autoMapped[0]?.listingId ?? '';
    let job: Promise<unknown> = Promise.resolve();
    // A sale in progress: it holds the stock row and then locks the SKU's listings.
    await withTenantTransaction(db, w.ctx, async (trx) => {
      await sql`SELECT 1 FROM app.stock_levels WHERE master_sku_id = ${sku}::uuid FOR UPDATE`.execute(
        trx,
      );
      job = mapped(w, { listingId, masterSkuId: sku });
      await new Promise((r) => setTimeout(r, 300));
      await sql`SELECT 1 FROM app.listings WHERE id = ${listingId}::uuid FOR UPDATE NOWAIT`.execute(
        trx,
      );
    });
    expect(await job).toEqual({ filled: 1 });
  });

  it('[CAT-6][INV-4] mapping never waits for an order that shipped before', async () => {
    const w = await world();
    const sku = await lateItem(w);
    const o = lateOrder();
    await ingest.apply(w.ctx, w.account, [shippedOn(o)]);
    const listingId = (await discover(w)).autoMapped[0]?.listingId ?? '';
    await mapped(w, { listingId, masterSkuId: sku });
    await withTenantTransaction(db, w.ctx, async (trx) => {
      await sql`SELECT 1 FROM app.orders WHERE external_order_id = ${o.externalId} FOR UPDATE`.execute(
        trx,
      );
      const done = mapped(w, { listingId, masterSkuId: sku }).then(() => 'done');
      const late = new Promise<string>((r) => setTimeout(r, 3000, 'waited'));
      expect(await Promise.race([done, late])).toBe('done');
    });
  });

  it('[CAT-6][INV-3] a dispatch stored while the listing is being mapped is not lost', async () => {
    const w = await world();
    const o = order({
      lines: [{ lineId: 'L1', sku: 'NEW-ITEM', quantity: 2, title: null, linePrice: p(1200) }],
      shipping: p(0),
    });
    await ingest.apply(w.ctx, w.account, [o]);
    await catalogue.mapListing(w.ctx, w.listings.unmapped, w.zero, 'manual', null, clock);
    const tenancy = new Tenancy(db);
    let release: () => void = () => undefined;
    const gate = new Promise<void>((r) => (release = r));
    let stored: () => void = () => undefined;
    const isStored = new Promise<void>((r) => (stored = r));
    // The sync job's transaction, held open after it stored the dispatch. The line is linked to a
    // listing that this transaction may still see as unmapped, so it ships nothing itself.
    const unlinked = sql`UPDATE app.order_lines SET listing_id = NULL`;
    await withTenantTransaction(db, w.ctx, (trx) => unlinked.execute(trx));
    const sync = tenancy.runWorkspace({ workspaceId: w.ctx.workspaceId }, async (ctx) => {
      await ingest.apply(ctx, w.account, [shippedOn(o)]);
      stored();
      await gate;
    });
    await isStored;
    const job = mapped(w, { listingId: w.listings.unmapped, masterSkuId: w.zero });
    await new Promise((r) => setTimeout(r, 300));
    release();
    await sync;
    expect(await job).toEqual({ filled: 1 });
    expect(await level(w, w.zero)).toEqual({ on_hand: '8', reserved: '0' });
  });

  it('[INV-3][CAT-6] a line dispatched between its mapping and the event holds nothing reserved', async () => {
    const w = await world();
    const o = order({
      lines: [{ lineId: 'L1', sku: 'NEW-ITEM', quantity: 2, title: null, linePrice: p(1200) }],
      shipping: p(0),
    });
    await ingest.apply(w.ctx, w.account, [o]);
    await catalogue.mapListing(w.ctx, w.listings.unmapped, w.zero, 'manual', null, clock);
    // The listing is mapped, its event has not run yet: the dispatch moves the stock itself.
    await ingest.apply(w.ctx, w.account, [shippedOn(o)]);
    expect(await level(w, w.zero)).toEqual({ on_hand: '8', reserved: '0' });
    const change = { listingId: w.listings.unmapped, masterSkuId: w.zero };
    expect(await mapped(w, change)).toEqual({ filled: 1 });
    expect(await mapped(w, change)).toEqual({ filled: 0 });
    expect(await level(w, w.zero)).toEqual({ on_hand: '8', reserved: '0' });
  });

  it('[INV-3][CAT-6] a dispatch of a linked line, stored while its listing is mapped, is not lost', async () => {
    const w = await world();
    const o = order({
      lines: [{ lineId: 'L1', sku: 'NEW-ITEM', quantity: 2, title: null, linePrice: p(1200) }],
      shipping: p(0),
    });
    await ingest.apply(w.ctx, w.account, [o]);
    let release: () => void = () => undefined;
    const gate = new Promise<void>((r) => (release = r));
    let stored: () => void = () => undefined;
    const isStored = new Promise<void>((r) => (stored = r));
    // The sync job stores the dispatch while the listing is still unmapped, and is held open.
    const sync = new Tenancy(db).runWorkspace({ workspaceId: w.ctx.workspaceId }, async (ctx) => {
      await ingest.apply(ctx, w.account, [shippedOn(o)]);
      stored();
      await gate;
    });
    await isStored;
    await catalogue.mapListing(w.ctx, w.listings.unmapped, w.zero, 'manual', null, clock);
    const job = mapped(w, { listingId: w.listings.unmapped, masterSkuId: w.zero });
    await new Promise((r) => setTimeout(r, 300));
    release();
    await sync;
    expect(await job).toEqual({ filled: 1 });
    expect(await level(w, w.zero)).toEqual({ on_hand: '8', reserved: '0' });
  });

  // ---- F-M10-end-10 and -20: one lock order ------------------------------------------------------

  /** The mapping event as the worker runs it: both listeners in one transaction. */
  const eventTx = (w: World, change: { listingId: string; masterSkuId: string }) =>
    new Tenancy(db).runWorkspace({ workspaceId: w.ctx.workspaceId }, async (ctx) => {
      await stock.onListingMapped(ctx, { ...change, previousMasterSkuId: null });
      return ingest.fillSnapshots(ctx, change.listingId);
    });
  /** One page, in a transaction of its own, as the worker stores it. */
  const pageTx = (w: World, account: string, orders: IncomingOrder[]) =>
    new Tenancy(db).runWorkspace({ workspaceId: w.ctx.workspaceId }, (ctx) =>
      ingest.apply(ctx, account, orders),
    );
  const failures = async (runs: Promise<unknown>[]) =>
    (await Promise.allSettled(runs)).flatMap((r) =>
      r.status === 'rejected' ? [(r.reason as { code?: string }).code ?? String(r.reason)] : [],
    );
  const newItem = (over: Partial<IncomingOrder> = {}) =>
    order({
      lines: [{ lineId: 'L1', sku: 'NEW-ITEM', quantity: 1, title: null, linePrice: p(1200) }],
      shipping: p(0),
      ...over,
    });
  /** `orders`, stored, sorted by the id db-main gave them. */
  const byId = async (w: World, orders: IncomingOrder[]) => {
    await ingest.apply(w.ctx, w.account, orders);
    const ids = new Map<string, string>();
    for (const o of orders) ids.set(o.externalId, String((await orderRow(w, o.externalId))?.id));
    return [...orders].sort((a, b) =>
      (ids.get(a.externalId) ?? '') < (ids.get(b.externalId) ?? '') ? -1 : 1,
    );
  };

  it('[INV-4][CAT-6] a mapping event and a page never deadlock: four open orders in falling id order', async () => {
    const seen: string[] = [];
    for (let run = 0; run < 8; run += 1) {
      const w = await world();
      const open = await byId(
        w,
        Array.from({ length: 4 }, () => newItem()),
      );
      await catalogue.mapListing(w.ctx, w.listings.unmapped, w.zero, 'manual', null, clock);
      const change = { listingId: w.listings.unmapped, masterSkuId: w.zero };
      seen.push(
        ...(await failures([
          pageTx(w, w.account, [...open].reverse().map(shippedOn)),
          eventTx(w, change),
        ])),
      );
      expect(await level(w, w.zero)).toEqual({ on_hand: '6', reserved: '0' });
    }
    expect(seen).toEqual([]);
  });

  it('[INV-4][CAT-6] a mapping event and a page never deadlock: a new sale, then four open orders in rising id order', async () => {
    const seen: string[] = [];
    for (let run = 0; run < 8; run += 1) {
      const w = await world();
      const open = await byId(
        w,
        Array.from({ length: 4 }, () => newItem()),
      );
      await catalogue.mapListing(w.ctx, w.listings.unmapped, w.zero, 'manual', null, clock);
      const change = { listingId: w.listings.unmapped, masterSkuId: w.zero };
      seen.push(
        ...(await failures([
          pageTx(w, w.account, [newItem(), ...open.map(shippedOn)]),
          eventTx(w, change),
        ])),
      );
      expect(await level(w, w.zero)).toEqual({ on_hand: '6', reserved: '1' });
    }
    expect(seen).toEqual([]);
  });

  it('[INV-4][CAT-6] a mapping event and a page never deadlock: five new sales', async () => {
    const seen: string[] = [];
    for (let run = 0; run < 12; run += 1) {
      const w = await world();
      await ingest.apply(w.ctx, w.account, [newItem()]);
      await catalogue.mapListing(w.ctx, w.listings.unmapped, w.zero, 'manual', null, clock);
      const change = { listingId: w.listings.unmapped, masterSkuId: w.zero };
      seen.push(
        ...(await failures([
          pageTx(
            w,
            w.account,
            Array.from({ length: 5 }, () => newItem()),
          ),
          eventTx(w, change),
        ])),
      );
      // A line stored while the event ran is reported by the next page, and then moves too.
      await eventTx(w, change);
      expect(await level(w, w.zero)).toEqual({ on_hand: '10', reserved: '6' });
    }
    expect(seen).toEqual([]);
  });

  it('[INV-4][CAT-6] a mapping event and a page never deadlock: shipped orders that were never priced', async () => {
    const seen: string[] = [];
    for (let run = 0; run < 8; run += 1) {
      const w = await world();
      const all = await byId(
        w,
        Array.from({ length: 6 }, () => newItem()),
      );
      // Every other one shipped before the mapping; a page touches them all again, falling.
      await ingest.apply(w.ctx, w.account, all.filter((_, i) => i % 2 === 0).map(shippedOn));
      await catalogue.mapListing(w.ctx, w.listings.unmapped, w.zero, 'manual', null, clock);
      const change = { listingId: w.listings.unmapped, masterSkuId: w.zero };
      const later = (o: IncomingOrder): IncomingOrder => ({
        ...o,
        updatedAt: new Date('2026-11-12T09:00:00Z'),
      });
      seen.push(
        ...(await failures([
          pageTx(
            w,
            w.account,
            [...all].reverse().map((o) => later(shippedOn(o))),
          ),
          eventTx(w, change),
        ])),
      );
    }
    expect(seen).toEqual([]);
  });

  it('[INV-4][CAP-5] two accounts that sell the same SKUs in opposite order never deadlock', async () => {
    const seen: string[] = [];
    for (let run = 0; run < 8; run += 1) {
      const w = await world();
      const other = randomUUID();
      await withTenantTransaction(db, w.ctx, async (trx) => {
        await trx
          .insertInto('app.channel_accounts')
          .values({
            id: other,
            workspace_id: w.ctx.workspaceId,
            company_id: w.company,
            provider: 'website',
            display_name: 'site',
          })
          .execute();
        await sql`UPDATE app.channel_accounts SET created_at = '2026-11-01T00:00:00Z'
                   WHERE id = ${other}::uuid`.execute(trx);
      });
      await catalogue.upsertDiscovered(
        w.ctx,
        other,
        'website',
        ['STD-1', 'ZERO-1'].map((code) => ({
          externalSku: code,
          externalId: `${code}-w`,
          title: null,
          fulfilment: null,
          inventoryApi: null,
          quantity: null,
        })),
        clock,
      );
      const sale = (sku: string) =>
        order({
          lines: [{ lineId: 'L1', sku, quantity: 1, title: null, linePrice: p(1200) }],
        });
      seen.push(
        ...(await failures([
          pageTx(w, w.account, [sale('STD-1'), sale('STD-1'), sale('ZERO-1')]),
          pageTx(w, other, [sale('ZERO-1'), sale('ZERO-1'), sale('STD-1')]),
        ])),
      );
      expect(await level(w, w.std)).toEqual({ on_hand: '10', reserved: '3' });
      expect(await level(w, w.zero)).toEqual({ on_hand: '10', reserved: '3' });
    }
    expect(seen).toEqual([]);
  });

  it('[INV-4][CAP-5] a page that moves no stock never makes a stock movement wait', async () => {
    const w = await world();
    const old = {
      placedAt: new Date('2026-10-20T08:00:00Z'),
      updatedAt: new Date('2026-10-20T09:00:00Z'),
    };
    // History from before the account, and a repeat of an order that is stored already.
    const known = order();
    await ingest.apply(w.ctx, w.account, [known]);
    await new Tenancy(db).runWorkspace({ workspaceId: w.ctx.workspaceId }, async (ctx) => {
      await ingest.apply(ctx, w.account, [order(old), order(old), known]);
      const moved = stock
        .stockIn(w.ctx, w.std, { quantity: 1, clientRef: randomUUID(), userId: null })
        .then(() => 'moved');
      const late = new Promise<string>((r) => setTimeout(r, 3000, 'waited'));
      expect(await Promise.race([moved, late])).toBe('moved');
    });
  });

  it('[CAT-6] a listing matched while an order was being stored is reported by the next page, once per set of lines', async () => {
    const w = await world();
    const sku = await lateItem(w);
    const o = lateOrder();
    await ingest.apply(w.ctx, w.account, [o]);
    // The scan matched it and its event ran before the order was committed: nothing was linked.
    const listingId = (await discover(w)).autoMapped[0]?.listingId ?? '';
    late.length = 0;
    await ingest.apply(w.ctx, w.account, [order()]);
    await ingest.apply(w.ctx, w.account, [order()]);
    expect(late.map((l) => [l.listingId, l.masterSkuId])).toEqual([
      [listingId, sku],
      [listingId, sku],
    ]);
    // The same lines give the same key, so the queue runs the event once; new lines give another.
    expect(new Set(late.map((l) => l.key)).size).toBe(1);
    await mapped(w, { listingId, masterSkuId: sku });
    late.length = 0;
    await ingest.apply(w.ctx, w.account, [order()]);
    expect(late).toEqual([]);
    // A nightly check finds them too, with no new order.
    expect(await ingest.reportLateMapped(w.ctx, w.account)).toBe(0);
  });

  it('[VAT-1][FIN-1] a ledger key taken by a different amount is an error, never a silent skip', async () => {
    const w = await world();
    const unpaid = order({ state: 'pending_payment', paidAt: null });
    await ingest.apply(w.ctx, w.account, [unpaid]);
    const id = String((await orderRow(w, unpaid.externalId))?.id);
    await q(
      w,
      sql<object>`INSERT INTO app.vat_ledger
          (workspace_id, id, company_id, order_id, entry_key, kind, group_key, vat_type, rate_bp,
           provisional, gross_pence, vat_pence, net_pence, tax_point_date, period_date, created_at)
        VALUES (${w.ctx.workspaceId}::uuid, ${randomUUID()}::uuid, ${w.company}::uuid,
                ${id}::uuid, ${`sale:${id}:rate:2000`}, 'sale', 'rate:2000', 'standard', 2000,
                false, 1, 0, 1, '2026-11-10', '2026-11-10', now())`,
    );
    const paid = {
      ...unpaid,
      state: 'awaiting_dispatch' as const,
      paidAt: new Date('2026-11-10T10:00:00Z'),
      updatedAt: new Date('2026-11-10T10:00:00Z'),
    };
    await expect(ingest.apply(w.ctx, w.account, [paid])).rejects.toThrow(/ledger/);
  });

  it('[FIN-1][VAT-3] an order whose pence differ from the channel total is reported once; a matching one is not', async () => {
    const w = await world();
    const same = order({ channelTotal: p(2100) });
    const differs = order({ channelTotal: p(2000) });
    const unknown = order();
    await ingest.apply(w.ctx, w.account, [same, differs, unknown]);
    await ingest.apply(w.ctx, w.account, [differs]);
    const ids: string[] = [];
    for (const o of [same, differs, unknown]) {
      ids.push(String((await orderRow(w, o.externalId))?.id));
    }
    expect(calls.filter((c) => c.op === 'total' && ids.includes(c.orderId))).toEqual([
      { op: 'total', orderId: ids[1], detail: w.account },
    ]);
  });

  it('[DEL-1] an order first stored already shipped moves its record expiry at once', async () => {
    const w = await world();
    const bare = order({ state: 'dispatched' });
    const delivered = order({ state: 'delivered', deliveredAt: new Date('2026-11-10T09:00:00Z') });
    const noRecord = order({ state: 'dispatched', pii: { kind: 'none' } });
    const waiting = order();
    await ingest.apply(w.ctx, w.account, [bare, delivered, noRecord, waiting]);
    const details = async (o: IncomingOrder) => {
      const id = String((await orderRow(w, o.externalId))?.id);
      return calls.filter((c) => c.op === 'shorten' && c.orderId === id).map((c) => c.detail);
    };
    expect(await details(bare)).toEqual(['dispatch']);
    expect(await details(delivered)).toEqual(['delivery']);
    expect(await details(noRecord)).toEqual([]);
    expect(await details(waiting)).toEqual([]);
    // No ship date from the channel and no ship-by: a late edit is never taken for the dispatch.
    expect((await orderRow(w, bare.externalId))?.dispatched_at).toEqual(bare.placedAt);
    const by = new Date('2026-11-10T08:30:00Z');
    const early = order({ state: 'dispatched', shipBy: by });
    const late = order({ state: 'dispatched', shipBy: new Date('2026-11-15T08:00:00Z') });
    await ingest.apply(w.ctx, w.account, [early, late]);
    expect((await orderRow(w, early.externalId))?.dispatched_at).toEqual(by);
    expect((await orderRow(w, late.externalId))?.dispatched_at).toEqual(late.updatedAt);
    // Seen waiting before: the update that shows it shipped is the dispatch.
    const shown = new Date('2026-11-12T09:00:00Z');
    await ingest.apply(w.ctx, w.account, [{ ...waiting, state: 'dispatched', updatedAt: shown }]);
    expect((await orderRow(w, waiting.externalId))?.dispatched_at).toEqual(shown);
  });

  it('[CS-5] keeps the delivery window: a later read without one, and an older read, change nothing', async () => {
    const w = await world();
    const day = (d: number) => new Date(Date.UTC(2026, 10, d));
    const o = order({ deliverWindow: { from: day(12), to: day(14) } });
    const kept = async () => {
      const row = await orderRow(w, o.externalId);
      return [row?.deliver_from, row?.deliver_by];
    };
    await ingest.apply(w.ctx, w.account, [o]);
    expect(await kept()).toEqual([day(12), day(14)]);
    const later = order({
      externalId: o.externalId,
      pii: { kind: 'unchanged' },
      updatedAt: new Date('2026-11-11T09:00:00Z'),
    });
    await ingest.apply(w.ctx, w.account, [later]);
    expect(await kept()).toEqual([day(12), day(14)]);
    await ingest.apply(w.ctx, w.account, [
      { ...later, deliverWindow: { from: day(13), to: day(15) } },
    ]);
    expect(await kept()).toEqual([day(13), day(15)]);
    await ingest.apply(w.ctx, w.account, [{ ...o, pii: { kind: 'unchanged' } }]);
    expect(await kept()).toEqual([day(13), day(15)]);
  });

  it('[DEL-1][ORD-6][INV-3] the first real dispatch date replaces a stand-in once, and moves nothing else', async () => {
    const w = await world();
    const o = order();
    await ingest.apply(w.ctx, w.account, [o]);
    const at = (day: number) => new Date(Date.UTC(2026, 10, day, 9));
    const send = (over: Partial<IncomingOrder>) =>
      ingest.apply(w.ctx, w.account, [{ ...o, pii: { kind: 'unchanged' }, ...over }]);
    const state = async () => {
      const row = await orderRow(w, o.externalId);
      return {
        at: row?.dispatched_at,
        estimated: row?.dispatch_estimated,
        shortened: calls
          .filter((c) => c.op === 'shorten' && c.orderId === row?.id)
          .map((c) => c.detail),
      };
    };
    expect(await state()).toEqual({ at: null, estimated: false, shortened: [] });
    await send({ state: 'dispatched', updatedAt: at(14) });
    expect(await state()).toEqual({ at: at(14), estimated: true, shortened: ['dispatch'] });
    const row = await orderRow(w, o.externalId);
    const before = { moves: await movements(w, row?.id), vat: await ledger(w, row?.id) };
    const levels = [await level(w, w.std), await level(w, w.zero)];
    // Another update with no real date changes nothing.
    await send({ state: 'dispatched', updatedAt: at(15) });
    expect(await state()).toEqual({ at: at(14), estimated: true, shortened: ['dispatch'] });
    await send({ state: 'dispatched', updatedAt: at(16), dispatchedAt: at(12) });
    const real = { at: at(12), estimated: false, shortened: ['dispatch', 'dispatch real'] };
    expect(await state()).toEqual(real);
    // A second real date, earlier or later, changes nothing, and neither does a repeat.
    for (const day of [12, 11, 13]) {
      await send({ state: 'dispatched', updatedAt: at(17 + day), dispatchedAt: at(day) });
    }
    expect(await state()).toEqual(real);
    expect(await movements(w, row?.id)).toEqual(before.moves);
    expect(await ledger(w, row?.id)).toEqual(before.vat);
    expect([await level(w, w.std), await level(w, w.zero)]).toEqual(levels);
  });

  it('[DEL-1][EBAY-6] S5 needs-validation 2: eBay’s real ship date, read later, replaces the stand-in once and moves the expiry', async () => {
    const w = await world();
    const o = order();
    await ingest.apply(w.ctx, w.account, [o]);
    const at = (day: number) => new Date(Date.UTC(2026, 10, day, 9));
    await ingest.apply(w.ctx, w.account, [
      { ...o, pii: { kind: 'unchanged' }, state: 'dispatched', updatedAt: at(14) },
    ]);
    const row = await orderRow(w, o.externalId);
    const id = String(row?.id);
    expect(await ingest.estimatedDispatches(w.ctx, w.account, 10, 'turn')).toEqual([
      { orderId: id, externalOrderId: o.externalId },
    ]);
    calls.length = 0;
    expect(await ingest.realDispatch(w.ctx, id, at(12))).toBe(true);
    const after = await orderRow(w, o.externalId);
    expect({ at: after?.dispatched_at, estimated: after?.dispatch_estimated }).toEqual({
      at: at(12),
      estimated: false,
    });
    expect(calls.filter((c) => c.op === 'shorten').map((c) => c.detail)).toEqual(['dispatch real']);
    // Once real, a later read changes nothing, and the order is no longer asked about.
    expect(await ingest.realDispatch(w.ctx, id, at(11))).toBe(false);
    expect((await orderRow(w, o.externalId))?.dispatched_at).toEqual(at(12));
    expect(await ingest.estimatedDispatches(w.ctx, w.account, 10, 'turn')).toEqual([]);
  });

  it('[DEL-1][EBAY-6] review: the ship-date reads rotate, so orders eBay holds no date for never block the rest', async () => {
    const w = await world();
    const ids = new Set<string>();
    for (let i = 0; i < 3; i += 1) {
      const o = order();
      await ingest.apply(w.ctx, w.account, [o]);
      await ingest.apply(w.ctx, w.account, [
        { ...o, pii: { kind: 'unchanged' }, state: 'dispatched', updatedAt: new Date() },
      ]);
    }
    // One a turn: within a day of hourly turns every order is asked about.
    for (let hour = 0; hour < 24; hour += 1) {
      const turn = `2026-12-03T${String(hour).padStart(2, '0')}`;
      for (const d of await ingest.estimatedDispatches(w.ctx, w.account, 1, turn)) {
        ids.add(d.orderId);
      }
    }
    expect(ids.size).toBe(3);
  });

  it('[DEL-1][ORD-6] a stand-in is marked as one, however it was found; a real date never is', async () => {
    const w = await world();
    const day = new Date('2026-11-12T09:00:00Z');
    const marked = async (o: IncomingOrder) => {
      await ingest.apply(w.ctx, w.account, [o]);
      return (await orderRow(w, o.externalId))?.dispatch_estimated;
    };
    expect(await marked(order())).toBe(false);
    expect(await marked(order({ state: 'dispatched' }))).toBe(true);
    expect(await marked(order({ state: 'dispatched', dispatchedAt: day }))).toBe(false);
    // A delivery time says when it arrived, not when it left.
    expect(await marked(order({ state: 'delivered', deliveredAt: day }))).toBe(true);
    expect(await marked(order({ state: 'delivered', deliveredAt: day, dispatchedAt: day }))).toBe(
      false,
    );
    // Seen waiting, then shipped with a real date at once.
    const o = order();
    await ingest.apply(w.ctx, w.account, [o]);
    expect(await marked({ ...o, state: 'dispatched', dispatchedAt: day, updatedAt: day })).toBe(
      false,
    );
  });

  it('[DEL-1] a real dispatch date moves no expiry of a record that is gone, or once delivery is known', async () => {
    const w = await world();
    const day = new Date('2026-11-12T09:00:00Z');
    const later = new Date('2026-11-13T09:00:00Z');
    const shown = { state: 'dispatched' as const, updatedAt: day };
    const gone = order({ state: 'dispatched', pii: { kind: 'refused' } });
    const none = order({ state: 'dispatched', pii: { kind: 'none' } });
    const delivered = order({ state: 'delivered', deliveredAt: day });
    await ingest.apply(w.ctx, w.account, [gone, none, delivered]);
    calls.length = 0;
    await ingest.apply(
      w.ctx,
      w.account,
      [gone, none, delivered].map((o) => ({
        ...o,
        ...shown,
        pii: { kind: 'unchanged' as const },
        updatedAt: later,
        dispatchedAt: day,
      })),
    );
    expect(calls.filter((c) => c.op === 'shorten')).toEqual([]);
    expect((await orderRow(w, gone.externalId))?.dispatched_at).toEqual(day);
  });

  it('[DEL-1] a record that arrives after the order shipped has its expiry moved too', async () => {
    const w = await world();
    const o = order({ state: 'dispatched', pii: { kind: 'none' } });
    await ingest.apply(w.ctx, w.account, [o]);
    const id = String((await orderRow(w, o.externalId))?.id);
    const later = { ...o, updatedAt: new Date('2026-11-12T09:00:00Z') };
    await ingest.apply(w.ctx, w.account, [
      { ...later, pii: { kind: 'stored', piiRef: randomUUID() } },
    ]);
    await ingest.apply(w.ctx, w.account, [{ ...later, pii: { kind: 'unchanged' } }]);
    expect(calls.filter((c) => c.orderId === id).map((c) => c.detail)).toEqual(['dispatch']);
  });

  it('[FIN-1] the amounts an order was stored with never change', async () => {
    const w = await world();
    const o = order();
    await ingest.apply(w.ctx, w.account, [o]);
    for (const column of ['goods_pence', 'discount_pence', 'shipping_pence', 'gross_pence']) {
      await expect(
        q(
          w,
          sql<object>`UPDATE app.orders SET ${sql.ref(column)} = 1
                       WHERE external_order_id = ${o.externalId}`,
        ),
        column,
      ).rejects.toThrow(/never change/);
    }
  });

  // ---- F-M10-end-05 (ADR-081 1 to 3): amounts follow the channel until payment, never after ------

  const pending = (over: Partial<IncomingOrder> = {}): IncomingOrder =>
    order({
      state: 'pending_payment',
      rawStatus: 'NOT_STARTED/PENDING',
      paidAt: null,
      pii: { kind: 'none' },
      lines: [{ lineId: 'L1', sku: 'STD-1', quantity: 1, title: 'Standard', linePrice: p(1200) }],
      shipping: p(600),
      ...over,
    });
  /** The same order, `n` hours later. */
  const next = (o: IncomingOrder, n: number, over: Partial<IncomingOrder> = {}): IncomingOrder => ({
    ...o,
    updatedAt: new Date(o.updatedAt.getTime() + n * 3_600_000),
    ...over,
  });
  const paid = {
    state: 'awaiting_dispatch' as const,
    rawStatus: 'NOT_STARTED/PAID',
    paidAt: new Date('2026-11-10T11:00:00.000Z'),
  };
  const lineRows = (w: World, orderId: unknown, live = true) =>
    q<{
      id: string;
      line_no: string;
      external_line_id: string;
      external_sku: string;
      quantity: string;
      unit_gross_pence: string;
      line_gross_pence: string;
      discount_pence: string;
      shipping_pence: string;
      vat_pence: string;
      vat_type: string | null;
      cogs_pence: string | null;
    }>(
      w,
      sql`SELECT id, line_no, external_line_id, external_sku, quantity, unit_gross_pence,
                 line_gross_pence, discount_pence, shipping_pence, vat_pence, vat_type, cogs_pence
            FROM app.order_lines
           WHERE order_id = ${String(orderId)}::uuid AND (removed_at IS NULL) = ${live}
           ORDER BY line_no`,
    );
  const notices = (orderId: unknown) =>
    calls.filter((c) => c.op === 'total' && c.orderId === orderId).length;
  const line = (
    lineId: string,
    sku: string,
    quantity: number,
    price: bigint,
  ): IncomingOrder['lines'][number] => ({
    lineId,
    sku,
    quantity,
    title: null,
    linePrice: pence(price),
  });

  it('[VAT-3][VAT-6] the update that captures payment sets discount, shipping and gross, then books the VAT', async () => {
    const w = await world();
    const o = pending();
    await ingest.apply(w.ctx, w.account, [o]);
    expect(await orderRow(w, o.externalId)).toMatchObject({
      gross_pence: '1800',
      vat_pence: '300',
    });
    const first = await lineRows(w, (await orderRow(w, o.externalId))?.id);
    await ingest.apply(w.ctx, w.account, [
      next(o, 1, { ...paid, shipping: p(300), discount: p(120) }),
    ]);
    const row = await orderRow(w, o.externalId);
    expect(row).toMatchObject({
      goods_pence: '1200',
      discount_pence: '120',
      shipping_pence: '300',
      gross_pence: '1380',
      vat_pence: '230',
      amounts_differ: [],
    });
    expect(await lineRows(w, row?.id)).toEqual([
      { ...first[0], discount_pence: '120', shipping_pence: '300', vat_pence: '230' },
    ]);
    expect(await totals(w, row?.id)).toEqual([
      { group_key: 'rate:2000', gross: '1380', vat: '230' },
    ]);
  });

  it('[VAT-3][FIN-1] before payment a new price replaces the line price in place; an older or repeated update changes nothing', async () => {
    const w = await world();
    const o = pending({ lines: [line('L1', 'STD-1', 2, 2400n), line('L2', 'ZERO-1', 1, 600n)] });
    await ingest.apply(w.ctx, w.account, [o]);
    const id = (await orderRow(w, o.externalId))?.id;
    const before = await lineRows(w, id);
    const cheaper = next(o, 2, {
      lines: [line('L1', 'STD-1', 2, 1800n), line('L2', 'ZERO-1', 1, 600n)],
    });
    await ingest.apply(w.ctx, w.account, [cheaper]);
    const after = await lineRows(w, id);
    expect(after.map((l) => l.id)).toEqual(before.map((l) => l.id));
    expect(after.map((l) => [l.unit_gross_pence, l.line_gross_pence])).toEqual([
      ['900', '1800'],
      ['600', '600'],
    ]);
    const stored = await orderRow(w, o.externalId);
    // 1800 + 450 of the shipping at 20%; 600 + 150 at 0%.
    expect(stored).toMatchObject({ goods_pence: '2400', gross_pence: '3000', vat_pence: '375' });
    expect(after.map((l) => [l.shipping_pence, l.vat_pence])).toEqual([
      ['450', '375'],
      ['150', '0'],
    ]);
    // Older, and the same time with other amounts.
    await ingest.apply(w.ctx, w.account, [next(o, 1, { shipping: p(0) })]);
    await ingest.apply(w.ctx, w.account, [{ ...cheaper, shipping: p(0) }]);
    expect(await orderRow(w, o.externalId)).toMatchObject({ gross_pence: '3000' });
    expect(await lineRows(w, id)).toEqual(after);
    expect(notices(id)).toBe(0);
    expect(await ledger(w, id)).toEqual([]);
  });

  it('[INV-3][FIN-1] before payment an update that carries no lines keeps the stored lines, their stock and the amounts', async () => {
    const w = await world();
    const o = pending({ lines: [line('L1', 'STD-1', 2, 2400n)] });
    await ingest.apply(w.ctx, w.account, [o]);
    const stored = await orderRow(w, o.externalId);
    const before = await lineRows(w, stored?.id);
    expect(await level(w, w.std)).toEqual({ on_hand: '10', reserved: '2' });
    await ingest.apply(w.ctx, w.account, [next(o, 1, { lines: [] })]);
    expect(await lineRows(w, stored?.id)).toEqual(before);
    expect(await lineRows(w, stored?.id, false)).toEqual([]);
    expect(await level(w, w.std)).toEqual({ on_hand: '10', reserved: '2' });
    expect(await orderRow(w, o.externalId)).toMatchObject({
      goods_pence: stored?.goods_pence,
      gross_pence: stored?.gross_pence,
    });
  });

  it('[INV-3][VAT-3][FIN-1] before payment a changed, dropped or added line closes the old one and takes its own stock', async () => {
    const w = await world();
    const o = pending({ lines: [line('L1', 'STD-1', 1, 1200n), line('L2', 'ZERO-1', 2, 1200n)] });
    await ingest.apply(w.ctx, w.account, [o]);
    const id = (await orderRow(w, o.externalId))?.id;
    const [first, second] = await lineRows(w, id);
    expect(await level(w, w.zero)).toEqual({ on_hand: '10', reserved: '2' });
    await ingest.apply(w.ctx, w.account, [
      next(o, 1, { lines: [line('L1', 'STD-1', 1, 1200n), line('L2', 'ZERO-1', 5, 3000n)] }),
    ]);
    let live = await lineRows(w, id);
    expect(live.map((l) => [l.external_line_id, l.quantity, l.line_no, l.vat_type])).toEqual([
      ['L1', '1', '1', 'standard'],
      ['L2', '5', '3', 'zero'],
    ]);
    expect(live[0]?.id).toBe(first?.id);
    expect((await lineRows(w, id, false)).map((l) => [l.id, l.quantity])).toEqual([
      [second?.id, '2'],
    ]);
    expect(await level(w, w.zero)).toEqual({ on_hand: '10', reserved: '5' });
    // Another SKU under the same line ID, the second line dropped, a third added.
    await ingest.apply(w.ctx, w.account, [
      next(o, 2, { lines: [line('L1', 'ZERO-1', 1, 600n), line('L3', 'STD-1', 3, 3600n)] }),
    ]);
    live = await lineRows(w, id);
    expect(live.map((l) => [l.external_line_id, l.external_sku, l.quantity])).toEqual([
      ['L1', 'ZERO-1', '1'],
      ['L3', 'STD-1', '3'],
    ]);
    expect(await level(w, w.zero)).toEqual({ on_hand: '10', reserved: '1' });
    expect(await level(w, w.std)).toEqual({ on_hand: '10', reserved: '3' });
    expect(await orderRow(w, o.externalId)).toMatchObject({
      goods_pence: '4200',
      gross_pence: '4800',
    });
    // A dropped line that comes back is a new line; then everything ships once.
    await ingest.apply(w.ctx, w.account, [
      next(o, 3, {
        ...paid,
        lines: [line('L1', 'ZERO-1', 1, 600n), line('L2', 'ZERO-1', 2, 1200n)],
      }),
    ]);
    expect((await lineRows(w, id)).map((l) => l.external_line_id)).toEqual(['L1', 'L2']);
    expect(await level(w, w.std)).toEqual({ on_hand: '10', reserved: '0' });
    expect(await level(w, w.zero)).toEqual({ on_hand: '10', reserved: '3' });
    expect(await totals(w, id)).toEqual([{ group_key: 'zero:zero', gross: '2400', vat: '0' }]);
    await ingest.apply(w.ctx, w.account, [
      next(o, 4, { ...paid, state: 'dispatched', lines: [], dispatchedAt: clock }),
    ]);
    expect(await level(w, w.zero)).toEqual({ on_hand: '7', reserved: '0' });
    expect(await level(w, w.std)).toEqual({ on_hand: '10', reserved: '0' });
  });

  it('[VAT-7][AT-6] a line added before payment takes the snapshot of the placed date', async () => {
    const w = await world();
    const o = pending();
    await ingest.apply(w.ctx, w.account, [o]);
    await catalogue.setCogs(w.ctx, w.zero, p(999), '2026-11-11', null, clock);
    const was = clock;
    clock = new Date('2026-11-13T12:00:00.000Z');
    await ingest.apply(w.ctx, w.account, [
      next(o, 30, {
        lines: [line('L1', 'STD-1', 1, 1200n), line('L2', 'ZERO-1', 1, 600n)],
      }),
    ]);
    clock = was;
    const rows = await lineRows(w, (await orderRow(w, o.externalId))?.id);
    expect(rows.map((l) => l.cogs_pence)).toEqual(['400', '200']);
  });

  it('[ORD-1][ORD-2][ORD-6] a closed line is in no total, list, search or detail', async () => {
    const w = await world();
    const o = pending({ lines: [line('L1', 'STD-1', 1, 1200n), line('L2', 'ZERO-1', 2, 1200n)] });
    await ingest.apply(w.ctx, w.account, [o]);
    await ingest.apply(w.ctx, w.account, [next(o, 1, { lines: [line('L1', 'STD-1', 1, 1200n)] })]);
    const reads = new OrderReads(db, { now: () => clock });
    const page = (f: OrderFilter) => reads.list(w.ctx, f, { offset: 0, limit: 10 }, 100);
    const { items } = await page({});
    expect(items.map((r) => [r.skus, r.itemCount, r.grossPence])).toEqual([[['STD-1'], 1, 1800n]]);
    expect((await page({ q: 'ZERO-1' })).items).toEqual([]);
    expect((await page({ q: 'STD-1' })).items).toHaveLength(1);
    const detail = await reads.detail(w.ctx, items[0]?.id ?? '');
    expect(detail?.lines.map((l) => l.sku)).toEqual(['STD-1']);
    expect(detail?.money).toMatchObject({ goodsPence: 1200n, grossPence: 1800n, vatPence: 300n });
    expect(detail?.money.vatGroups.map((g) => g.key)).toEqual(['rate:2000']);
  });

  it('[CAT-6][VAT-2] a closed line is never linked, reported, back-filled or filled', async () => {
    const w = await world();
    const o = pending({
      lines: [line('L1', 'NEW-ITEM', 1, 1200n), line('L2', 'LATER-ITEM', 1, 600n)],
      shipping: p(0),
    });
    await ingest.apply(w.ctx, w.account, [o]);
    const id = (await orderRow(w, o.externalId))?.id;
    expect((await orderRow(w, o.externalId))?.unmapped).toBe(true);
    await ingest.apply(w.ctx, w.account, [next(o, 1, { lines: [line('L3', 'STD-1', 1, 1200n)] })]);
    expect((await orderRow(w, o.externalId))?.unmapped).toBe(false);
    const closed = await lineRows(w, id, false);
    await catalogue.mapListing(w.ctx, w.listings.unmapped, w.zero, 'manual', null, clock);
    late.length = 0;
    expect(await ingest.reportLateMapped(w.ctx, w.account)).toBe(0);
    expect(await mapped(w, { listingId: w.listings.unmapped, masterSkuId: w.zero })).toEqual({
      filled: 0,
    });
    expect(await lineRows(w, id, false)).toEqual(closed);
    expect(await level(w, w.zero)).toEqual({ on_hand: '10', reserved: '0' });
    expect(await ingest.openLines(w.ctx, w.listings.unmapped)).toEqual([]);
  });

  it('[INV-6][ORD-1] the Oversold flag goes when its line is closed, and comes with the new one', async () => {
    const w = await world();
    const o = pending({ lines: [line('L1', 'STD-1', 50, 60000n)] });
    await ingest.apply(w.ctx, w.account, [o]);
    expect((await orderRow(w, o.externalId))?.oversold).toBe(true);
    await ingest.apply(w.ctx, w.account, [next(o, 1, { lines: [line('L1', 'STD-1', 5, 6000n)] })]);
    expect((await orderRow(w, o.externalId))?.oversold).toBe(false);
    await ingest.apply(w.ctx, w.account, [
      next(o, 2, { lines: [line('L1', 'STD-1', 40, 48000n)] }),
    ]);
    expect((await orderRow(w, o.externalId))?.oversold).toBe(true);
    expect(await level(w, w.std)).toEqual({ on_hand: '10', reserved: '40' });
  });

  it('[FIN-1][VAT-6][ORD-6] after payment a different total or line set changes nothing: one mark and one notice', async () => {
    const w = await world();
    const o = pending({ ...paid });
    await ingest.apply(w.ctx, w.account, [o]);
    const frozen = async () => {
      const row = await orderRow(w, o.externalId);
      const moving = ['amounts_differ', 'source_updated_at', 'updated_at'];
      const rest = Object.fromEntries(
        Object.entries(row ?? {}).filter(([k]) => !moving.includes(k)),
      );
      const differ = row?.amounts_differ;
      return {
        differ,
        rest,
        lines: await lineRows(w, row?.id),
        closed: await lineRows(w, row?.id, false),
        vat: await ledger(w, row?.id),
        stock: await level(w, w.std),
      };
    };
    const id = (await orderRow(w, o.externalId))?.id;
    const was = await frozen();
    expect(was.differ).toEqual([]);
    const changes: Partial<IncomingOrder>[] = [
      { shipping: p(500) },
      { discount: p(10) },
      { lines: [line('L1', 'STD-1', 1, 1100n)] },
      { lines: [line('L1', 'STD-1', 2, 1200n)] },
      { lines: [line('L1', 'ZERO-1', 1, 1200n)] },
      { lines: [line('L9', 'STD-1', 1, 1200n)] },
      { lines: [line('L1', 'STD-1', 1, 1200n), line('L2', 'ZERO-1', 1, 0n)] },
      // F-M10-end-25: an update with no lines says nothing about them; its own amounts still count.
      { lines: [], shipping: p(500) },
    ];
    for (const [i, change] of changes.entries()) {
      await ingest.apply(w.ctx, w.account, [next(o, 2 * i + 1, change)]);
      expect(await frozen(), JSON.stringify(Object.keys(change))).toEqual({
        ...was,
        differ: ['late_change'],
      });
      expect(notices(id)).toBe(i + 1);
      // A repeat of the difference is not a second notice; the stored amounts again clear the mark.
      await ingest.apply(w.ctx, w.account, [next(o, 2 * i + 1.5, change)]);
      expect(notices(id)).toBe(i + 1);
      await ingest.apply(w.ctx, w.account, [next(o, 2 * i + 2)]);
      expect((await frozen()).differ).toEqual([]);
    }
    // An older update says nothing about the order now.
    await ingest.apply(w.ctx, w.account, [next(o, 0.5, { shipping: p(1) })]);
    expect((await frozen()).differ).toEqual([]);
    // F-M10-end-25: no lines, and the same amounts: no mark and no notice.
    await ingest.apply(w.ctx, w.account, [next(o, 40, { lines: [] })]);
    expect(await frozen()).toEqual(was);
    expect(notices(id)).toBe(changes.length);
  });

  it('[FIN-1][ORD-6] before payment an update that carries no lines marks nothing; its own amounts apply over the stored lines', async () => {
    const w = await world();
    const o = pending({ lines: [line('L1', 'STD-1', 2, 2400n)] });
    await ingest.apply(w.ctx, w.account, [o]);
    const stored = await orderRow(w, o.externalId);
    const before = await lineRows(w, stored?.id);
    await ingest.apply(w.ctx, w.account, [next(o, 1, { lines: [] })]);
    expect(await orderRow(w, o.externalId)).toMatchObject({
      amounts_differ: [],
      goods_pence: stored?.goods_pence,
      gross_pence: stored?.gross_pence,
    });
    expect(notices(stored?.id)).toBe(0);
    // Before payment its shipping still follows the channel, over the lines already stored.
    await ingest.apply(w.ctx, w.account, [next(o, 2, { lines: [], shipping: p(500) })]);
    expect(await orderRow(w, o.externalId)).toMatchObject({
      amounts_differ: [],
      goods_pence: '2400',
      shipping_pence: '500',
      gross_pence: '2900',
    });
    expect((await lineRows(w, stored?.id)).map((l) => l.id)).toEqual(before.map((l) => l.id));
    expect(notices(stored?.id)).toBe(0);
  });

  it('[FIN-1][VAT-6] an order cancelled unpaid is frozen too', async () => {
    const w = await world();
    const o = pending();
    await ingest.apply(w.ctx, w.account, [o]);
    await ingest.apply(w.ctx, w.account, [next(o, 1, { state: 'cancelled', cancelledAt: clock })]);
    const id = (await orderRow(w, o.externalId))?.id;
    await ingest.apply(w.ctx, w.account, [
      next(o, 2, { state: 'cancelled', lines: [line('L1', 'STD-1', 3, 3600n)] }),
    ]);
    expect(await orderRow(w, o.externalId)).toMatchObject({
      gross_pence: '1800',
      amounts_differ: ['late_change'],
      status: 'cancelled',
    });
    expect((await lineRows(w, id)).map((l) => l.quantity)).toEqual(['1']);
    expect(notices(id)).toBe(1);
    expect(await level(w, w.std)).toEqual({ on_hand: '10', reserved: '0' });
    expect(await ledger(w, id)).toEqual([]);
  });

  it('[INV-3] an update that cancels an unpaid order with other lines leaves no stock reserved', async () => {
    const w = await world();
    const o = pending();
    await ingest.apply(w.ctx, w.account, [o]);
    await ingest.apply(w.ctx, w.account, [
      next(o, 1, {
        state: 'cancelled',
        cancelledAt: clock,
        lines: [line('L1', 'STD-1', 4, 4800n), line('L2', 'ZERO-1', 1, 600n)],
      }),
    ]);
    expect(await level(w, w.std)).toEqual({ on_hand: '10', reserved: '0' });
    expect(await level(w, w.zero)).toEqual({ on_hand: '10', reserved: '0' });
  });

  it('[INV-3][FIN-1] an unpaid order that has shipped keeps its lines: other lines are only marked', async () => {
    const w = await world();
    const o = pending();
    await ingest.apply(w.ctx, w.account, [o]);
    await ingest.apply(w.ctx, w.account, [
      next(o, 1, { state: 'dispatched', dispatchedAt: clock, shipping: p(100) }),
    ]);
    expect(await orderRow(w, o.externalId)).toMatchObject({ gross_pence: '1300' });
    const id = (await orderRow(w, o.externalId))?.id;
    await ingest.apply(w.ctx, w.account, [
      next(o, 2, { state: 'dispatched', lines: [line('L1', 'STD-1', 4, 4800n)] }),
    ]);
    expect(await orderRow(w, o.externalId)).toMatchObject({
      gross_pence: '1300',
      amounts_differ: ['late_change'],
    });
    expect((await lineRows(w, id)).map((l) => l.quantity)).toEqual(['1']);
    expect(await level(w, w.std)).toEqual({ on_hand: '9', reserved: '0' });
    // F-M10-end-27 (F05k): the channel agrees with what is stored again, with nothing to change:
    // the mark clears all the same (ADR-086 4).
    await ingest.apply(w.ctx, w.account, [next(o, 2.5, { state: 'dispatched', shipping: p(100) })]);
    expect(await orderRow(w, o.externalId)).toMatchObject({
      gross_pence: '1300',
      amounts_differ: [],
    });
    await ingest.apply(w.ctx, w.account, [
      next(o, 2.7, { state: 'dispatched', lines: [line('L1', 'STD-1', 4, 4800n)] }),
    ]);
    expect((await orderRow(w, o.externalId))?.amounts_differ).toEqual(['late_change']);
    // A new price is still taken, and the mark goes with it.
    await ingest.apply(w.ctx, w.account, [
      next(o, 3, { state: 'dispatched', lines: [line('L1', 'STD-1', 1, 900n)], shipping: p(100) }),
    ]);
    expect(await orderRow(w, o.externalId)).toMatchObject({
      gross_pence: '1000',
      amounts_differ: [],
    });
  });

  it('[FIN-1][ORD-6] pence that differ from the channel total are marked until a newer update adds up', async () => {
    const w = await world();
    const o = pending({ channelTotal: p(1700) });
    await ingest.apply(w.ctx, w.account, [o]);
    const id = (await orderRow(w, o.externalId))?.id;
    const differ = async () => (await orderRow(w, o.externalId))?.amounts_differ;
    expect(await differ()).toEqual(['channel_total']);
    expect(notices(id)).toBe(1);
    await ingest.apply(w.ctx, w.account, [next(o, 1, { channelTotal: p(1750) })]);
    expect(await differ()).toEqual(['channel_total']);
    expect(notices(id)).toBe(1);
    await ingest.apply(w.ctx, w.account, [next(o, 2, { channelTotal: p(1800) })]);
    expect(await differ()).toEqual([]);
    await ingest.apply(w.ctx, w.account, [next(o, 3, { ...paid, channelTotal: p(1790) })]);
    expect(await differ()).toEqual(['channel_total']);
    expect(notices(id)).toBe(2);
    // Fixed now: a channel total that differs from the stored gross is a late change.
    const fixed = order({ channelTotal: p(2100) });
    await ingest.apply(w.ctx, w.account, [fixed]);
    expect((await orderRow(w, fixed.externalId))?.amounts_differ).toEqual([]);
    await ingest.apply(w.ctx, w.account, [next(fixed, 1, { channelTotal: p(2000) })]);
    expect((await orderRow(w, fixed.externalId))?.amounts_differ).toEqual(['late_change']);
    const reads = new OrderReads(db, { now: () => clock });
    expect((await reads.detail(w.ctx, String(id)))?.money.amountsDiffer).toEqual(['channel_total']);
  });

  it('[VAT-5][FIN-1] a refund above what is left keeps its amount, books VAT up to what is left, and marks the order', async () => {
    const w = await world();
    const o = order({
      lines: [line('L1', 'STD-1', 1, 1200n)],
      shipping: p(0),
      state: 'dispatched',
      dispatchedAt: new Date('2026-11-10T10:00:00Z'),
    });
    const refund = (refundId: string, amount: bigint) => ({
      refundId,
      refundedAt: new Date('2026-11-12T09:00:00Z'),
      amount: pence(amount),
      lines: null,
    });
    await ingest.apply(w.ctx, w.account, [o]);
    await ingest.apply(w.ctx, w.account, [next(o, 1, { refunds: [refund('R1', 1200n)] })]);
    expect((await orderRow(w, o.externalId))?.amounts_differ).toEqual([]);
    await ingest.apply(w.ctx, w.account, [
      next(o, 2, { refunds: [refund('R1', 1200n), refund('R2', 300n)] }),
    ]);
    const row = await orderRow(w, o.externalId);
    expect(row?.amounts_differ).toEqual(['refund_above']);
    expect(await totals(w, row?.id)).toEqual([{ group_key: 'rate:2000', gross: '0', vat: '0' }]);
    expect(
      await q(
        w,
        sql<object>`SELECT amount_pence, vat_pence FROM app.refunds
                     WHERE order_id = ${String(row?.id)}::uuid ORDER BY amount_pence`,
      ),
    ).toEqual([
      { amount_pence: '300', vat_pence: '0' },
      { amount_pence: '1200', vat_pence: '200' },
    ]);
    // The mark stays with the refund, whatever later updates say.
    await ingest.apply(w.ctx, w.account, [next(o, 3, { refunds: [] })]);
    expect((await orderRow(w, o.externalId))?.amounts_differ).toEqual(['refund_above']);
    expect(notices(row?.id)).toBe(0);
  });

  it('[FIN-1][VAT-6] the database fixes amounts and lines at payment or an unpaid cancellation, and not before', async () => {
    const w = await world();
    const o = pending({ lines: [line('L1', 'STD-1', 1, 1200n), line('L2', 'ZERO-1', 1, 600n)] });
    await ingest.apply(w.ctx, w.account, [o]);
    const id = String((await orderRow(w, o.externalId))?.id);
    const run = (query: ReturnType<typeof sql<object>>) => q(w, query);
    const one = sql`WHERE order_id = ${id}::uuid AND external_line_id = 'L1'`;
    // Open: amounts, prices and closing are free; identity, SKU and quantity never are.
    await run(sql`UPDATE app.orders SET gross_pence = gross_pence + 1 WHERE id = ${id}::uuid`);
    await run(
      sql`UPDATE app.order_lines SET line_gross_pence = 1201, unit_gross_pence = 1201 ${one}`,
    );
    const never = [
      sql<object>`UPDATE app.order_lines SET quantity = 2 ${one}`,
      sql<object>`UPDATE app.order_lines SET external_sku = 'OTHER' ${one}`,
      sql<object>`UPDATE app.order_lines SET external_line_id = 'L7' ${one}`,
      sql<object>`UPDATE app.order_lines SET line_no = 7 ${one}`,
    ];
    for (const query of never) await expect(run(query)).rejects.toThrow(/write-once/);
    await run(sql`UPDATE app.order_lines SET removed_at = now()
                   WHERE order_id = ${id}::uuid AND external_line_id = 'L2'`);
    const closed = [
      sql<object>`UPDATE app.order_lines SET removed_at = NULL WHERE external_line_id = 'L2'`,
      sql<object>`UPDATE app.order_lines SET removed_at = now() + interval '1 day' WHERE external_line_id = 'L2'`,
      sql<object>`UPDATE app.order_lines SET line_gross_pence = 1 WHERE external_line_id = 'L2'`,
      sql<object>`UPDATE app.order_lines SET vat_pence = 1 WHERE external_line_id = 'L2'`,
    ];
    for (const query of closed) await expect(run(query)).rejects.toThrow(/write-once/);
    const insert = sql<object>`
      INSERT INTO app.order_lines (workspace_id, id, company_id, order_id, line_no, external_line_id,
        quantity, unit_gross_pence, line_gross_pence, provisional_rate_bp, stored_unmapped, created_at)
      SELECT workspace_id, gen_random_uuid(), company_id, id, 9, 'L9', 1, 1, 1, 2000, true, now()
        FROM app.orders WHERE id = ${id}::uuid`;
    const frozen = async () => {
      for (const column of ['goods_pence', 'discount_pence', 'shipping_pence', 'gross_pence']) {
        await expect(
          run(sql<object>`UPDATE app.orders SET ${sql.ref(column)} = 1 WHERE id = ${id}::uuid`),
          column,
        ).rejects.toThrow(/never change/);
      }
      for (const change of ['line_gross_pence = 1', 'unit_gross_pence = 1', 'removed_at = now()']) {
        await expect(
          run(sql<object>`UPDATE app.order_lines SET ${sql.raw(change)} ${one}`),
          change,
        ).rejects.toThrow(/write-once/);
      }
      await expect(run(insert), 'insert').rejects.toThrow(/write-once/);
    };
    // Payment recorded: fixed for good, and it can never be unrecorded.
    await run(sql`UPDATE app.orders SET vat_recorded_at = now() WHERE id = ${id}::uuid`);
    await frozen();
    await expect(
      run(sql<object>`UPDATE app.orders SET vat_recorded_at = NULL WHERE id = ${id}::uuid`),
    ).rejects.toThrow(/never change/);
    const c = pending();
    await ingest.apply(w.ctx, w.account, [c, next(c, 1, { state: 'cancelled' })]);
    const cancelled = String((await orderRow(w, c.externalId))?.id);
    await expect(
      run(sql<object>`UPDATE app.orders SET gross_pence = 1 WHERE id = ${cancelled}::uuid`),
    ).rejects.toThrow(/never change/);
    await expect(
      run(
        sql<object>`UPDATE app.order_lines SET line_gross_pence = 1 WHERE order_id = ${cancelled}::uuid`,
      ),
    ).rejects.toThrow(/write-once/);
  });

  it('[ORD-4][SHP-5][TRK-1] a buyer record corrected after a label marks the order for a check and warns once (ADR-081); a cancellation ends its held push', async () => {
    const w = await world();
    const o = order();
    await ingest.apply(w.ctx, w.account, [o]);
    const id = String((await orderRow(w, o.externalId))?.id);
    // A correction before any label changes nothing here.
    await ingest.apply(w.ctx, w.account, [next(o, 1, { pii: { kind: 'replaced' } })]);
    expect(addressChanged).not.toContain(id);
    const carrier = randomUUID();
    const shipment = randomUUID();
    await withTenantTransaction(db, w.ctx, async (trx) => {
      await sql`INSERT INTO app.channel_accounts (id, workspace_id, company_id, provider, display_name)
                VALUES (${carrier}::uuid, ${w.ctx.workspaceId}::uuid, ${w.company}::uuid, 'evri', 'Evri')`.execute(
        trx,
      );
      await sql`INSERT INTO app.shipments (workspace_id, id, company_id, carrier_account_id, provider,
                                           service_code, status, idempotency_key, label_format,
                                           created_at, updated_at)
                VALUES (${w.ctx.workspaceId}::uuid, ${shipment}::uuid, ${w.company}::uuid,
                        ${carrier}::uuid, 'evri', 'standard', 'created', ${`order:${id}#1`},
                        'THERMAL', now(), now())`.execute(trx);
      await sql`INSERT INTO app.shipment_orders (workspace_id, shipment_id, order_id, company_id, position)
                VALUES (${w.ctx.workspaceId}::uuid, ${shipment}::uuid, ${id}::uuid, ${w.company}::uuid, 1)`.execute(
        trx,
      );
    });
    await ingest.apply(w.ctx, w.account, [next(o, 2, { pii: { kind: 'replaced' } })]);
    await ingest.apply(w.ctx, w.account, [next(o, 3, { pii: { kind: 'replaced' } })]);
    expect(addressChanged.filter((x) => x === id)).toHaveLength(1);
    const flag = await withTenantTransaction(db, w.ctx, (trx) =>
      sql<{ address_changed_after_label: boolean }>`
        SELECT address_changed_after_label FROM app.orders WHERE id = ${id}::uuid`.execute(trx),
    );
    expect(flag.rows[0]?.address_changed_after_label).toBe(true);
    // SHP-5: the channel cancels it; its label stops being live and is listed to reconcile.
    const push = randomUUID();
    await withTenantTransaction(db, w.ctx, async (trx) => {
      await sql`INSERT INTO app.parcels (workspace_id, id, shipment_id, company_id, carrier_account_id,
                                   parcel_no, client_uid, weight_g, state, barcode, created_at, updated_at)
          VALUES (${w.ctx.workspaceId}::uuid, ${randomUUID()}::uuid, ${shipment}::uuid,
                  ${w.company}::uuid, ${carrier}::uuid, 1, ${`${o.externalId}-1`}, 500, 'created',
                  'H00TEST', now(), now())`.execute(trx);
      // TRK-1: its tracking push, still held in the workspace's window.
      await sql`INSERT INTO app.outbound_writes (workspace_id, id, channel_account_id, provider,
                                                 operation, urgent, idempotency_key, payload,
                                                 next_attempt_at, created_at, updated_at)
          VALUES (${w.ctx.workspaceId}::uuid, ${push}::uuid, ${w.account}::uuid, 'ebay',
                  'ebay.shipping_fulfilment', false, ${`tracking:${shipment}:${id}`}, '{}'::jsonb,
                  now() + interval '30 minutes', now(), now())`.execute(trx);
      await sql`UPDATE app.shipment_orders SET tracking_write_id = ${push}::uuid
                 WHERE shipment_id = ${shipment}::uuid`.execute(trx);
    });
    trackingEnded.length = 0;
    await ingest.apply(w.ctx, w.account, [next(o, 4, { state: 'cancelled' })]);
    const pushed = await withTenantTransaction(db, w.ctx, (trx) =>
      sql<{
        state: string;
      }>`SELECT state FROM app.outbound_writes WHERE id = ${push}::uuid`.execute(trx),
    );
    expect(pushed.rows).toEqual([{ state: 'cancelled' }]);
    expect(trackingEnded).toEqual([id]);
    const after = await withTenantTransaction(db, w.ctx, (trx) =>
      sql<{ live: boolean; listed: boolean }>`
        SELECT so.live, p.reconcile_since IS NOT NULL AS listed
          FROM app.shipment_orders so JOIN app.parcels p
            ON p.workspace_id = so.workspace_id AND p.shipment_id = so.shipment_id
         WHERE so.order_id = ${id}::uuid`.execute(trx),
    );
    expect(after.rows).toEqual([{ live: false, listed: true }]);
  });

  it('[ORD-9] a group recompute is asked for only when an order enters or leaves the ones that can group', async () => {
    const w = await world();
    const asked = async (...orders: IncomingOrder[]) => {
      regroups.length = 0;
      await ingest.apply(w.ctx, w.account, orders);
      return regroups.length;
    };
    const ref = { kind: 'stored' as const, piiRef: randomUUID() };
    const o = order();
    // One per call, however many new orders it stores.
    expect(await asked(o, order())).toBe(1);
    expect(await asked(next(o, 1, { pii: { kind: 'unchanged' } }))).toBe(0);
    expect(await asked(next(o, 2, { pii: { kind: 'unchanged' }, rawStatus: 'OTHER' }))).toBe(0);
    // The buyer's record was corrected.
    expect(await asked(next(o, 3, { pii: { kind: 'replaced' } }))).toBe(1);
    const gone = { state: 'dispatched' as const, dispatchedAt: clock };
    expect(await asked(next(o, 4, { ...gone, pii: { kind: 'unchanged' } }))).toBe(1);
    expect(await asked(next(o, 5, { ...gone, pii: { kind: 'replaced' } }))).toBe(0);
    // First seen shipped, unpaid or without a buyer record: in no group, now or before.
    expect(await asked(order(gone), pending(), order({ pii: { kind: 'none' } }))).toBe(0);
    // Paid, then its record comes, then cancelled.
    const late = pending();
    await ingest.apply(w.ctx, w.account, [late]);
    expect(await asked(next(late, 1, paid))).toBe(0);
    expect(await asked(next(late, 2, { ...paid, pii: ref }))).toBe(1);
    expect(await asked(next(late, 3, { ...paid, state: 'cancelled' }))).toBe(1);
    // An FBA order is never grouped.
    expect(await asked(order({ fba: true }))).toBe(0);
  });

  // ---- F-M10-end-11: what the ingest must keep doing ---------------------------------------------

  it('[VAT-1][VAT-5] the tax point of a sale and of a refund is the London day, not the UTC one', async () => {
    const w = await world();
    const placedAt = new Date('2026-06-30T23:30:00Z');
    const o = order({
      placedAt,
      paidAt: placedAt,
      updatedAt: placedAt,
      lines: [line('L1', 'STD-1', 1, 1200n)],
      shipping: p(0),
      state: 'dispatched',
      dispatchedAt: placedAt,
    });
    await ingest.apply(w.ctx, w.account, [o]);
    await ingest.apply(w.ctx, w.account, [
      {
        ...o,
        updatedAt: new Date('2026-08-01T00:00:00Z'),
        refunds: [
          {
            refundId: 'R1',
            refundedAt: new Date('2026-07-31T23:30:00Z'),
            amount: p(600),
            lines: null,
          },
        ],
      },
    ]);
    const row = await orderRow(w, o.externalId);
    expect(
      (await ledger(w, row?.id)).map((r) => [r.kind, r.tax_point_date, r.period_date]),
    ).toEqual([
      ['sale', '2026-07-01', '2026-07-01'],
      ['refund', '2026-08-01', '2026-08-01'],
    ]);
    const days = await q<{ o: string; r: string }>(
      w,
      sql`SELECT to_char(o.tax_point_date, 'YYYY-MM-DD') AS o, to_char(r.tax_point_date, 'YYYY-MM-DD') AS r
            FROM app.orders o JOIN app.refunds r ON r.order_id = o.id
           WHERE o.id = ${String(row?.id)}::uuid`,
    );
    expect(days).toEqual([{ o: '2026-07-01', r: '2026-08-01' }]);
  });

  it('[VAT-7][AT-6] an order stored after a COGS or VAT-type change takes the values of its own day, mapped now or later', async () => {
    const w = await world();
    const early = order({
      lines: [line('L1', 'STD-1', 1, 1200n), line('L2', 'NEW-ITEM', 1, 600n)],
      shipping: p(0),
    });
    for (const sku of [w.std, w.zero]) {
      await catalogue.setCogs(w.ctx, sku, p(999), '2026-11-12', null, clock);
      await catalogue.updateSku(
        w.ctx,
        sku,
        { vat: { vatType: 'reduced', effectiveFrom: '2026-11-12' } },
        null,
        clock,
      );
    }
    // Stored, and mapped, after the change.
    const was = clock;
    clock = new Date('2026-11-13T12:00:00.000Z');
    await ingest.apply(w.ctx, w.account, [early]);
    const id = (await orderRow(w, early.externalId))?.id;
    const snaps = async () =>
      (await lineRows(w, id)).map((l) => [l.external_sku, l.vat_type, l.cogs_pence]);
    expect(await snaps()).toEqual([
      ['STD-1', 'standard', '400'],
      ['NEW-ITEM', null, null],
    ]);
    await catalogue.mapListing(w.ctx, w.listings.unmapped, w.zero, 'manual', null, clock);
    expect(await mapped(w, { listingId: w.listings.unmapped, masterSkuId: w.zero })).toEqual({
      filled: 1,
    });
    expect(await snaps()).toEqual([
      ['STD-1', 'standard', '400'],
      ['NEW-ITEM', 'zero', '200'],
    ]);
    clock = was;
  });

  it('[VAT-3][CAT-6] a late mapping shares discount, shipping and VAT between the lines again', async () => {
    const w = await world();
    const o = order({
      lines: [line('L1', 'STD-1', 1, 1200n), line('L2', 'NEW-ITEM', 1, 600n)],
      shipping: p(300),
      discount: p(90),
    });
    await ingest.apply(w.ctx, w.account, [o]);
    const id = (await orderRow(w, o.externalId))?.id;
    const shares = async () =>
      (await lineRows(w, id)).map((l) => [l.discount_pence, l.shipping_pence, l.vat_pence]);
    // One group at 20%: 2010 gross, 335 VAT.
    expect(await shares()).toEqual([
      ['60', '200', '223'],
      ['30', '100', '112'],
    ]);
    await catalogue.mapListing(w.ctx, w.listings.unmapped, w.zero, 'manual', null, clock);
    await mapped(w, { listingId: w.listings.unmapped, masterSkuId: w.zero });
    expect(await shares()).toEqual([
      ['60', '200', '223'],
      ['30', '100', '0'],
    ]);
    expect(await orderRow(w, o.externalId)).toMatchObject({
      vat_pence: '223',
      gross_pence: '2010',
    });
    expect(await totals(w, id)).toEqual([
      { group_key: 'rate:2000', gross: '1340', vat: '223' },
      { group_key: 'zero:zero', gross: '670', vat: '0' },
    ]);
  });

  it('[VAT-2] an unmapped line counts at the workspace own default rate', async () => {
    const w = await world();
    await withTenantTransaction(db, w.ctx, (trx) =>
      sql`UPDATE app.workspaces SET default_vat_rate_bp = 500`.execute(trx),
    );
    const o = order({ lines: [line('L1', 'NEW-ITEM', 1, 1050n)], shipping: p(0) });
    await ingest.apply(w.ctx, w.account, [o]);
    const row = await orderRow(w, o.externalId);
    expect(row).toMatchObject({ vat_pence: '50' });
    expect(await totals(w, row?.id)).toEqual([{ group_key: 'rate:500', gross: '1050', vat: '50' }]);
  });

  it('[VAT-1][VAT-6] the first payment date seen is kept', async () => {
    const w = await world();
    const o = order();
    await ingest.apply(w.ctx, w.account, [o]);
    await ingest.apply(w.ctx, w.account, [
      {
        ...o,
        updatedAt: new Date('2026-11-12T09:00:00Z'),
        paidAt: new Date('2026-11-12T08:00:00Z'),
      },
    ]);
    await ingest.apply(w.ctx, w.account, [
      { ...o, updatedAt: new Date('2026-11-13T09:00:00Z'), paidAt: null },
    ]);
    expect((await orderRow(w, o.externalId))?.paid_at).toEqual(o.paidAt);
  });

  it('[VAT-3] a discount above the goods comes off the shipping, and never makes the order negative', async () => {
    const w = await world();
    const one = { lines: [line('L1', 'STD-1', 1, 1200n)], shipping: p(600) };
    const some = order({ ...one, discount: p(1500) });
    const all = order({ ...one, discount: p(5000) });
    await ingest.apply(w.ctx, w.account, [some, all]);
    expect(await orderRow(w, some.externalId)).toMatchObject({
      goods_pence: '1200',
      discount_pence: '1200',
      shipping_pence: '300',
      gross_pence: '300',
      vat_pence: '50',
    });
    expect(await orderRow(w, all.externalId)).toMatchObject({
      discount_pence: '1200',
      shipping_pence: '0',
      gross_pence: '0',
      vat_pence: '0',
    });
  });

  it('[VAT-7][FIN-1] every snapshot and fixed value of a paid order refuses a second write', async () => {
    const w = await world();
    const o = order();
    await ingest.apply(w.ctx, w.account, [o]);
    const id = String((await orderRow(w, o.externalId))?.id);
    const refuse = async (table: string, set: string, where: string, why: RegExp) =>
      expect(
        q(w, sql<object>`UPDATE ${sql.raw(table)} SET ${sql.raw(set)} WHERE ${sql.raw(where)}`),
        set,
      ).rejects.toThrow(why);
    const ofLine = `order_id = '${id}' AND external_line_id = 'L1'`;
    for (const set of [
      `vat_type = 'reduced'`,
      'vat_rate_bp = 500',
      'cogs_pence = 999',
      `master_sku_id = '${w.zero}'`,
      'master_sku_id = NULL',
      `snapshot_at = snapshot_at + interval '1 day'`,
      'provisional_rate_bp = 500',
      'quantity = 2',
      'unit_gross_pence = 1',
      'line_gross_pence = 1',
      'stored_unmapped = NOT stored_unmapped',
      `company_id = '${randomUUID()}'`,
      `order_id = '${randomUUID()}'`,
    ]) {
      await refuse('app.order_lines', set, ofLine, /write-once/);
    }
    for (const set of [
      `tax_point_date = '2026-12-01'`,
      `placed_at = placed_at + interval '1 day'`,
      `company_id = '${randomUUID()}'`,
      `channel_account_id = '${randomUUID()}'`,
      `external_order_id = 'OTHER'`,
      `pii_subject = 'OTHER'`,
    ]) {
      await refuse('app.orders', set, `id = '${id}'`, /never change/);
    }
  });

  it('[VAT-5][FIN-1] the VAT ledger, refunds and history are only ever added to', async () => {
    const w = await world();
    const o = order({ state: 'dispatched', dispatchedAt: clock });
    await ingest.apply(w.ctx, w.account, [o]);
    await ingest.apply(w.ctx, w.account, [
      {
        ...o,
        updatedAt: new Date('2026-11-12T09:00:00Z'),
        refunds: [
          {
            refundId: 'R1',
            refundedAt: new Date('2026-11-12T09:00:00Z'),
            amount: p(600),
            lines: [{ lineId: 'L1', quantity: 1, amount: p(600) }],
          },
        ],
      },
    ]);
    const tables: [string, string][] = [
      ['app.vat_ledger', 'vat_pence = vat_pence'],
      ['app.refunds', 'amount_pence = amount_pence'],
      ['app.refund_lines', 'amount_pence = amount_pence'],
      ['app.order_status_events', 'raw_status = raw_status'],
    ];
    for (const [table, set] of tables) {
      const rows = await q(w, sql<object>`SELECT 1 FROM ${sql.raw(table)}`);
      expect(rows.length, table).toBeGreaterThan(0);
      await expect(
        q(w, sql<object>`UPDATE ${sql.raw(table)} SET ${sql.raw(set)}`),
        table,
      ).rejects.toThrow(/permission denied/);
      await expect(q(w, sql<object>`DELETE FROM ${sql.raw(table)}`), table).rejects.toThrow(
        /permission denied/,
      );
    }
    for (const table of ['app.orders', 'app.order_lines']) {
      await expect(q(w, sql<object>`DELETE FROM ${sql.raw(table)}`), table).rejects.toThrow(
        /permission denied/,
      );
    }
  });

  it('[INV-3] an order first seen cancelled reserves nothing', async () => {
    const w = await world();
    const o = order({ state: 'cancelled', cancelledAt: clock });
    await ingest.apply(w.ctx, w.account, [o]);
    const row = await orderRow(w, o.externalId);
    expect(row).toMatchObject({ status: 'cancelled', stock_moves: true });
    expect(await movements(w, row?.id)).toEqual([]);
    expect(await level(w, w.std)).toEqual({ on_hand: '10', reserved: '0' });
  });

  it('[INV-6][ORD-1] a sale that takes available below 0 flags its own line and its order, and no other', async () => {
    const w = await world();
    const o = order({ lines: [line('L1', 'STD-1', 11, 13200n), line('L2', 'ZERO-1', 10, 6000n)] });
    const other = order({ lines: [line('L1', 'ZERO-1', 1, 600n)] });
    await ingest.apply(w.ctx, w.account, [o]);
    const flags = async (x: IncomingOrder) => {
      const row = await orderRow(w, x.externalId);
      const lines = await q<{ oversold: boolean }>(
        w,
        sql`SELECT oversold FROM app.order_lines WHERE order_id = ${String(row?.id)}::uuid ORDER BY line_no`,
      );
      return [row?.oversold, lines.map((l) => l.oversold)];
    };
    expect(await flags(o)).toEqual([true, [true, false]]);
    await ingest.apply(w.ctx, w.account, [other]);
    expect(await flags(other)).toEqual([true, [true]]);
    expect(await flags(o)).toEqual([true, [true, false]]);
    const fine = order({ lines: [line('L1', 'NEW-ITEM', 99, 600n)] });
    await ingest.apply(w.ctx, w.account, [fine]);
    expect(await flags(fine)).toEqual([false, [false]]);
  });

  it('[CAT-6][INV-3] a back-fill moves nothing for a cancelled order or for history', async () => {
    const w = await world();
    const item = { lines: [line('L1', 'NEW-ITEM', 2, 1200n)], shipping: p(0) };
    const gone = order(item);
    const old = order({
      ...item,
      placedAt: new Date('2026-10-20T08:00:00Z'),
      updatedAt: new Date('2026-10-20T09:00:00Z'),
    });
    const oldShipped = order({
      ...item,
      placedAt: new Date('2026-10-20T08:00:00Z'),
      updatedAt: new Date('2026-10-20T09:00:00Z'),
      state: 'dispatched',
      dispatchedAt: new Date('2026-10-21T09:00:00Z'),
    });
    const live = order(item);
    await ingest.apply(w.ctx, w.account, [gone, old, oldShipped, live]);
    await ingest.apply(w.ctx, w.account, [
      {
        ...gone,
        state: 'cancelled',
        cancelledAt: clock,
        updatedAt: new Date('2026-11-11T09:00:00Z'),
      },
    ]);
    await catalogue.mapListing(w.ctx, w.listings.unmapped, w.zero, 'manual', null, clock);
    await mapped(w, { listingId: w.listings.unmapped, masterSkuId: w.zero });
    expect(await level(w, w.zero)).toEqual({ on_hand: '10', reserved: '2' });
    for (const o of [gone, old, oldShipped]) {
      expect(await movements(w, (await orderRow(w, o.externalId))?.id)).toEqual([]);
    }
  });

  it('[DEL-1] the expiry job is given no cancelled order, no deleted record and no order without one', async () => {
    const w = await world();
    const shipped = { state: 'dispatched' as const, dispatchedAt: clock };
    const orders = [
      order(shipped),
      order({ state: 'cancelled', cancelledAt: clock }),
      order({ ...shipped, pii: { kind: 'none' } }),
      order({ ...shipped, pii: { kind: 'refused' } }),
      order(shipped),
    ];
    await ingest.apply(w.ctx, w.account, orders);
    const ids: string[] = [];
    for (const o of orders) ids.push(String((await orderRow(w, o.externalId))?.id));
    await withTenantTransaction(db, w.ctx, (trx) =>
      sql`UPDATE app.orders SET pii_deleted_at = now() WHERE id = ${ids[4] ?? ''}::uuid`.execute(
        trx,
      ),
    );
    expect((await ingest.piiExpiryOf(w.ctx, ids)).map((r) => r.orderId)).toEqual([ids[0]]);
  });

  it('[ORD-3][INV-3] a channel that reports delivery without a dispatch time still dispatches the stock', async () => {
    const w = await world();
    const o = order({ placedAt: new Date('2026-11-10T08:00:00Z') });
    await ingest.apply(w.ctx, w.account, [o]);
    await ingest.apply(w.ctx, w.account, [
      {
        ...o,
        state: 'delivered',
        deliveredAt: new Date('2026-11-12T09:00:00Z'),
        updatedAt: new Date('2026-11-12T09:00:00Z'),
      },
    ]);
    const row = await orderRow(w, o.externalId);
    expect(row).toMatchObject({ status: 'delivered' });
    expect(row?.dispatched_at).toEqual(new Date('2026-11-12T09:00:00Z'));
    expect((await movements(w, row?.id)).map((m) => m.kind).sort()).toEqual([
      'dispatch',
      'dispatch',
      'reserve',
      'reserve',
    ]);
  });

  it('[VAT-5][CAT-6] a refund recorded while a line was provisional is re-based when the listing is mapped (FA-11)', async () => {
    const w = await world();
    const o = order({
      lines: [{ lineId: 'L1', sku: 'NEW-ITEM', quantity: 1, title: null, linePrice: p(1200) }],
      shipping: p(0),
    });
    await ingest.apply(w.ctx, w.account, [o]);
    await ingest.apply(w.ctx, w.account, [
      {
        ...o,
        state: 'dispatched',
        dispatchedAt: new Date('2026-11-11T09:00:00Z'),
        updatedAt: new Date('2026-11-12T09:00:00Z'),
        refunds: [
          {
            refundId: 'R1',
            refundedAt: new Date('2026-11-12T09:00:00Z'),
            amount: p(600),
            lines: null,
          },
        ],
      },
    ]);
    const row = await orderRow(w, o.externalId);
    await catalogue.mapListing(w.ctx, w.listings.unmapped, w.zero, 'manual', null, clock);
    await ingest.fillSnapshots(w.ctx, w.listings.unmapped);
    const totals = await q<{ group_key: string; gross: string; vat: string }>(
      w,
      sql`SELECT group_key, sum(gross_pence) AS gross, sum(vat_pence) AS vat FROM app.vat_ledger
           WHERE order_id = ${String(row?.id)}::uuid GROUP BY group_key ORDER BY group_key`,
    );
    // The provisional 20% group nets to nothing; the zero group holds the sale less the refund.
    expect(totals).toEqual([
      { group_key: 'rate:2000', gross: '0', vat: '0' },
      { group_key: 'zero:zero', gross: '600', vat: '0' },
    ]);
  });

  it('[ORD-4] an order placed before its account was connected moves no stock (FA-16 cutover)', async () => {
    const w = await world();
    const old = order({
      placedAt: new Date('2026-10-20T08:00:00Z'),
      updatedAt: new Date('2026-10-20T09:00:00Z'),
    });
    await ingest.apply(w.ctx, w.account, [old]);
    const row = await orderRow(w, old.externalId);
    expect(row).toMatchObject({ stock_moves: false, status: 'awaiting_dispatch' });
    expect(await movements(w, row?.id)).toEqual([]);
    await ingest.apply(w.ctx, w.account, [
      {
        ...old,
        state: 'dispatched',
        dispatchedAt: new Date('2026-11-02T09:00:00Z'),
        updatedAt: new Date('2026-11-02T09:00:00Z'),
      },
    ]);
    expect(await movements(w, row?.id)).toEqual([]);
  });

  it('[INV-5][TEN-5] the stock change log names the order, and only to users who can see its company', async () => {
    const w = await world();
    const o = order();
    await ingest.apply(w.ctx, w.account, [o]);
    const log = await stock.listMovements(
      w.ctx,
      { skuId: w.std, kind: 'reserve', offset: 0, limit: 5 },
      5,
    );
    expect(log.items.map((m) => m.orderRef)).toEqual([o.externalId]);
    const other: TenantContext = { workspaceId: w.ctx.workspaceId, companyIds: [randomUUID()] };
    const hidden = await stock.listMovements(
      other,
      { skuId: w.std, kind: 'reserve', offset: 0, limit: 5 },
      5,
    );
    expect(hidden.items.map((m) => [m.orderRef, m.companyVisible])).toEqual([[null, false]]);
  });

  it('[INV-5][CAP-8] the change log reads the orders of its page, not every order line of the workspace', async () => {
    const LINES = 2_000;
    const w = await world();
    const owner = new pg.Pool({ connectionString: cluster.container.getConnectionUri(), max: 1 });
    await ingest.apply(w.ctx, w.account, [order()]);
    // The same order, line and movement again and again, each under its own IDs.
    // Made-up history: paid orders take no new lines, so the triggers stay out of it.
    await owner.query(`SET session_replication_role = 'replica'`);
    const copies = (table: string, where: string, own: string) =>
      owner.query(
        `INSERT INTO app.${table}
         SELECT (jsonb_populate_record(t, jsonb_build_object(${own}))).*
           FROM app.${table} t CROSS JOIN generate_series(1, ${String(LINES)}) g
          WHERE t.workspace_id = $1 AND ${where}`,
        [w.ctx.workspaceId],
      );
    const id = (kind: string) => `md5(t.workspace_id::text || '${kind}' || g)::uuid`;
    await copies(
      'orders',
      'TRUE',
      `'id', ${id('order')}, 'external_order_id', 'COPY-' || g,
       'pii_subject', 'COPY-' || g`,
    );
    const line = `(SELECT min(order_line_id) FROM app.stock_movements
                    WHERE workspace_id = $1 AND kind = 'reserve')`;
    await copies(
      'order_lines',
      `t.id::text = ${line}`,
      `'id', ${id('line')}, 'order_id', ${id('order')}, 'external_line_id', 'COPY-' || g`,
    );
    await copies(
      'stock_movements',
      `t.kind = 'reserve' AND t.order_line_id = ${line}`,
      `'id', ${id('move')}, 'order_line_id', ${id('line')}, 'source_id', ${id('line')}`,
    );
    await owner.query('ANALYZE app.orders, app.order_lines, app.stock_movements');
    await owner.end();

    const { refs, read } = await withBoundTenant(db, w.ctx, async (trx, bound) => {
      // The difference: PostgreSQL also counts what this connection read just before.
      const linesRead = async () => {
        const { rows } = await sql<{ n: string }>`
          SELECT coalesce(seq_tup_read, 0) + coalesce(idx_tup_fetch, 0) AS n
            FROM pg_stat_xact_user_tables
           WHERE schemaname = 'app' AND relname = 'order_lines'`.execute(trx);
        return Number(rows[0]?.n);
      };
      const before = await linesRead();
      const log = await stock.listMovements(bound, { kind: 'reserve', offset: 0, limit: 50 }, 100);
      return { refs: log.items.map((m) => m.orderRef), read: (await linesRead()) - before };
    });
    expect(refs).toHaveLength(50);
    expect(refs.every((ref) => ref !== null)).toBe(true);
    expect(read).toBeGreaterThanOrEqual(50);
    expect(read).toBeLessThan(LINES / 10);
  });

  it('[TEN-5][TEN-1] orders, lines, refunds and VAT rows are company-scoped: another company sees none', async () => {
    const w = await world();
    await ingest.apply(w.ctx, w.account, [order()]);
    const other: TenantContext = { workspaceId: w.ctx.workspaceId, companyIds: [randomUUID()] };
    const seen = await withTenantTransaction(db, other, (trx) =>
      sql<{
        n: string;
      }>`SELECT (SELECT count(*) FROM app.orders) + (SELECT count(*) FROM app.order_lines)
                                + (SELECT count(*) FROM app.vat_ledger) + (SELECT count(*) FROM app.order_status_events) AS n`.execute(
        trx,
      ),
    );
    expect(seen.rows[0]?.n).toBe('0');
    clock = new Date(clock.getTime());
  });

  it('[TEN-5][PERM-3] refunds, refund lines, groups and the pairs kept apart show and take only the user’s companies', async () => {
    const w = await world();
    const o = order({ state: 'dispatched', dispatchedAt: clock });
    const o2 = order();
    await ingest.apply(w.ctx, w.account, [o, o2]);
    await ingest.apply(w.ctx, w.account, [
      {
        ...o,
        updatedAt: new Date('2026-11-12T09:00:00Z'),
        refunds: [
          {
            refundId: 'R1',
            refundedAt: new Date('2026-11-12T09:00:00Z'),
            amount: p(600),
            lines: [{ lineId: 'L1', quantity: 1, amount: p(600) }],
          },
        ],
      },
    ]);
    const ids = [
      String((await orderRow(w, o.externalId))?.id),
      String((await orderRow(w, o2.externalId))?.id),
    ].sort();
    const [refund] = await q<{ id: string; line: string }>(
      w,
      sql`SELECT r.id, l.id AS line FROM app.refunds r
            JOIN app.order_lines l ON l.order_id = r.order_id AND l.external_line_id = 'L2'`,
    );
    const inserts: Record<string, (company: string) => ReturnType<typeof sql<object>>> = {
      order_groups: (company) => sql<object>`
        INSERT INTO app.order_groups (workspace_id, id, company_id, channel_account_id, state, created_at)
        VALUES (${w.ctx.workspaceId}::uuid, gen_random_uuid(), ${company}::uuid, ${w.account}::uuid, 'open', now())`,
      order_group_exclusions: (company) => sql<object>`
        INSERT INTO app.order_group_exclusions (workspace_id, order_a, order_b, company_id, kind, created_at)
        VALUES (${w.ctx.workspaceId}::uuid, ${ids[0] ?? ''}::uuid, ${ids[1] ?? ''}::uuid, ${company}::uuid, 'removed', now())
        ON CONFLICT DO NOTHING`,
      refunds: (company) => sql<object>`
        INSERT INTO app.refunds (workspace_id, id, company_id, order_id, external_refund_id, refunded_at,
                                 tax_point_date, amount_pence, vat_pence, created_at)
        VALUES (${w.ctx.workspaceId}::uuid, gen_random_uuid(), ${company}::uuid, ${ids[0] ?? ''}::uuid,
                'X' || gen_random_uuid(), now(), '2026-11-12', 1, 0, now())`,
      refund_lines: (company) => sql<object>`
        INSERT INTO app.refund_lines (workspace_id, id, company_id, refund_id, order_line_id, quantity, amount_pence)
        VALUES (${w.ctx.workspaceId}::uuid, gen_random_uuid(), ${company}::uuid, ${refund?.id ?? ''}::uuid,
                ${refund?.line ?? ''}::uuid, 1, 1) ON CONFLICT DO NOTHING`,
    };
    await q(w, inserts.order_groups?.(w.company) ?? sql<object>`SELECT 1`);
    await q(w, inserts.order_group_exclusions?.(w.company) ?? sql<object>`SELECT 1`);
    const other: World = {
      ...w,
      ctx: { workspaceId: w.ctx.workspaceId, companyIds: [randomUUID()] },
    };
    const both = {
      ...w,
      ctx: { ...w.ctx, companyIds: [...w.ctx.companyIds, ...other.ctx.companyIds] },
    };
    for (const [table, insert] of Object.entries(inserts)) {
      const count = async (x: World) =>
        (await q(x, sql<object>`SELECT 1 FROM app.${sql.raw(table)}`)).length;
      expect(await count(w), table).toBeGreaterThan(0);
      expect(await count(both), table).toBe(await count(w));
      expect(await count(other), table).toBe(0);
      // Nor may a user write a row into a company they do not have.
      await expect(q(w, insert(other.ctx.companyIds[0] ?? '')), table).rejects.toThrow(
        /row-level security|foreign key/,
      );
      await expect(q(other, insert(w.company)), table).rejects.toThrow(/row-level security/);
    }
  });
});
