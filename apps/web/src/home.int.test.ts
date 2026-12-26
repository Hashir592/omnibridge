import { randomUUID } from 'node:crypto';
import { AMAZON_HEALTH_METRICS, EBAY_STANDARD_METRICS, type TenantContext } from '@omnibridge/core';
import {
  AccessReviewRepository,
  AmazonHealthRepository,
  AmazonReviewRepository,
  AuditLog,
  CatalogueRepository,
  ChannelAccountRepository,
  CompanyRepository,
  ConnectionRepository,
  createMainDb,
  EbayStandardsRepository,
  ForecastRepository,
  MemberAccessRepository,
  MembershipRepository,
  migrateMain,
  NoteRepository,
  OrderReads,
  ProfitRepository,
  ReminderRepository,
  ShippingRepository,
  StockEngine,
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
import type { ConnectionOptions } from './connections.ts';
import type { EbayServiceOptions } from './ebay-service.ts';
import type { OrdersOptions } from './orders.ts';
import type { ShippingOptions } from './shipping.ts';
import type { PeopleOptions } from './users.ts';

const APP = 'https://app.omnibridge.test';
const checks = { dbMain: () => Promise.resolve(true), dbPii: () => Promise.resolve(true) };
const address = { line1: '1 Example Street', city: 'Testville', postcode: 'TE1 1ST' };
/** Just past midnight in London, while it is still the 9th in UTC. */
const NOW = new Date('2026-06-09T23:30:00Z');
const TODAY = '2026-06-10';
const hoursAgo = (n: number) => new Date(NOW.getTime() - n * 3_600_000);
const now = () => NOW;

interface Capped {
  total: number;
  capped: boolean;
}
interface HomeBody {
  today: string;
  orders_today: { provider: string; count: Capped }[] | null;
  dispatch: Record<'awaiting' | 'overdue' | 'today' | 'tomorrow', Capped> | null;
  sales: { period: string; orders: number; units: number; gross_sales_pence: number }[] | null;
  alerts: { kind: string; severity: string; count: Capped; channel_accounts: { name: string }[] }[];
  reminders: { count: Capped; items: { title: string; overdue: boolean }[] } | null;
  tasks: { kind: string; count: Capped }[];
}

/**
 * T-2002's routes on real PostgreSQL, beside the real routes of the lists Home opens: HOME-2 holds
 * only when a tile and its list answer the same number.
 */
describe('Home and Forecasting routes (T-2002)', () => {
  let cluster: RoleCluster;
  let db: MainDbHandle;
  let tenancy: Tenancy;
  let server: ReturnType<typeof buildWebApp>;
  const W = {
    id: randomUUID(),
    admin: randomUUID(),
    /** Every tab, the second company only. */
    single: randomUUID(),
    /** The Orders tab only. */
    packer: randomUUID(),
    /** The Shipping tab only. */
    shipper: randomUUID(),
    /** The Home tab only. */
    none: randomUUID(),
    first: '',
    second: '',
    amazon: '',
    ebay: '',
    shop: '',
  };
  const inW = <T>(fn: (ctx: TenantContext) => Promise<T>) =>
    tenancy.runWorkspace({ workspaceId: W.id }, fn);
  const as = <T>(userId: string, fn: (ctx: TenantContext) => Promise<T>) =>
    tenancy.run({ workspaceId: W.id, companyIds: [W.first, W.second], userId }, fn);
  const send = (userId: string, url: string) =>
    server.inject({
      method: 'GET',
      url: `/api${url}`,
      headers: {
        ...sessionHeaders({ workspaceId: W.id, userId, sessionId: `s-${userId}` }),
        origin: APP,
      },
    });
  const get = async <T = Record<string, unknown>>(userId: string, url: string): Promise<T> => {
    const res = await send(userId, url);
    expect(res.statusCode, `${url}: ${res.payload.slice(0, 300)}`).toBe(200);
    return res.json();
  };
  const total = async (userId: string, url: string) =>
    (await get<{ total: number }>(userId, url)).total;

  beforeAll(async () => {
    cluster = await startRoleCluster('db-main', 'omnibridge', ['ob_owner', 'ob_app']);
    await migrateMain(cluster.connection('ob_owner'));
    db = createMainDb({ ...cluster.connection('ob_app'), max: 4 });
    tenancy = new Tenancy(db.db);
    const users = new UserRepository(db.db);
    const members = new MembershipRepository(db.db);
    await tenancy.run({ workspaceId: W.id, companyIds: [], userId: W.admin }, async (ctx) => {
      await new WorkspaceRepository(db.db).create(ctx, { name: 'Home' });
      await users.create(ctx, { id: W.admin, email: 'admin@example.test', name: 'Admin' });
      await members.add(ctx, { userId: W.admin, role: 'admin' });
    });
    for (const [key, name] of [
      ['first', 'First'],
      ['second', 'Second'],
    ] as const) {
      W[key] = await inW((c) =>
        new CompanyRepository(db.db).create(c, {
          legalName: `${name} Ltd`,
          tradingName: name,
          registeredAddress: address,
        }),
      );
    }
    for (const [key, company, provider, displayName] of [
      ['amazon', 'first', 'amazon', 'Marketplace UK'],
      ['ebay', 'first', 'ebay', 'Outlet'],
      ['shop', 'second', 'website', 'Shop'],
    ] as const) {
      W[key] = await inW((c) =>
        new ChannelAccountRepository(db.db).create(c, {
          companyId: W[company],
          provider,
          displayName,
        }),
      );
    }
    const every = [
      'home',
      'orders',
      'shipping',
      'sales-profit',
      'account-health',
      'forecasting',
      'stock-catalogue',
      'reminders',
    ] as const;
    for (const [id, tabs, companyIds] of [
      [W.single, every, [W.second]],
      [W.packer, ['orders'], [W.first, W.second]],
      [W.shipper, ['shipping'], [W.first, W.second]],
      [W.none, ['home'], [W.first, W.second]],
    ] as const) {
      await tenancy.run({ workspaceId: W.id, companyIds: [], userId: id }, (ctx) =>
        users.create(ctx, { id, email: `${id}@example.test`, name: 'Child' }),
      );
      await inW(async (ctx) => {
        await members.add(ctx, { userId: id, role: 'member' });
        await new MemberAccessRepository(db.db).set(ctx, id, {
          role: 'member',
          tabs: [...tabs],
          companyIds: [...companyIds],
        });
      });
    }

    const stock = new StockEngine(db.db, {
      pushes: { enqueue: () => Promise.reject(new Error('no push in this test')) },
      notifier: {
        raise: () => Promise.reject(new Error('no notice in this test')),
        resolve: () => Promise.resolve(true),
      },
      demand: {
        openLines: () => Promise.resolve([]),
        lockOrders: () => Promise.resolve(),
        markOversold: () => Promise.resolve(),
      },
      now,
    });
    const catalogue = new CatalogueRepository(db.db);
    const skus: string[] = [];
    for (const sku of ['CUP', '=PAN', 'NEW']) {
      skus.push(
        await inW((c) =>
          catalogue.createSku(
            c,
            { sku, title: `The ${sku}`, shortDescription: sku, weightG: 1, vatType: 'standard' },
            null,
            hoursAgo(24 * 100),
          ),
        ),
      );
    }

    const root = new pg.Pool({ connectionString: cluster.container.getConnectionUri(), max: 1 });
    const order = async (
      ref: string,
      channel: 'amazon' | 'ebay' | 'website',
      placedAt: string,
      over: { status?: string; shipBy?: string; oversold?: boolean; shortened?: boolean } = {},
    ) => {
      const id = randomUUID();
      const company = channel === 'website' ? W.second : W.first;
      const account = { amazon: W.amazon, ebay: W.ebay, website: W.shop }[channel];
      const status = over.status ?? 'awaiting_dispatch';
      await root.query(
        `INSERT INTO app.orders (workspace_id, id, company_id, channel_account_id, provider,
           external_order_id, pii_subject, status, raw_status, placed_at, source_updated_at,
           ship_by, oversold, address_shortened, tax_point_date, goods_pence, gross_pence,
           vat_pence, stock_moves, origin, created_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, $6, $7, 'raw', $8, $8, $9, $10, $11, $12, 1200, 1200, 200,
           false, $5, now(), now())`,
        [
          W.id,
          id,
          company,
          account,
          channel,
          ref,
          status,
          placedAt,
          over.shipBy ?? null,
          over.oversold ?? false,
          over.shortened ?? false,
          TODAY,
        ],
      );
      await root.query(
        `INSERT INTO app.order_lines (workspace_id, id, company_id, order_id, line_no,
           external_line_id, title, quantity, unit_gross_pence, line_gross_pence, vat_pence,
           vat_type, vat_rate_bp, snapshot_at, cogs_pence, provisional_rate_bp, stored_unmapped,
           created_at)
         VALUES ($1, gen_random_uuid(), $2, $3, 1, '1', 'Cup', 1, 1200, 1200, 200, 'standard',
           2000, now(), 300, 2000, false, now())`,
        [W.id, company, id],
      );
      if (status === 'cancelled') return;
      await root.query(`UPDATE app.orders SET vat_recorded_at = now() WHERE id = $1`, [id]);
      await root.query(
        `INSERT INTO app.vat_ledger (workspace_id, id, company_id, order_id, entry_key, kind,
           group_key, vat_type, rate_bp, provisional, gross_pence, vat_pence, net_pence,
           tax_point_date, period_date, created_at)
         VALUES ($1, gen_random_uuid(), $2, $3, $5, 'sale', 'g', 'standard', 2000, false, 1200,
           200, 1000, $4, $4, now())`,
        [W.id, company, id, TODAY, `sale:${ref}`],
      );
    };
    await order('A-1', 'amazon', '2026-06-09T23:05:00Z', {
      shipBy: '2026-06-09T10:00:00Z',
      oversold: true,
    });
    await order('A-2', 'amazon', '2026-06-09T23:10:00Z', { status: 'cancelled' });
    // Ten minutes to midnight in London: yesterday's.
    await order('A-0', 'amazon', '2026-06-09T22:50:00Z', { shipBy: '2026-06-11T10:00:00Z' });
    await order('E-1', 'ebay', '2026-06-09T23:15:00Z', {
      shortened: true,
      shipBy: '2026-06-10T10:00:00Z',
    });
    for (let i = 1; i <= 12; i += 1) {
      const minute = String(i).padStart(2, '0');
      await order(`S-${minute}`, 'website', `2026-06-09T23:${minute}:00Z`, {
        status: 'dispatched',
      });
    }

    // CUP sells 2 a day and has none left; =PAN sells and has no lead time; NEW never sold.
    await root.query(
      `UPDATE app.master_skus SET lead_time_days = 7, safety_days = 3, target_cover_days = 30
        WHERE id = $1`,
      [skus[0]],
    );
    for (const sku of skus.slice(0, 2)) {
      for (let day = 1; day <= 60; day += 1) {
        await root.query(
          `INSERT INTO app.stock_movements (workspace_id, id, master_sku_id, kind, source_kind,
             source_id, on_hand_change, reserved_change, on_hand_after, reserved_after, created_at)
           VALUES ($1, gen_random_uuid(), $2, 'reserve', 'order_line', $3, 0, 2, 0, 2, $4)`,
          [W.id, sku, randomUUID(), hoursAgo(24 * day - 1)],
        );
      }
    }
    // One SKU with an eBay listing last read 31 hours ago, one read 7 hours ago, one ended.
    for (const [i, seen, ended] of [
      [0, hoursAgo(31), null],
      [1, hoursAgo(7), null],
      [2, hoursAgo(40), hoursAgo(39)],
    ] as const) {
      await root.query(
        `INSERT INTO app.listings (workspace_id, id, channel_account_id, origin, provider,
           external_sku, external_id, master_sku_id, mapping_source, mapped_at,
           discovered_at, last_seen_at, ended_at, updated_at)
         VALUES ($1, gen_random_uuid(), $2, 'ebay', 'ebay', $3, $3, $4, 'auto', $5, $5, $5, $6, $5)`,
        [W.id, W.ebay, `L-${String(i)}`, skus[i], seen, ended],
      );
    }

    await root.query(
      `INSERT INTO app.amazon_accounts (workspace_id, channel_account_id, company_id,
         selling_partner_id, authorised_at, created_at)
       VALUES ($1, $2, $3, 'A1HOMETEST', now(), now())`,
      [W.id, W.amazon, W.first],
    );
    // The Amazon account lost its authorisation (a token is there, and Amazon refuses it).
    await root.query(
      `INSERT INTO app.data_keys (workspace_id, version, kek_version, wrapped_key)
       VALUES ($1, 1, 1, $2)`,
      [W.id, Buffer.alloc(65)],
    );
    await root.query(
      `INSERT INTO app.credentials (id, workspace_id, kind, channel_account_id, slot,
         encrypted_value, key_version)
       VALUES (gen_random_uuid(), $1, 'test.token', $2, 'current', $3, 1)`,
      [W.id, W.amazon, Buffer.alloc(8)],
    );
    await root.query(`UPDATE app.channel_accounts SET needs_reauth_at = $2 WHERE id = $1`, [
      W.amazon,
      NOW,
    ]);
    await root.end();

    const figure = { value: null, from: null, to: null };
    await inW((c) =>
      new AmazonHealthRepository(db.db).storeHealth(
        c,
        { channelAccountId: W.amazon, companyId: W.first },
        {
          status: 'normal',
          rating: 'good',
          metrics: {
            ...(Object.fromEntries(AMAZON_HEALTH_METRICS.map((m) => [m, figure])) as Record<
              (typeof AMAZON_HEALTH_METRICS)[number],
              typeof figure
            >),
            late_shipment_rate: { value: 3.5, from: null, to: null },
          },
        },
        { day: TODAY, now: NOW, parserVersion: 1 },
      ),
    );
    await inW((c) =>
      new EbayStandardsRepository(db.db).store(
        c,
        { channelAccountId: W.ebay, companyId: W.first },
        {
          current: {
            level: 'below_standard',
            evaluatedAt: NOW,
            month: '2026-06',
            metrics: Object.fromEntries(
              EBAY_STANDARD_METRICS.map((m) => [
                m,
                { ...figure, count: null, of: null, level: null },
              ]),
            ) as never,
          },
          projected: null,
        },
        { day: TODAY, now: NOW, parserVersion: 1 },
      ),
    );
    const reminders = new ReminderRepository(db.db, { now });
    for (const [title, day, time] of [
      ['Overdue', '2026-06-08', '09:00'],
      ['Tonight', TODAY, '23:59'],
      ['Tomorrow', '2026-06-11', '00:00'],
    ] as const) {
      await as(W.admin, (c) =>
        reminders.create(c, {
          title,
          details: '',
          day,
          time,
          recurrence: 'none',
          assigneeId: W.admin,
        }),
      );
    }
    const reviews = new AccessReviewRepository(db.db);
    await inW((c) => reviews.ensureDue(c, NOW));

    const reads = new OrderReads(db.db, { now });
    const shipping = new ShippingRepository(db.db, { now });
    const audit = new AuditLog(db.db);
    const forecast = new ForecastRepository(db.db, { now });
    const profit = new ProfitRepository(db.db, { now });
    const amazonHealth = new AmazonHealthRepository(db.db);
    const ebayStandards = new EbayStandardsRepository(db.db);
    const connections = new ConnectionRepository(db.db, { environment: 'mock' });
    const mask = () => Promise.resolve({ records: [] });
    server = buildWebApp({
      logger: createLogger({ service: 'test', version: '0', level: 'silent' }),
      version: '0',
      checks,
      tenancy,
      ...stubAuth(),
      forecast: { repo: forecast, audit },
      home: {
        orders: reads,
        shipping,
        profit,
        accounts: new ChannelAccountRepository(db.db),
        connections,
        amazonHealth,
        ebayStandards,
        forecast,
        stock,
        reminders,
        reviews,
        now,
      },
      // The lists Home opens. Only what a GET of them needs is here.
      profit: { repo: profit, audit, now },
      orders: { reads, audit, vault: { mask } } as unknown as OrdersOptions,
      stock: { engine: stock, catalogue, audit },
      shipping: { shipping, audit, vault: { mask }, now } as unknown as ShippingOptions,
      tools: { reminders, notes: new NoteRepository(db.db), now },
      amazonHealth: {
        health: amazonHealth,
        reviews: new AmazonReviewRepository(db.db),
        reads,
        audit,
        feedbackCleared: () => Promise.resolve(),
        now,
      },
      ebayService: {
        standards: ebayStandards,
        reads,
        audit,
        now,
      } as unknown as EbayServiceOptions,
      connections: { connections, now } as unknown as ConnectionOptions,
      people: { reviews, now } as unknown as PeopleOptions,
    });
  }, 300_000);

  afterAll(async () => {
    await server.close();
    await db.destroy();
    await cluster.container.stop();
  });

  const LISTS: Record<string, string> = {
    oversold: '/orders?flag=oversold',
    tracking_not_confirmed: '/orders?flag=tracking_not_confirmed',
    low_stock: '/forecasting?view=now',
    ebay_stale: '/stock?filter=ebay_stale',
    address_shortened: '/orders?flag=address_shortened&status=awaiting_dispatch',
    labels_to_reconcile: '/shipping/reconcile',
  };

  it('[HOME-1][HOME-2] every tile equals the count of the list it opens', async () => {
    const home = await get<HomeBody>(W.admin, '/home');
    expect(home.today).toBe(TODAY);
    expect(home.orders_today).toEqual([
      { provider: 'amazon', count: { total: 2, capped: false } },
      { provider: 'ebay', count: { total: 1, capped: false } },
      { provider: 'website', count: { total: 12, capped: false } },
    ]);
    for (const { provider, count } of home.orders_today ?? []) {
      const list = `/orders?provider=${provider}&from=${TODAY}&to=${TODAY}`;
      expect(await total(W.admin, list), provider).toBe(count.total);
    }

    const desk = await get<{ counts: Record<string, Capped> }>(W.admin, '/shipping/desk');
    expect(home.dispatch).toEqual({
      awaiting: desk.counts.all,
      overdue: desk.counts.overdue,
      today: desk.counts.today,
      tomorrow: desk.counts.tomorrow,
    });
    expect(home.dispatch?.awaiting.total).toBe(3);
    expect(home.dispatch?.overdue.total).toBe(1);

    expect(home.sales?.map((s) => s.period)).toEqual(['today', 'last_7_days', 'last_30_days']);
    for (const s of home.sales ?? []) {
      const page = await get(W.admin, `/sales-profit?period=${s.period}`);
      expect(page.current).toMatchObject({
        orders: s.orders,
        units: s.units,
        gross_sales_pence: s.gross_sales_pence,
      });
    }
    expect(home.sales?.[0]).toMatchObject({ orders: 15, units: 15, gross_sales_pence: 18_000 });

    expect(home.alerts).toEqual([
      expect.objectContaining({
        kind: 'authorisation_lost',
        severity: 'critical',
        channel_accounts: [{ id: W.amazon, name: 'Marketplace UK' }],
      }),
      expect.objectContaining({ kind: 'oversold', severity: 'critical' }),
      expect.objectContaining({
        kind: 'ebay_health',
        severity: 'critical',
        channel_accounts: [{ id: W.ebay, name: 'Outlet' }],
      }),
      expect.objectContaining({
        kind: 'amazon_health',
        severity: 'warning',
        channel_accounts: [{ id: W.amazon, name: 'Marketplace UK' }],
      }),
      expect.objectContaining({ kind: 'low_stock', severity: 'info' }),
      expect.objectContaining({ kind: 'ebay_stale', severity: 'info' }),
    ]);
    expect(home.tasks.map((t) => t.kind)).toEqual(['access_review', 'address_shortened']);
    const shown = new Map(
      [...home.alerts, ...home.tasks].map((t) => [t.kind, t.count.total] as const),
    );
    for (const [kind, list] of Object.entries(LISTS)) {
      expect(await total(W.admin, list), kind).toBe(shown.get(kind) ?? 0);
    }
    const reviews = await get<{ completedAt: string | null }[]>(W.admin, '/access-reviews');
    expect(reviews.filter((r) => r.completedAt === null)).toHaveLength(
      shown.get('access_review') ?? 0,
    );
    const amazon = await get<{ accounts: { metrics: { band: string | null }[] }[] }>(
      W.admin,
      '/account-health/amazon',
    );
    const atRisk = amazon.accounts.filter((a) =>
      a.metrics.some((m) => m.band === 'at_risk' || m.band === 'critical'),
    );
    expect(atRisk).toHaveLength(shown.get('amazon_health') ?? 0);
    const ebay = await get<{ accounts: { current: { level: string } | null }[] }>(
      W.admin,
      '/account-health/ebay',
    );
    expect(ebay.accounts.filter((a) => a.current?.level === 'below_standard')).toHaveLength(
      shown.get('ebay_health') ?? 0,
    );
    const connections = await get<{ items: { status: string }[] }>(W.admin, '/connections');
    expect(connections.items.filter((c) => c.status === 'needs_reauth')).toHaveLength(
      shown.get('authorisation_lost') ?? 0,
    );

    expect(home.reminders).toMatchObject({
      count: { total: 2, capped: false },
      items: [
        { title: 'Overdue', overdue: true },
        { title: 'Tonight', overdue: false },
      ],
    });
    expect(await total(W.admin, '/reminders?due=today')).toBe(2);
    expect(await total(W.admin, '/reminders')).toBe(3);
  });

  it('[HOME-1][EBAY-10] old eBay data: held by the revision limit, or not read for over 30 hours', async () => {
    const root = new pg.Pool({ connectionString: cluster.container.getConnectionUri(), max: 1 });
    const skusOf = async () =>
      (await get<{ items: { sku_id: string }[] }>(W.admin, '/stock?filter=ebay_stale')).items
        .length;
    const tile = async () =>
      (await get<HomeBody>(W.admin, '/home')).alerts.find((a) => a.kind === 'ebay_stale')?.count
        .total;
    const hold = (until: Date | null) =>
      root.query(
        `UPDATE app.listings SET revision_hold_until = $2
          WHERE workspace_id = $1 AND external_sku = 'L-1'`,
        [W.id, until],
      );
    // Read 7 hours ago: its age is on the screen, and it raises no alert.
    expect([await skusOf(), await tile()]).toEqual([1, 1]);
    try {
      await hold(new Date(NOW.getTime() + 3_600_000));
      expect([await skusOf(), await tile()]).toEqual([2, 2]);
      // eBay's day has ended since: nothing holds it any more.
      await hold(new Date(NOW.getTime() - 1_000));
      expect([await skusOf(), await tile()]).toEqual([1, 1]);
    } finally {
      await hold(null);
      await root.end();
    }
  });

  it("[HOME-1][HLT-4] Amazon's own account status counts, whatever the figures say", async () => {
    const repo = new AmazonHealthRepository(db.db);
    const at = { day: TODAY, now: NOW, parserVersion: 1 };
    const account = { channelAccountId: W.amazon, companyId: W.first };
    const card = (await inW((c) => repo.cards(c, {}, TODAY))).find(
      (c) => c.channelAccountId === W.amazon,
    );
    const before = card?.health;
    if (before === undefined) throw new Error('no health');
    const none = { value: null, from: null, to: null };
    const metrics = Object.fromEntries(
      AMAZON_HEALTH_METRICS.map((m) => [m, none]),
    ) as typeof before.metrics;
    const shown = async (status: 'normal' | 'at_risk' | 'deactivated') => {
      await inW((c) => repo.storeHealth(c, account, { status, rating: null, metrics }, at));
      const { alerts } = await get<HomeBody>(W.admin, '/home');
      return alerts.find((a) => a.kind === 'amazon_health')?.severity;
    };
    try {
      expect(await shown('deactivated')).toBe('critical');
      expect(await shown('at_risk')).toBe('warning');
      expect(await shown('normal')).toBeUndefined();
    } finally {
      await inW((c) =>
        repo.storeHealth(
          c,
          account,
          { status: before.status, rating: before.rating, metrics: before.metrics },
          at,
        ),
      );
    }
  });

  it('[HOME-2][HOME-1] the company switcher narrows the tile and its list alike', async () => {
    const home = await get<HomeBody>(W.admin, `/home?company_id=${W.second}`);
    expect(home.orders_today).toEqual([
      { provider: 'website', count: { total: 12, capped: false } },
    ]);
    expect(home.dispatch?.awaiting.total).toBe(0);
    expect(home.sales?.[0]).toMatchObject({ orders: 12 });
    // Stock and the reviews are the workspace's; the accounts of the first company are not here.
    expect(home.alerts.map((a) => a.kind)).toEqual(['low_stock', 'ebay_stale']);
    expect(home.tasks.map((t) => t.kind)).toEqual(['access_review']);
  });

  it('[HOME-2][PERM-3] without its tab a tile has no data at the API either', async () => {
    const empty = {
      orders_today: null,
      dispatch: null,
      sales: null,
      alerts: [],
      reminders: null,
      tasks: [],
    };
    expect(await get(W.none, '/home')).toMatchObject(empty);
    const packer = await get<HomeBody>(W.packer, '/home');
    expect(packer).toMatchObject({ dispatch: null, sales: null, reminders: null });
    expect(packer.orders_today).toHaveLength(3);
    expect(packer.alerts.map((a) => a.kind)).toEqual(['oversold']);
    expect(packer.tasks.map((t) => t.kind)).toEqual(['address_shortened']);
    const shipper = await get<HomeBody>(W.shipper, '/home');
    expect(shipper).toMatchObject({ ...empty, dispatch: { awaiting: { total: 3 } } });
    expect((await send(W.shipper, '/home/orders-today?provider=amazon')).statusCode).toBe(403);
    expect((await send(W.packer, '/forecasting')).statusCode).toBe(403);
  });

  it('[HOME-2][TEN-5] a user of one company has the figures of that company alone', async () => {
    const home = await get<HomeBody>(W.single, '/home');
    expect(home.orders_today).toEqual([
      { provider: 'website', count: { total: 12, capped: false } },
    ]);
    expect(home.dispatch?.awaiting.total).toBe(0);
    expect(home.sales?.[0]).toMatchObject({ orders: 12 });
    // Nothing of the first company's accounts, nor an admin's alert or review. The stock and its
    // listings are the workspace's, in the tile as in the list (INV-1).
    expect(home.alerts.map((a) => a.kind)).toEqual(['low_stock', 'ebay_stale']);
    expect(home.tasks).toEqual([]);
    expect(await total(W.single, '/stock?filter=ebay_stale')).toBe(1);
    for (const url of ['/home?', '/home/orders-today?provider=amazon&']) {
      expect((await send(W.single, `${url}company_id=${W.first}`)).statusCode, url).toBe(404);
      expect((await send(W.admin, `${url}company_id=${randomUUID()}`)).statusCode, url).toBe(404);
    }
  });

  it('[HOME-3] the quick view: the 10 latest of today, newest first, and no buyer', async () => {
    const view = await get<{ items: Record<string, unknown>[]; count: Capped }>(
      W.admin,
      '/home/orders-today?provider=website',
    );
    expect(view.items.map((i) => i.order_ref)).toEqual(
      [12, 11, 10, 9, 8, 7, 6, 5, 4, 3].map((i) => `S-${String(i).padStart(2, '0')}`),
    );
    expect(view.count).toEqual({ total: 12, capped: false });
    for (const item of view.items) {
      expect(Object.keys(item).sort()).toEqual([
        'company_id',
        'id',
        'order_ref',
        'placed_at',
        'status',
        'total_gross_pence',
      ]);
    }
    // 23:50 in London is yesterday; a cancelled order is in the list, and so in the count.
    const amazon = await get<{ items: { order_ref: string }[]; count: Capped }>(
      W.packer,
      `/home/orders-today?provider=amazon&company_id=${W.first}`,
    );
    expect(amazon.items.map((i) => i.order_ref)).toEqual(['A-2', 'A-1']);
    expect(amazon.count.total).toBe(2);
    const carrier = await get<{ items: unknown[] }>(W.admin, '/home/orders-today?provider=evri');
    expect(carrier.items).toEqual([]);
  });

  it('[FC-1] the list by view, with its counts, and all of it as an audited CSV', async () => {
    const page = await get<{ items: Record<string, unknown>[]; counts: object; total: number }>(
      W.admin,
      '/forecasting',
    );
    expect(page.counts).toEqual({ now: 1, reorder: 1, needs_settings: 1, all: 3 });
    expect(page.items).toMatchObject([
      {
        sku: 'CUP',
        available: 0,
        velocity_7: 2,
        velocity_30: 2,
        days_of_cover: 0,
        lead_time_days: 7,
        safety_days: 3,
        target_cover_days: 30,
        urgency: 'now',
      },
    ]);
    const asks = await get<{ items: object[] }>(W.admin, '/forecasting?view=needs_settings');
    expect(asks.items).toMatchObject([
      { sku: '=PAN', reorder_point: null, suggested_quantity: null, urgency: 'needs_settings' },
    ]);
    const found = await get(W.admin, '/forecasting?view=all&q=new');
    expect(found).toMatchObject({ total: 1, counts: { now: 0, all: 1 } });
    expect((await get(W.admin, '/forecasting?view=all&page=2')).items).toEqual([]);

    const res = await send(W.admin, '/forecasting/export?view=all');
    expect(res.headers['content-type']).toBe('text/csv; charset=utf-8');
    const lines = res.payload.slice(1).trimEnd().split('\r\n');
    expect(lines[0]).toBe(
      'sku,title,available,units_per_day_7_days,units_per_day_30_days,units_per_day_90_days,' +
        'units_per_day_blended,days_of_cover,lead_time_days,safety_days,reorder_point,' +
        'target_cover_days,suggested_order,urgency',
    );
    expect(lines).toHaveLength(4);
    // A code that starts like a formula is text in a spreadsheet.
    expect(res.payload).toContain("'=PAN");
    const log = await inW((c) =>
      new AuditLog(db.db).list(c, { action: 'export.created' }, { limit: 5 }),
    );
    expect(log.items[0]?.after).toEqual({ kind: 'forecast:all', row_count: 3 });
  });

  it('[HOME-1][CAP-7][CAP-2] a workspace at design volume opens in under 2 seconds', async () => {
    // Five weeks at 20,000 orders a week, 3,000 of them to ship, and 5,000 SKUs that all sold.
    const root = new pg.Pool({ connectionString: cluster.container.getConnectionUri(), max: 1 });
    const some = `generate_series(1, 100000) i`;
    const at = `($3::timestamptz - (i % 50000) * interval '1 minute')`;
    const day = `(${at} AT TIME ZONE 'Europe/London')::date`;
    const id = `md5('o' || i || $1::text)::uuid`;
    // Loads without triggers and foreign keys: the load is not what is timed.
    await root.query(`SET session_replication_role = replica`);
    await root.query(
      `INSERT INTO app.orders (workspace_id, id, company_id, channel_account_id, provider,
         external_order_id, pii_subject, status, raw_status, placed_at, source_updated_at, ship_by,
         tax_point_date, goods_pence, gross_pence, vat_pence, vat_recorded_at, stock_moves, origin,
         created_at, updated_at)
       SELECT $1::uuid, ${id}, $2::uuid, $4::uuid, 'amazon', 'B' || i, 'B' || i,
              CASE WHEN i % 50000 < 1500 THEN 'awaiting_dispatch' ELSE 'dispatched' END, 'raw',
              ${at}, ${at}, ${at} + interval '1 day', ${day}, 1200, 1200, 200, now(), false,
              'amazon', now(), now() FROM ${some}`,
      [W.id, W.first, NOW, W.amazon],
    );
    await root.query(
      `INSERT INTO app.order_lines (workspace_id, id, company_id, order_id, line_no,
         external_line_id, title, quantity, unit_gross_pence, line_gross_pence, vat_pence,
         vat_type, vat_rate_bp, snapshot_at, cogs_pence, provisional_rate_bp, stored_unmapped,
         created_at)
       SELECT $1::uuid, gen_random_uuid(), $2::uuid, ${id}, 1, '1', 'Item', 1, 1200, 1200, 200,
              'standard', 2000, now(), 300, 2000, false, now() FROM ${some}`,
      [W.id, W.first],
    );
    await root.query(
      `INSERT INTO app.vat_ledger (workspace_id, id, company_id, order_id, entry_key, kind,
         group_key, vat_type, rate_bp, provisional, gross_pence, vat_pence, net_pence,
         tax_point_date, period_date, created_at)
       SELECT $1::uuid, gen_random_uuid(), $2::uuid, ${id}, 'b' || i, 'sale', 'g', 'standard',
              2000, false, 1200, 200, 1000, ${day}, ${day}, now() FROM ${some}`,
      [W.id, W.first, NOW],
    );
    await root.query(
      `INSERT INTO app.master_skus (workspace_id, id, sku, title, short_description, weight_g,
         lead_time_days, safety_days, created_at, updated_at)
       SELECT $1::uuid, md5('s' || i || $1::text)::uuid, 'B-' || i, 'Item ' || i, 'Item', 1, 7, 3,
              $2::timestamptz - interval '400 days', now() FROM generate_series(1, 5000) i`,
      [W.id, NOW],
    );
    await root.query(
      `INSERT INTO app.stock_movements (workspace_id, id, master_sku_id, kind, source_kind,
         source_id, on_hand_change, reserved_change, on_hand_after, reserved_after, created_at)
       SELECT $1::uuid, gen_random_uuid(), md5('s' || (1 + i % 5000) || $1::text)::uuid, 'reserve',
              'order_line', 'b' || i, 0, 1, 0, 0,
              $2::timestamptz - (i % 129000) * interval '1 minute' FROM ${some}`,
      [W.id, NOW],
    );
    await root.query(`VACUUM ANALYZE`);
    await root.end();
    // The first read on a new connection takes about a second longer.
    await get(W.admin, '/home');
    const started = performance.now();
    const home = await get<HomeBody>(W.admin, '/home');
    const took = performance.now() - started;
    console.info(`home: ${String(Math.round(took))} ms`);
    expect(home.sales?.[2]?.orders).toBeGreaterThan(80_000);
    expect(home.dispatch?.awaiting.total).toBeGreaterThan(3_000);
    // CI's machines are slower and shared: there it only catches a plan that went wrong.
    expect(took).toBeLessThan(process.env['CI'] === undefined ? 2_000 : 8_000);
  }, 120_000);
});
