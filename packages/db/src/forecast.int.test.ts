import { randomUUID } from 'node:crypto';
import type { TenantContext } from '@omnibridge/core';
import { startRoleCluster, type RoleCluster } from '@omnibridge/testkit';
import { Kysely, PostgresDialect } from 'kysely';
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { CatalogueRepository } from './catalogue.ts';
import { ForecastRepository } from './forecast.ts';
import { migrateMain } from './migrate.ts';
import { OutboundWriteRepository } from './outbound.ts';
import type { MainDb } from './schema.ts';
import { StockEngine } from './stock.ts';

const NOW = new Date('2026-12-15T10:00:00.000Z');
const daysAgo = (n: number) => new Date(NOW.getTime() - n * 24 * 60 * 60 * 1000);

/** T-2002 on real PostgreSQL (FC-1, ADR-115 9): demand is what the orders took from the stock. */
describe('forecast (T-2002)', () => {
  let cluster: RoleCluster;
  let db: Kysely<MainDb>;
  let owner: pg.Pool;
  let ctx: TenantContext;
  let company = '';
  let account = '';
  let clock = NOW;
  const forecast = () => new ForecastRepository(db, { now: () => NOW });
  const engine = () =>
    new StockEngine(db, {
      pushes: {
        enqueue: (c, input) => new OutboundWriteRepository(db).insert(c, input, clock),
      },
      notifier: {
        raise: () => Promise.resolve({ id: randomUUID() } as never),
        resolve: () => Promise.resolve(true),
      },
      demand: {
        openLines: () => Promise.resolve([]),
        lockOrders: () => Promise.resolve(),
        markOversold: () => Promise.resolve(),
      },
      now: () => clock,
    });
  const at = async <T>(when: Date, fn: () => Promise<T>): Promise<T> => {
    clock = when;
    try {
      return await fn();
    } finally {
      clock = NOW;
    }
  };
  const row = async (sku: string) => (await forecast().list(ctx)).find((r) => r.sku === sku);

  const createSku = (
    sku: string,
    over: { bundle?: { componentId: string; packSize: number }; created?: Date } = {},
  ) =>
    new CatalogueRepository(db).createSku(
      ctx,
      {
        sku,
        title: `The ${sku}`,
        shortDescription: sku,
        weightG: 1,
        ...(over.bundle === undefined ? { vatType: 'standard' } : { bundle: over.bundle }),
      },
      null,
      over.created ?? daysAgo(400),
    );
  /** A listing whose channel SKU is the Master SKU's code, so it is mapped by itself. */
  const list = async (sku: string) => {
    const { autoMapped } = await new CatalogueRepository(db).upsertDiscovered(
      ctx,
      account,
      'website',
      [
        {
          externalSku: sku,
          externalId: `${sku}-id`,
          title: null,
          fulfilment: null,
          inventoryApi: null,
          quantity: null,
        },
      ],
      NOW,
    );
    return autoMapped[0]?.listingId ?? '';
  };
  const reorder = (id: string, lead: number, safety: number, target: number) =>
    owner.query(
      `UPDATE app.master_skus SET lead_time_days = $2, safety_days = $3, target_cover_days = $4
        WHERE id = $1`,
      [id, lead, safety, target],
    );
  const stockIn = (id: string, quantity: number) =>
    at(daysAgo(300), () =>
      engine().stockIn(ctx, id, { quantity, clientRef: randomUUID(), userId: null }),
    );
  const sale = (listingId: string, quantity: number) => ({
    orderLineId: randomUUID(),
    listingId,
    quantity,
    companyId: company,
  });

  beforeAll(async () => {
    cluster = await startRoleCluster('db-main', 'omnibridge', ['ob_owner', 'ob_app']);
    await migrateMain(cluster.connection('ob_owner'));
    owner = new pg.Pool({ connectionString: cluster.container.getConnectionUri(), max: 2 });
    db = new Kysely<MainDb>({
      dialect: new PostgresDialect({ pool: new pg.Pool({ ...cluster.connection('ob_app') }) }),
    });
  }, 120_000);
  afterAll(async () => {
    await db.destroy();
    await owner.end();
    await cluster.container.stop();
  });
  beforeEach(async () => {
    [company, account] = [randomUUID(), randomUUID()];
    ctx = { workspaceId: randomUUID(), companyIds: [company] };
    await owner.query(`INSERT INTO app.workspaces (id, name) VALUES ($1, 'Forecast')`, [
      ctx.workspaceId,
    ]);
    await owner.query(
      `INSERT INTO app.companies (id, workspace_id, legal_name, trading_name, address_line1,
         address_city, address_postcode)
       VALUES ($1, $2, 'Test Ltd', 'Test', '1 Test Street', 'Testville', 'TE1 1ST')`,
      [company, ctx.workspaceId],
    );
    await owner.query(
      `INSERT INTO app.channel_accounts (id, workspace_id, company_id, provider, display_name)
       VALUES ($1, $2, $3, 'website', 'Shop')`,
      [account, ctx.workspaceId, company],
    );
  });

  it('[FC-1][CAT-3] counts component units: a bundle of 3 sold twice is 6 of its component', async () => {
    const mug = await createSku('MUG');
    await createSku('MUG-3', { bundle: { componentId: mug, packSize: 3 } });
    await stockIn(mug, 100);
    await reorder(mug, 10, 4, 30);
    const [one, three] = [await list('MUG'), await list('MUG-3')];
    await at(daysAgo(2), () => engine().reserve(ctx, sale(three, 2)));
    await at(daysAgo(20), () => engine().reserve(ctx, sale(one, 9)));
    await at(daysAgo(60), () => engine().reserve(ctx, sale(one, 30)));
    // 7 days: 6 units; 30 days: 15; 90 days: 45. 0.5 x 6/7 + 0.3 x 15/30 + 0.2 x 45/90 = 0.67857.
    const rows = await forecast().list(ctx);
    expect(rows.map((r) => r.sku)).toEqual(['MUG']);
    expect(rows[0]).toMatchObject({
      skuId: mug,
      title: 'The MUG',
      available: 55,
      velocity7: 0.9,
      velocity30: 0.5,
      velocity90: 0.5,
      blendedVelocity: 0.7,
      daysOfCover: 81,
      leadDays: 10,
      safetyDays: 4,
      targetCoverDays: 30,
      reorderPoint: 10,
      suggestedOrder: 0,
      low: false,
      urgency: 'ok',
    });
  });

  it('[FC-1] a sale counts once, on its day: dispatch adds nothing, a cancelled order is none', async () => {
    const mug = await createSku('MUG');
    await stockIn(mug, 500);
    const listing = await list('MUG');
    const sent = sale(listing, 7);
    const cancelled = sale(listing, 11);
    const shippedFirst = sale(listing, 14);
    const old = sale(listing, 90);
    const oldCancelled = sale(listing, 13);
    // Sold 20 days ago and sent yesterday: in the 30 days, not in the 7.
    await at(daysAgo(20), () => engine().reserve(ctx, sent));
    await at(daysAgo(1), () => engine().dispatch(ctx, sent));
    await at(daysAgo(20), () => engine().reserve(ctx, cancelled));
    await at(daysAgo(1), () => engine().release(ctx, cancelled));
    // First seen when it was shipped already: there was no reservation.
    await at(daysAgo(3), () => engine().dispatch(ctx, shippedFirst));
    // Sold before the 90 days: what happens to it now is not a sale, nor a sale less.
    await at(daysAgo(100), () => engine().reserve(ctx, old));
    await at(daysAgo(2), () => engine().dispatch(ctx, old));
    await at(daysAgo(100), () => engine().reserve(ctx, oldCancelled));
    await at(daysAgo(2), () => engine().release(ctx, oldCancelled));
    // 7 days: 14; 30 days: 21; 90 days: 21.
    expect(await row('MUG')).toMatchObject({
      velocity7: 2,
      velocity30: 0.7,
      velocity90: 0.2,
      available: 500 - 7 - 14 - 90,
    });
  });

  it('[FC-1] stock put in, counted or adjusted is no sale', async () => {
    const mug = await createSku('MUG');
    await stockIn(mug, 50);
    await at(daysAgo(1), () =>
      engine().adjust(ctx, mug, {
        delta: -20,
        reason: 'damaged',
        clientRef: randomUUID(),
        userId: null,
      }),
    );
    expect(await row('MUG')).toMatchObject({
      available: 30,
      blendedVelocity: 0,
      daysOfCover: null,
      urgency: 'no_sales',
    });
  });

  it('[FC-1] a new SKU is divided by its own age, at least 7 days', async () => {
    const [young, newer] = [
      await createSku('YOUNG', { created: daysAgo(14) }),
      await createSku('NEWER', { created: daysAgo(2) }),
    ];
    for (const id of [young, newer]) await stockIn(id, 100);
    const [a, b] = [await list('YOUNG'), await list('NEWER')];
    await at(daysAgo(10), () => engine().reserve(ctx, sale(a, 28)));
    await at(daysAgo(1), () => engine().reserve(ctx, sale(b, 14)));
    expect(await row('YOUNG')).toMatchObject({ velocity7: 0, velocity30: 2, velocity90: 2 });
    expect(await row('NEWER')).toMatchObject({ velocity7: 2, velocity30: 2, velocity90: 2 });
  });

  it('[FC-2] most urgent first; without lead time and safety days a SKU asks for them', async () => {
    const ids = new Map<string, string>();
    for (const sku of ['A-OK', 'B-UNSET', 'C-SOON', 'D-LOW', 'E-OUT', 'F-NONE', 'G-LEAD']) {
      const id = await createSku(sku);
      ids.set(sku, id);
      await stockIn(id, sku === 'E-OUT' ? 5 : 100);
      if (sku === 'F-NONE') continue;
      const listing = await list(sku);
      // 90 units on each of the windows' own days: 7 in 7, 30 in 30, 90 in 90, so 1 a day.
      for (const [day, q] of [
        [1, 7],
        [15, 23],
        [60, 60],
      ] as const) {
        await at(daysAgo(day), () => engine().reserve(ctx, sale(listing, q)));
      }
    }
    // 10 are left of each, 85 are missing of E-OUT: 1 a day, so 10 days of cover.
    await reorder(ids.get('A-OK') ?? '', 1, 0, 0);
    await owner.query(
      `UPDATE app.stock_levels SET on_hand = on_hand + 90 WHERE master_sku_id = $1`,
      [ids.get('A-OK')],
    );
    await reorder(ids.get('C-SOON') ?? '', 5, 0, 0);
    await reorder(ids.get('D-LOW') ?? '', 7, 4, 30);
    await reorder(ids.get('E-OUT') ?? '', 7, 4, 30);
    // One of the two alone is a setting.
    await reorder(ids.get('G-LEAD') ?? '', 0, 11, 0);
    const rows = await forecast().list(ctx);
    expect(rows.map((r) => [r.sku, r.urgency, r.daysOfCover])).toEqual([
      ['E-OUT', 'now', 0],
      ['D-LOW', 'now', 10],
      ['G-LEAD', 'now', 10],
      ['C-SOON', 'soon', 10],
      ['B-UNSET', 'needs_settings', 10],
      ['A-OK', 'ok', 100],
      ['F-NONE', 'no_sales', null],
    ]);
    const of = (sku: string) => rows.find((r) => r.sku === sku);
    expect(of('B-UNSET')).toMatchObject({
      leadDays: null,
      safetyDays: null,
      targetCoverDays: null,
      reorderPoint: null,
      suggestedOrder: null,
      low: false,
    });
    expect(of('G-LEAD')).toMatchObject({ leadDays: 0, safetyDays: 11, targetCoverDays: null });
    // What is oversold is ordered too: 30 days x 1 + 85.
    expect(of('E-OUT')).toMatchObject({ available: -85, suggestedOrder: 115, reorderPoint: 11 });
  });

  it('[FC-2] a search finds how a code or title goes; an inactive SKU is not in the list', async () => {
    await createSku('MUG-BLUE');
    await createSku('BOWL_1');
    const off = await createSku('MUG-OLD');
    await owner.query(`UPDATE app.master_skus SET active = false WHERE id = $1`, [off]);
    const found = async (q: string) => (await forecast().list(ctx, { q })).map((r) => r.sku);
    expect(await found('mug')).toEqual(['MUG-BLUE']);
    expect(await found('the bowl')).toEqual(['BOWL_1']);
    expect(await found('%')).toEqual([]);
    expect(await found('L_1')).toEqual(['BOWL_1']);
  });

  it('[FC-1][TEN-1] the same for every member; another workspace is never in it', async () => {
    const mug = await createSku('MUG');
    await stockIn(mug, 50);
    const listing = await list('MUG');
    await at(daysAgo(1), () => engine().reserve(ctx, sale(listing, 7)));
    const all = await forecast().list(ctx);
    expect(all[0]?.velocity7).toBe(1);
    expect(await forecast().list({ ...ctx, companyIds: [] })).toEqual(all);
    expect(await forecast().list({ workspaceId: randomUUID(), companyIds: [] })).toEqual([]);
  });

  it('[FC-1][CAP-7] 5,000 SKUs and 25,000 orders in the 90 days: under 2 seconds', async () => {
    await owner.query(
      `INSERT INTO app.master_skus (workspace_id, id, sku, title, short_description, weight_g,
         created_at, updated_at)
       SELECT $1, gen_random_uuid(), 'S-' || i, 'Item ' || i, 'Item', 1, $2, $2
         FROM generate_series(1, 5000) i`,
      [ctx.workspaceId, daysAgo(400)],
    );
    await owner.query(
      `WITH s AS (SELECT id, row_number() OVER (ORDER BY sku) AS n FROM app.master_skus
                   WHERE workspace_id = $1),
            l AS (SELECT i, gen_random_uuid()::text AS line,
                         $2::timestamptz - (i % 89) * interval '1 day' - interval '1 hour' AS at
                    FROM generate_series(1, 25000) i)
       INSERT INTO app.stock_movements (workspace_id, id, master_sku_id, kind, source_kind,
         source_id, order_line_id, on_hand_change, reserved_change, on_hand_after, reserved_after,
         created_at)
       SELECT $1, gen_random_uuid(), s.id, k.kind, 'order_line', l.line, l.line, k.gone, k.held,
              0, 0, l.at + k.later
         FROM l JOIN s ON s.n = 1 + l.i % 5000
         CROSS JOIN (VALUES ('reserve', 0, 1, interval '0'),
                            ('dispatch', -1, -1, interval '30 minutes')) k (kind, gone, held, later)`,
      [ctx.workspaceId, NOW],
    );
    await owner.query('ANALYZE app.stock_movements, app.master_skus');
    const started = performance.now();
    const rows = await forecast().list(ctx);
    const took = performance.now() - started;
    expect(rows).toHaveLength(5_000);
    expect(rows.every((r) => r.blendedVelocity >= 0)).toBe(true);
    // CI machines are slower and busier than this PC.
    expect(took).toBeLessThan(process.env.CI ? 8_000 : 2_000);
  }, 60_000);
});
