import { randomUUID } from 'node:crypto';
import type { TenantContext } from '@omnibridge/core';
import {
  AuditLog,
  ChannelAccountRepository,
  CompanyRepository,
  createMainDb,
  MemberAccessRepository,
  MembershipRepository,
  migrateMain,
  ProfitRepository,
  Tenancy,
  UserRepository,
  WorkspaceRepository,
  type MainDbHandle,
} from '@omnibridge/db';
import { createLogger } from '@omnibridge/logger';
import { sessionHeaders, startRoleCluster, stubAuth, type RoleCluster } from '@omnibridge/testkit';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildWebApp } from './app.ts';

const APP = 'https://app.omnibridge.test';
const checks = { dbMain: () => Promise.resolve(true), dbPii: () => Promise.resolve(true) };
const address = { line1: '1 Example Street', city: 'Testville', postcode: 'TE1 1ST' };
/** Just past midnight in London, while it is still the 9th in UTC. */
const NOW = new Date('2026-06-09T23:30:00Z');

/** T-2001's routes on real PostgreSQL. The figures themselves are proved in packages/db. */
describe('Sales & Profit routes (T-2001)', () => {
  let cluster: RoleCluster;
  let db: MainDbHandle;
  let tenancy: Tenancy;
  let server: ReturnType<typeof buildWebApp>;
  const W = {
    id: randomUUID(),
    admin: randomUUID(),
    /** The Sales & Profit tab, both companies. */
    sales: randomUUID(),
    /** The Sales & Profit tab, the second company only. */
    single: randomUUID(),
    /** The Orders tab only. */
    packer: randomUUID(),
    first: '',
    second: '',
    amazon: '',
    shop: '',
    order: randomUUID(),
  };
  const inW = <T>(fn: (ctx: TenantContext) => Promise<T>) =>
    tenancy.runWorkspace({ workspaceId: W.id }, fn);
  const send = (
    userId: string,
    method: 'GET' | 'POST' | 'PUT' | 'DELETE',
    url: string,
    payload?: object,
  ) =>
    server.inject({
      method,
      url: `/api${url}`,
      headers: {
        ...sessionHeaders({ workspaceId: W.id, userId, sessionId: `s-${userId}` }),
        origin: APP,
      },
      ...(payload === undefined ? {} : { payload }),
    });
  const call = async (...args: Parameters<typeof send>) => {
    const res = await send(...args);
    return {
      status: res.statusCode,
      body: (res.payload === '' ? null : res.json()) as Record<string, unknown>,
    };
  };
  const exports = async () =>
    (await inW((c) => new AuditLog(db.db).list(c, { action: 'export.created' }, { limit: 50 })))
      .items;

  beforeAll(async () => {
    cluster = await startRoleCluster('db-main', 'omnibridge', ['ob_owner', 'ob_app']);
    await migrateMain(cluster.connection('ob_owner'));
    db = createMainDb({ ...cluster.connection('ob_app'), max: 4 });
    tenancy = new Tenancy(db.db);
    const users = new UserRepository(db.db);
    const members = new MembershipRepository(db.db);
    await tenancy.run({ workspaceId: W.id, companyIds: [], userId: W.admin }, async (ctx) => {
      await new WorkspaceRepository(db.db).create(ctx, { name: 'Profit' });
      await users.create(ctx, { id: W.admin, email: 'admin@example.test', name: 'Admin' });
      await members.add(ctx, { userId: W.admin, role: 'admin' });
    });
    for (const [key, name, provider, account] of [
      ['first', 'First', 'amazon', 'Marketplace UK'],
      ['second', 'Second', 'website', 'Shop'],
    ] as const) {
      W[key] = await inW((c) =>
        new CompanyRepository(db.db).create(c, {
          legalName: `${name} Ltd`,
          tradingName: name,
          registeredAddress: address,
        }),
      );
      W[key === 'first' ? 'amazon' : 'shop'] = await inW((c) =>
        new ChannelAccountRepository(db.db).create(c, {
          companyId: W[key],
          provider,
          displayName: account,
        }),
      );
    }
    for (const [id, tab, companyIds] of [
      [W.sales, 'sales-profit', [W.first, W.second]],
      [W.single, 'sales-profit', [W.second]],
      [W.packer, 'orders', [W.first, W.second]],
    ] as const) {
      await tenancy.run({ workspaceId: W.id, companyIds: [], userId: id }, (ctx) =>
        users.create(ctx, { id, email: `${id}@example.test`, name: 'Child' }),
      );
      await inW(async (ctx) => {
        await members.add(ctx, { userId: id, role: 'member' });
        await new MemberAccessRepository(db.db).set(ctx, id, {
          role: 'member',
          tabs: [tab],
          companyIds: [...companyIds],
        });
      });
    }
    // One order of the first company on 10 June, London time: 12.00 with 2.00 of VAT, COGS 3.00.
    const root = new pg.Pool({ connectionString: cluster.container.getConnectionUri(), max: 1 });
    await root.query(
      `INSERT INTO app.orders (workspace_id, id, company_id, channel_account_id, provider,
         external_order_id, pii_subject, status, raw_status, placed_at, source_updated_at,
         tax_point_date, goods_pence, gross_pence, vat_pence, vat_recorded_at, stock_moves, origin,
         created_at, updated_at)
       VALUES ($1, $2, $3, $4, 'amazon', 'O-1', 'S-1', 'dispatched', 'Shipped', $5, $5,
         '2026-06-10', 1200, 1200, 200, NULL, false, 'amazon', now(), now())`,
      [W.id, W.order, W.first, W.amazon, '2026-06-09T23:10:00Z'],
    );
    await root.query(
      `INSERT INTO app.order_lines (workspace_id, id, company_id, order_id, line_no,
         external_line_id, title, quantity, unit_gross_pence, line_gross_pence, vat_pence, vat_type,
         vat_rate_bp, snapshot_at, cogs_pence, provisional_rate_bp, stored_unmapped, created_at)
       VALUES ($1, gen_random_uuid(), $2, $3, 1, '1', '=1+1', 1, 1200, 1200, 200, 'standard', 2000,
         now(), 300, 2000, false, now())`,
      [W.id, W.first, W.order],
    );
    await root.query(`UPDATE app.orders SET vat_recorded_at = now() WHERE id = $1`, [W.order]);
    await root.query(
      `INSERT INTO app.vat_ledger (workspace_id, id, company_id, order_id, entry_key, kind,
         group_key, vat_type, rate_bp, provisional, gross_pence, vat_pence, net_pence,
         tax_point_date, period_date, created_at)
       VALUES ($1, gen_random_uuid(), $2, $3, 'e', 'sale', 'g', 'standard', 2000, false, 1200, 200,
         1000, '2026-06-10', '2026-06-10', now())`,
      [W.id, W.first, W.order],
    );
    await root.end();
    server = buildWebApp({
      logger: createLogger({ service: 'test', version: '0', level: 'silent' }),
      version: '0',
      checks,
      tenancy,
      ...stubAuth(),
      profit: {
        repo: new ProfitRepository(db.db, { now: () => NOW }),
        audit: new AuditLog(db.db),
        now: () => NOW,
      },
    });
  }, 300_000);

  afterAll(async () => {
    await server.close();
    await db.destroy();
    await cluster.container.stop();
  });

  it('[PRF-1][PRF-3] today is the day in London, with the day before beside it', async () => {
    const { status, body } = await call(W.sales, 'GET', '/sales-profit?period=today');
    expect(status).toBe(200);
    expect(body).toMatchObject({
      company_ids: [W.first, W.second],
      range: { from: '2026-06-10', to: '2026-06-10' },
      before_range: { from: '2026-06-09', to: '2026-06-09' },
      current: {
        orders: 1,
        units: 1,
        gross_sales_pence: 1_200,
        output_vat_pence: 200,
        ad_spend_pence: null,
        cogs_pence: 300,
        contribution_profit_pence: 700,
        margin_bp: 7_000,
      },
      before: { orders: 0, contribution_profit_pence: 0, margin_bp: null },
      signals: { fees_estimated: false, orders_without_fees: 1, lines_without_cogs: 0 },
    });
    const year = await call(W.sales, 'GET', '/sales-profit?compare=last_year');
    expect(year.body).toMatchObject({
      range: { from: '2026-05-12', to: '2026-06-10' },
      before_range: { from: '2025-05-12', to: '2025-06-10' },
    });
  });

  it('[PRF-3][PRF-4] a page of a breakdown, and all of it as an audited CSV', async () => {
    const page = await call(W.sales, 'GET', '/sales-profit/breakdown?by=sku&page=1&limit=20');
    expect(page.body).toMatchObject({
      items: [{ id: null, name: null, units: 1, figures: { gross_sales_pence: 1_200 } }],
      total: 1,
      totalCapped: false,
    });
    expect((await call(W.sales, 'GET', '/sales-profit/breakdown?page=2')).body.items).toEqual([]);

    const res = await send(W.sales, 'GET', '/sales-profit/breakdown/export?by=channel_account');
    expect(res.headers['content-type']).toBe('text/csv; charset=utf-8');
    expect(res.payload.slice(1).trimEnd().split('\r\n')).toEqual([
      'name,channel,company,gross_sales,refunds,output_vat,channel_fees,ad_spend,cogs,labels,' +
        'contribution_profit,margin,previous_contribution_profit,allocated_estimate',
      'Marketplace UK,Amazon,First,12.00,0.00,2.00,0.00,Not connected,3.00,0.00,7.00,70.00%,0.00,No',
    ]);
    const [entry] = await exports();
    expect(entry?.after).toEqual({ kind: 'profit:channel_account', row_count: 1 });
  });

  it('[PRF-6][C4] the order card needs the Sales & Profit tab', async () => {
    const card = await call(W.sales, 'GET', `/orders/${W.order}/profit`);
    expect(card.body).toMatchObject({
      order_id: W.order,
      sales: { ex_vat_pence: 1_000, vat_pence: 200, inc_vat_pence: 1_200 },
      channel_fees: null,
      label_cost: null,
      cogs: { ex_vat_pence: -300, vat_pence: -60, inc_vat_pence: -360 },
      profit: { ex_vat_pence: 700, vat_pence: 140, inc_vat_pence: 840 },
      margin_bp: 7_000,
      signals: { fees_missing: true, marketplace_vat: false },
    });
    expect((await call(W.packer, 'GET', `/orders/${W.order}/profit`)).status).toBe(403);
    expect((await call(W.packer, 'GET', '/sales-profit')).status).toBe(403);
    // Another company's order does not exist for them (TEN-5).
    expect((await call(W.single, 'GET', `/orders/${W.order}/profit`)).status).toBe(404);
    expect((await call(W.single, 'GET', '/sales-profit')).body).toMatchObject({
      company_ids: [W.second],
      current: { orders: 0, gross_sales_pence: 0 },
    });
  });

  it('[PRF-3] only an admin keeps the clusters', async () => {
    const body = { name: 'All shops', channel_account_ids: [W.amazon, W.shop] };
    expect((await call(W.sales, 'POST', '/profit-clusters', body)).status).toBe(403);
    const made = await call(W.admin, 'POST', '/profit-clusters', body);
    expect(made).toMatchObject({ status: 201, body: { name: 'All shops', version: 1 } });
    const url = `/profit-clusters/${String(made.body.id)}`;

    const taken = await call(W.admin, 'POST', '/profit-clusters', {
      ...body,
      name: 'all SHOPS',
    });
    expect(taken).toMatchObject({
      status: 409,
      body: { code: 'conflict', detail: 'A cluster with that name already exists.' },
    });
    const twice = await call(W.admin, 'POST', '/profit-clusters', { ...body, name: 'Other' });
    expect(twice).toMatchObject({ status: 409, body: { code: 'conflict' } });

    // Someone with one company sees the part that is theirs.
    const seen = await call(W.single, 'GET', '/profit-clusters');
    expect(seen.body.items).toMatchObject([
      { name: 'All shops', channel_accounts: [{ id: W.shop, company_id: W.second }] },
    ]);
    const change = { name: 'Shops', channel_account_ids: [W.shop], expected_version: 1 };
    expect(await call(W.admin, 'PUT', url, change)).toMatchObject({
      status: 200,
      body: { name: 'Shops', version: 2 },
    });
    expect(await call(W.admin, 'PUT', url, change)).toMatchObject({
      status: 409,
      body: { code: 'version_conflict' },
    });
    expect((await call(W.admin, 'DELETE', url)).status).toBe(204);
    expect((await call(W.admin, 'DELETE', url)).status).toBe(404);
  });

  it('[PRF-5] a share of split fees is marked on the row without a SKU, on screen and in the CSV', async () => {
    // An order of March: a mug and an unmapped item of 12.00 each, and a fee of 1.00 for both.
    const [order, mug, feeType] = [randomUUID(), randomUUID(), randomUUID()];
    const { default: pg } = await import('pg');
    const root = new pg.Pool({ connectionString: cluster.container.getConnectionUri(), max: 1 });
    await root.query(
      `INSERT INTO app.master_skus (workspace_id, id, sku, title, short_description, created_at,
         updated_at) VALUES ($1, $2, 'MUG', 'A mug', 'Mug', now(), now())`,
      [W.id, mug],
    );
    await root.query(
      `INSERT INTO app.orders (workspace_id, id, company_id, channel_account_id, provider,
         external_order_id, pii_subject, status, raw_status, placed_at, source_updated_at,
         tax_point_date, goods_pence, gross_pence, vat_pence, vat_recorded_at, stock_moves, origin,
         created_at, updated_at)
       VALUES ($1, $2, $3, $4, 'amazon', 'O-2', 'S-2', 'dispatched', 'Shipped', '2026-03-10',
         '2026-03-10', '2026-03-10', 2400, 2400, 400, NULL, false, 'amazon', now(), now())`,
      [W.id, order, W.first, W.amazon],
    );
    for (const [no, sku] of [
      [1, mug],
      [2, null],
    ] as const) {
      await root.query(
        `INSERT INTO app.order_lines (workspace_id, id, company_id, order_id, line_no,
           external_line_id, title, quantity, unit_gross_pence, line_gross_pence, vat_pence,
           vat_type, vat_rate_bp, snapshot_at, master_sku_id, provisional_rate_bp,
           stored_unmapped, created_at)
         VALUES ($1, gen_random_uuid(), $2, $3, $4::bigint, $4::text, 'Item', 1, 1200, 1200, 200,
           'standard', 2000, now(), $5, 2000, false, now())`,
        [W.id, W.first, order, no, sku],
      );
    }
    await root.query(`UPDATE app.orders SET vat_recorded_at = now() WHERE id = $1`, [order]);
    await root.query(
      `INSERT INTO app.vat_ledger (workspace_id, id, company_id, order_id, entry_key, kind,
         group_key, vat_type, rate_bp, provisional, gross_pence, vat_pence, net_pence,
         tax_point_date, period_date, created_at)
       VALUES ($1, gen_random_uuid(), $2, $3, 'e2', 'sale', 'g', 'standard', 2000, false, 2400,
         400, 2000, '2026-03-10', '2026-03-10', now())`,
      [W.id, W.first, order],
    );
    await root.query(
      `INSERT INTO app.fee_types (workspace_id, id, provider, code, treatment, amount_includes_vat,
         decided_by, decided_at, created_at)
       VALUES ($1, $2, 'amazon', 'Commission', 'uk_vat', true, 'default', now(), now())`,
      [W.id, feeType],
    );
    await root.query(
      `INSERT INTO app.channel_entries (workspace_id, id, company_id, channel_account_id,
         transaction_ref, line, revision, kind, code, order_ref, posted_at, posted_on, period_date,
         amount_pence, fee_type_id, treatment, vat_source, net_pence, vat_pence, gross_pence,
         reverse_charge_vat_pence, created_at)
       VALUES ($1, gen_random_uuid(), $2, $3, 'T-2', 'fee', 1, 'fee', 'Commission', 'O-2',
         '2026-03-10', '2026-03-10', '2026-03-10', -100, $4, 'uk_vat', 'channel', 100, 0, 100, 0,
         now())`,
      [W.id, W.first, W.amazon, feeType],
    );
    await root.end();

    const march = 'by=sku&period=custom&from=2026-03-10&to=2026-03-10';
    const page = await call(W.sales, 'GET', `/sales-profit/breakdown?${march}`);
    expect(page.body.items).toMatchObject([
      { id: mug, allocated: true },
      { id: null, allocated: true },
    ]);
    const res = await send(W.sales, 'GET', `/sales-profit/breakdown/export?${march}`);
    const figures = '1,12.00,0.00,2.00,0.50,Not connected,0.00,0.00,9.50,95.00%,0.00,Yes';
    expect(res.payload.trimEnd().split('\r\n').slice(1)).toEqual([
      `MUG,A mug,${figures}`,
      `Not linked to a SKU,,${figures}`,
    ]);
  });
});
