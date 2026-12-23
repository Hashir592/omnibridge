import { randomUUID } from 'node:crypto';
import { pence, type TenantContext } from '@omnibridge/core';
import { startRoleCluster, type RoleCluster } from '@omnibridge/testkit';
import { Kysely, PostgresDialect } from 'kysely';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { CatalogueRepository } from './catalogue.ts';
import { migrateMain } from './migrate.ts';
import { OrderIngest, type IncomingOrder } from './orders.ts';
import { OutboundWriteRepository } from './outbound.ts';
import type { MainDb } from './schema.ts';
import { ShipmentRefused, ShippingRepository, type LabelPorts } from './shipping.ts';
import { StockEngine } from './stock.ts';

const T0 = new Date('2026-11-28T10:00:00.000Z');
const HOUR = 3_600_000;

interface Notice {
  op: 'raise' | 'resolve';
  type: string;
  id: string;
}

/**
 * The shipping desk and the tracking loop in db-main (T-1202: SHP-1, SHP-3, SHP-4, SHP-5, SHP-8,
 * TRK-1 to TRK-3, AT-13; ADR-089 3). A label dispatches its orders once, queues one tracking push
 * per member held for the workspace's window, and a void before any push is sent undoes it all.
 */
describe('dispatch, tracking and the desk in db-main (T-1202)', () => {
  let cluster: RoleCluster;
  let db: Kysely<MainDb>;
  let pool: pg.Pool;
  let root: pg.Pool;
  let clock = T0;
  let writes: OutboundWriteRepository;
  let catalogue: CatalogueRepository;
  let engine: StockEngine;
  let repo: ShippingRepository;
  let ingest: OrderIngest;
  const notices: Notice[] = [];
  const expiries: { orderId: string; reason: string }[] = [];
  const cancellations: { orderId: string; piiSubject: string }[] = [];
  const ports: LabelPorts = {
    validService: (_p, code) => ['standard', 'signature', 'next_day'].includes(code),
    queue: () => Promise.resolve(),
  };
  const notifier = {
    raise: (_ctx: TenantContext, input: { type: string; record: { id: string } }) => {
      notices.push({ op: 'raise', type: input.type, id: input.record.id });
      return Promise.resolve({ id: randomUUID(), created: true, reopened: false } as never);
    },
    resolve: (_ctx: TenantContext, type: string, record: { id: string }) => {
      notices.push({ op: 'resolve', type, id: record.id });
      return Promise.resolve(true);
    },
  };

  interface World {
    workspaceId: string;
    a: string;
    b: string;
    evri: string;
    ebayA: string;
    ebayB: string;
    webA: string;
    sku: string;
    listings: { ebayA: string; ebayB: string; webA: string };
    all: TenantContext;
  }

  const world = async (): Promise<World> => {
    const workspaceId = randomUUID();
    await root.query(`INSERT INTO app.workspaces (id, name) VALUES ($1, 'Desk')`, [workspaceId]);
    const company = async () => {
      const id = randomUUID();
      await root.query(
        `INSERT INTO app.companies (id, workspace_id, legal_name, trading_name, address_line1,
                                    address_city, address_postcode)
         VALUES ($1, $2, 'S Ltd', 'S', '1 Road', 'Town', 'TE1 1ST')`,
        [id, workspaceId],
      );
      return id;
    };
    const a = await company();
    const b = await company();
    const account = async (companyId: string, provider: string) => {
      const id = randomUUID();
      await root.query(
        `INSERT INTO app.channel_accounts (id, workspace_id, company_id, provider, display_name)
         VALUES ($1, $2, $3, $4, $5)`,
        [id, workspaceId, companyId, provider, `${provider} ${companyId.slice(0, 4)}`],
      );
      return id;
    };
    const evri = await account(a, 'evri');
    const ebayA = await account(a, 'ebay');
    const ebayB = await account(b, 'ebay');
    const webA = await account(a, 'website');
    const all: TenantContext = { workspaceId, companyIds: [a, b] };
    const sku = await catalogue.createSku(
      all,
      {
        sku: 'MOCK-SKU-1',
        title: 'Mock item',
        shortDescription: 'Mock item',
        weightG: 300,
        vatType: 'standard',
      },
      null,
      clock,
    );
    const listing = async (accountId: string, provider: 'ebay' | 'website') => {
      const { autoMapped } = await catalogue.upsertDiscovered(
        all,
        accountId,
        provider,
        [
          {
            externalSku: 'MOCK-SKU-1',
            externalId: `${accountId}-1`,
            title: null,
            fulfilment: null,
            inventoryApi: null,
            quantity: null,
          },
        ],
        clock,
      );
      return autoMapped[0]?.listingId ?? '';
    };
    const listings = {
      ebayA: await listing(ebayA, 'ebay'),
      ebayB: await listing(ebayB, 'ebay'),
      webA: await listing(webA, 'website'),
    };
    await engine.stockIn(all, sku, { quantity: 50, clientRef: randomUUID(), userId: null });
    return { workspaceId, a, b, evri, ebayA, ebayB, webA, sku, listings, all };
  };

  let refs = 0;
  interface Order {
    id: string;
    ref: string;
    lines: { id: string; ext: string }[];
  }
  /** An order with its lines, reserved as ingest does (INV-3). */
  const order = async (
    w: World,
    over: {
      company?: string;
      account?: string;
      provider?: 'ebay' | 'website' | 'amazon';
      listing?: string;
      quantities?: number[];
      placedAt?: Date;
      shipBy?: Date | null;
      status?: string;
      group?: string;
    } = {},
  ): Promise<Order> => {
    const id = randomUUID();
    const ref = `D${String((refs += 1)).padStart(5, '0')}`;
    const company = over.company ?? w.a;
    const account = over.account ?? w.ebayA;
    const provider = over.provider ?? 'ebay';
    const placed = over.placedAt ?? new Date(clock.getTime() - 2 * HOUR);
    await root.query(
      `INSERT INTO app.orders
         (workspace_id, id, company_id, provider, origin, channel_account_id, external_order_id,
          pii_subject, pii_ref, status, raw_status, placed_at, source_updated_at, tax_point_date,
          goods_pence, gross_pence, stock_moves, ship_by, order_group_id, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $4, $5::uuid, $6::text, $5::uuid::text || ':' || $6,
               gen_random_uuid(), $7, 'x', $8::timestamptz, $8::timestamptz,
               $8::timestamptz::date, 1499, 1499, true, $9, $10, now(), now())`,
      [
        w.workspaceId,
        id,
        company,
        provider,
        account,
        ref,
        over.status ?? 'awaiting_dispatch',
        placed,
        over.shipBy === undefined ? null : over.shipBy,
        over.group ?? null,
      ],
    );
    const listing = over.listing ?? w.listings.ebayA;
    const lines: Order['lines'] = [];
    for (const [i, qty] of (over.quantities ?? [2]).entries()) {
      const lineId = randomUUID();
      const ext = `${ref}-L${String(i + 1)}`;
      await root.query(
        `INSERT INTO app.order_lines
           (workspace_id, id, company_id, order_id, line_no, external_line_id, listing_id,
            external_sku, title, quantity, unit_gross_pence, line_gross_pence,
            provisional_rate_bp, stored_unmapped, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, 'MOCK-SKU-1', 'Mock item', $8, 500, $9, 2000,
                 false, now())`,
        [w.workspaceId, lineId, company, id, i + 1, ext, listing, qty, 500 * qty],
      );
      if ((over.status ?? 'awaiting_dispatch') === 'awaiting_dispatch') {
        await engine.reserve(w.all, {
          orderLineId: lineId,
          listingId: listing,
          quantity: qty,
          companyId: company,
        });
      }
      lines.push({ id: lineId, ext });
    }
    return { id, ref, lines };
  };

  /** Requests one label and answers its parcels as Evri would; returns the shipment. */
  const buy = async (w: World, o: Order, over: { lineIds?: string[] } = {}) => {
    const { batchId } = await repo.requestLabels(
      w.all,
      {
        userId: null,
        orders: [
          {
            orderId: o.id,
            carrierAccountId: w.evri,
            serviceCode: 'standard',
            parcels: [{ weightG: 700 }],
            ...over,
          },
        ],
      },
      ports,
    );
    const item = (await repo.batch(w.all, batchId))?.[0];
    return { shipmentId: item?.shipmentId ?? '', refusal: item?.refusal ?? null };
  };
  let barcodes = 0;
  const answer = async (w: World, shipmentId: string) => {
    for (const p of (await repo.work(w.all, shipmentId))?.parcels ?? []) {
      await repo.parcelSending(w.all, p.id);
      await repo.parcelAnswered(w.all, p.id, {
        state: 'created',
        barcode: `H00MOCK${String((barcodes += 1)).padStart(9, '0')}`,
      });
    }
    return repo.settle(w.all, shipmentId);
  };
  const levels = async (w: World) => {
    const { rows } = await root.query<{ on_hand: string; reserved: string }>(
      `SELECT on_hand, reserved FROM app.stock_levels WHERE workspace_id = $1 AND master_sku_id = $2`,
      [w.workspaceId, w.sku],
    );
    return { onHand: Number(rows[0]?.on_hand), reserved: Number(rows[0]?.reserved) };
  };
  const movements = async (lineId: string) =>
    (
      await root.query<{ kind: string }>(
        // Same-instant movements in lifecycle order (the test clock stands still within a step).
        `SELECT kind FROM app.stock_movements WHERE order_line_id = $1
          ORDER BY created_at, CASE kind WHEN 'reserve' THEN 1 WHEN 'dispatch' THEN 2 ELSE 3 END`,
        [lineId],
      )
    ).rows.map((r) => r.kind);
  const orderRow = async (id: string) =>
    (
      await root.query<{ status: string; dispatched_at: Date | null }>(
        `SELECT status, dispatched_at FROM app.orders WHERE id = $1`,
        [id],
      )
    ).rows[0];
  const pushes = async (shipmentId: string) =>
    (
      await root.query<{
        id: string;
        order_id: string;
        operation: string;
        state: string;
        payload: Record<string, unknown>;
        next_attempt_at: Date | null;
      }>(
        `SELECT w.id, so.order_id, w.operation, w.state, w.payload, w.next_attempt_at
           FROM app.shipment_orders so
           JOIN app.outbound_writes w ON w.workspace_id = so.workspace_id AND w.id = so.tracking_write_id
          WHERE so.shipment_id = $1 ORDER BY so.position`,
        [shipmentId],
      )
    ).rows;

  beforeAll(async () => {
    cluster = await startRoleCluster('db-main', 'omnibridge', ['ob_owner', 'ob_app']);
    await migrateMain(cluster.connection('ob_owner'));
    root = new pg.Pool({ connectionString: cluster.container.getConnectionUri(), max: 2 });
    pool = new pg.Pool({ ...cluster.connection('ob_app'), max: 6 });
    db = new Kysely<MainDb>({ dialect: new PostgresDialect({ pool }) });
    writes = new OutboundWriteRepository(db);
    catalogue = new CatalogueRepository(db);
    engine = new StockEngine(db, {
      pushes: { enqueue: (ctx, input) => writes.insert(ctx, input, clock) },
      notifier,
      now: () => clock,
    });
    repo = new ShippingRepository(db, {
      now: () => clock,
      dispatch: {
        stock: engine,
        tracking: { enqueue: (ctx, input) => writes.insert(ctx, input, clock) },
        piiExpiry: (_ctx, input) => {
          expiries.push(input);
          return Promise.resolve();
        },
        cancelPii: (_ctx, input) => {
          cancellations.push(input);
          return Promise.resolve();
        },
        notifier,
      },
    });
    // The channel's own word on an order arrives through ingest, as a poll or a push stores it.
    ingest = new OrderIngest(db, {
      catalogue,
      stock: engine,
      ports: {
        cancelPii: () => Promise.resolve(),
        shortenPii: () => Promise.resolve(),
        totalMismatch: () => Promise.resolve(),
        lateMapped: () => Promise.resolve(),
        regroup: () => Promise.resolve(),
        // As order-ingest's ports raise and resolve them.
        trackingEnded: async (ctx, input) => {
          await notifier.resolve(ctx, 'tracking.unconfirmed', { id: input.orderId });
        },
        cancelledAfterDispatch: async (ctx, input) => {
          await notifier.raise(ctx, {
            type: 'shipping.cancelled_after_dispatch',
            record: { id: input.orderId },
          });
        },
      },
      now: () => clock,
    });
  }, 300_000);

  /** An eBay order stored by ingest (stock reserved by it), as the channel first sends it. */
  const ingested = async (w: World) => {
    // Orders placed after the account was connected move stock (FA-16).
    await root.query(
      `UPDATE app.channel_accounts SET created_at = '2026-11-01T00:00:00Z' WHERE id = $1`,
      [w.ebayA],
    );
    const incoming: IncomingOrder = {
      externalId: `CH-${randomUUID().slice(0, 8)}`,
      rawStatus: 'NOT_STARTED/PAID',
      state: 'awaiting_dispatch',
      updatedAt: new Date(T0.getTime() - HOUR),
      placedAt: new Date(T0.getTime() - 2 * HOUR),
      paidAt: new Date(T0.getTime() - 2 * HOUR),
      shipBy: null,
      dispatchedAt: null,
      deliveredAt: null,
      cancelledAt: null,
      discount: pence(0n),
      shipping: pence(0n),
      channelTotal: null,
      shipToCountry: 'GB',
      fba: false,
      cancelRequested: false,
      lines: [
        {
          lineId: 'L1',
          sku: 'MOCK-SKU-1',
          quantity: 2,
          title: 'Mock item',
          linePrice: pence(1000n),
        },
      ],
      refunds: [],
      pii: { kind: 'stored', piiRef: randomUUID() },
    };
    await ingest.apply(w.all, w.ebayA, [incoming]);
    const { rows } = await root.query<{ id: string }>(
      `SELECT id FROM app.orders WHERE channel_account_id = $1 AND external_order_id = $2`,
      [w.ebayA, incoming.externalId],
    );
    const id = rows[0]?.id ?? '';
    const { rows: lines } = await root.query<{ id: string; external_line_id: string }>(
      `SELECT id, external_line_id FROM app.order_lines WHERE order_id = $1`,
      [id],
    );
    const o: Order = {
      id,
      ref: incoming.externalId,
      lines: lines.map((l) => ({ id: l.id, ext: l.external_line_id })),
    };
    /** The channel reports it shipped (the seller marked it on eBay). */
    const shippedOnChannel = (at: Date) =>
      ingest.apply(w.all, w.ebayA, [
        {
          ...incoming,
          state: 'dispatched',
          rawStatus: 'FULFILLED/PAID',
          dispatchedAt: at,
          updatedAt: new Date(clock.getTime() + 60_000),
        },
      ]);
    /** OmniBridge's own state read back with no change from the channel (a website refund). */
    const readBack = () =>
      ingest.apply(w.all, w.ebayA, [
        { ...incoming, state: 'dispatched', updatedAt: new Date(clock.getTime() + 60_000) },
      ]);
    /** The channel cancels it (eBay's buyer cancellation went through). */
    const cancelledOnChannel = () =>
      ingest.apply(w.all, w.ebayA, [
        {
          ...incoming,
          state: 'cancelled',
          rawStatus: 'NOT_STARTED/FULLY_REFUNDED',
          cancelledAt: clock,
          updatedAt: new Date(clock.getTime() + 60_000),
        },
      ]);
    return { o, shippedOnChannel, readBack, cancelledOnChannel };
  };

  afterAll(async () => {
    await db.destroy();
    await root.end();
    await cluster.container.stop();
  });

  it('[SHP-4][INV-3] a label dispatches its order: stock moves once per line, the deletion date moves, a repeat moves nothing', async () => {
    clock = T0;
    const w = await world();
    const o = await order(w, { quantities: [2] });
    expect(await levels(w)).toEqual({ onHand: 50, reserved: 2 });
    const { shipmentId } = await buy(w, o);
    expiries.length = 0;
    expect(await answer(w, shipmentId)).toBe('created');
    expect(await orderRow(o.id)).toEqual({ status: 'dispatched', dispatched_at: T0 });
    expect(await levels(w)).toEqual({ onHand: 48, reserved: 0 });
    expect(expiries).toEqual([{ orderId: o.id, reason: 'dispatch' }]);
    // The worker may settle again after a crash: nothing moves twice.
    expect(await repo.settle(w.all, shipmentId)).toBe('created');
    expect(await levels(w)).toEqual({ onHand: 48, reserved: 0 });
    expect(await movements(o.lines[0]?.id ?? '')).toEqual(['reserve', 'dispatch']);
    expect(expiries).toHaveLength(1);
    expect(await pushes(shipmentId)).toHaveLength(1);
  });

  it('[TRK-1][AT-13][SHP-9] every label queues one tracking push per member, held for the workspace window', async () => {
    clock = T0;
    const w = await world();
    const g = randomUUID();
    await root.query(
      `INSERT INTO app.order_groups (workspace_id, id, company_id, channel_account_id, state, created_at)
       VALUES ($1, $2, $3, $4, 'open', now())`,
      [w.workspaceId, g, w.a, w.ebayA],
    );
    // Placed a minute apart: the earlier is member 1.
    const m1 = await order(w, {
      group: g,
      quantities: [1],
      placedAt: new Date(T0.getTime() - HOUR),
    });
    const m2 = await order(w, {
      group: g,
      quantities: [3],
      placedAt: new Date(T0.getTime() - HOUR + 60_000),
    });
    const { batchId } = await repo.requestShipTogether(
      w.all,
      {
        userId: null,
        groupId: g,
        orderIds: [m1.id, m2.id],
        carrierAccountId: w.evri,
        serviceCode: 'standard',
        parcels: [{ weightG: 900 }],
      },
      ports,
    );
    const shipmentId = (await repo.batch(w.all, batchId))?.[0]?.shipmentId ?? '';
    await answer(w, shipmentId);
    const list = await pushes(shipmentId);
    expect(list.map((p) => [p.order_id, p.operation, p.state])).toEqual([
      [m1.id, 'ebay.shipping_fulfilment', 'pending'],
      [m2.id, 'ebay.shipping_fulfilment', 'pending'],
    ]);
    // Held for tracking_hold_minutes (default 30) after the label (ADR-089 3).
    for (const p of list) expect(p.next_attempt_at).toEqual(new Date(T0.getTime() + 30 * 60_000));
    // The same tracking number for every member; each member's own lines; IDs only (7a).
    const barcode = list[0]?.payload.trackingNumber;
    expect(list[1]?.payload).toEqual({
      orderId: m2.ref,
      lineItems: [{ lineItemId: m2.lines[0]?.ext, quantity: 3 }],
      trackingNumber: barcode,
      carrier: 'evri',
      shippedAt: T0.toISOString(),
    });
    // A website order's push is the website shipment call (TRK-1, ADR-088 5).
    const web = await order(w, { account: w.webA, provider: 'website', listing: w.listings.webA });
    const s2 = (await buy(w, web)).shipmentId;
    await answer(w, s2);
    expect((await pushes(s2)).map((p) => [p.operation, p.payload])).toEqual([
      [
        'website.shipment',
        {
          externalOrderId: web.ref,
          shipment: {
            carrier: 'evri',
            service: 'standard',
            trackingNumbers: [expect.stringMatching(/^H00MOCK/)],
            shippedAt: T0.toISOString(),
          },
        },
      ],
    ]);
    // With no hold, the push is due at once.
    await repo.putSettings(w.all, { ...(await repo.settings(w.all)), trackingHoldMinutes: 0 });
    const now = await order(w);
    const s3 = (await buy(w, now)).shipmentId;
    await answer(w, s3);
    expect((await pushes(s3))[0]?.next_attempt_at).toEqual(T0);
  });

  it('[AT-13][TRK-2][TRK-3] a push not confirmed 4 hours after the label raises one critical alert; confirming resolves it', async () => {
    clock = T0;
    const w = await world();
    const o = await order(w);
    const { shipmentId } = await buy(w, o);
    await answer(w, shipmentId);
    expect((await repo.tracking(w.all, o.id))?.map((p) => p.state)).toEqual(['pending']);
    notices.length = 0;
    clock = new Date(T0.getTime() + 4 * HOUR - 60_000);
    await repo.watch(w.all);
    expect(notices.filter((n) => n.type === 'tracking.unconfirmed')).toEqual([]);
    clock = new Date(T0.getTime() + 4 * HOUR + 60_000);
    await repo.watch(w.all);
    await repo.watch(w.all);
    expect(notices.filter((n) => n.type === 'tracking.unconfirmed')).toEqual([
      { op: 'raise', type: 'tracking.unconfirmed', id: o.id },
    ]);
    expect(await repo.orderFlags(w.all, o.id)).toContain('tracking_not_confirmed');
    // The channel takes it: Confirmed, and the alert resolves.
    const push = (await pushes(shipmentId))[0]?.id ?? '';
    await writes.sent(w.all, push, { accepted: 1 }, clock);
    await repo.trackingSettled(w.all, push);
    expect(notices.at(-1)).toEqual({ op: 'resolve', type: 'tracking.unconfirmed', id: o.id });
    expect((await repo.tracking(w.all, o.id))?.map((p) => p.state)).toEqual(['confirmed']);
    expect(await repo.orderFlags(w.all, o.id)).not.toContain('tracking_not_confirmed');
  });

  it('[SHP-5][INV-3][DEL-1] a void before any push is sent undoes the dispatch: status, one stock reversal per line, dispatched_at, the deletion date (ADR-089)', async () => {
    clock = T0;
    const w = await world();
    const o = await order(w, { quantities: [2, 1] });
    const { shipmentId } = await buy(w, o);
    await answer(w, shipmentId);
    expect(await levels(w)).toEqual({ onHand: 47, reserved: 0 });
    expiries.length = 0;
    notices.length = 0;
    clock = new Date(T0.getTime() + 10 * 60_000);
    const view = await repo.voidShipment(w.all, shipmentId);
    expect(view.status).toBe('voided');
    // TRK-2: whatever the void read, a watch that raced it never leaves the alert open.
    expect(notices).toContainEqual({ op: 'resolve', type: 'tracking.unconfirmed', id: o.id });
    expect(await orderRow(o.id)).toEqual({ status: 'awaiting_dispatch', dispatched_at: null });
    expect(await levels(w)).toEqual({ onHand: 50, reserved: 3 });
    for (const line of o.lines) {
      expect(await movements(line.id)).toEqual(['reserve', 'dispatch', 'dispatch_reversal']);
    }
    expect(expiries).toEqual([{ orderId: o.id, reason: 'void' }]);
    expect((await pushes(shipmentId)).map((p) => p.state)).toEqual(['cancelled']);
    // Labelled again, it dispatches again, once.
    clock = new Date(T0.getTime() + 20 * 60_000);
    const again = (await buy(w, o)).shipmentId;
    await answer(w, again);
    expect(await levels(w)).toEqual({ onHand: 47, reserved: 0 });
    expect(await movements(o.lines[0]?.id ?? '')).toEqual([
      'reserve',
      'dispatch',
      'dispatch_reversal',
      'dispatch',
    ]);
    expect(await repo.settle(w.all, again)).toBe('created');
    expect(await levels(w)).toEqual({ onHand: 47, reserved: 0 });
  });

  it('[SHP-5][TRK-2] once a push was tried, is on its way or was sent, the void is refused in plain words and nothing changes', async () => {
    clock = T0;
    const w = await world();
    const o = await order(w);
    const { shipmentId } = await buy(w, o);
    await answer(w, shipmentId);
    const push = (await pushes(shipmentId))[0]?.id ?? '';
    // A send that failed may still have reached the channel: tried once is as good as sent.
    for (const [state, attempts] of [
      ['pending', 1],
      ['sending', 0],
      ['sent', 1],
    ] as const) {
      await root.query(`UPDATE app.outbound_writes SET state = $2, attempts = $3 WHERE id = $1`, [
        push,
        state,
        attempts,
      ]);
      const err = await repo.voidShipment(w.all, shipmentId).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(ShipmentRefused);
      expect((err as ShipmentRefused).code).toBe('tracking_sent');
      expect((await orderRow(o.id))?.status).toBe('dispatched');
      expect(await levels(w)).toEqual({ onHand: 48, reserved: 0 });
    }
  });

  it('[SHP-5][TRK-2] a push that was ever tried keeps the void refused, even after an admin re-send', async () => {
    clock = T0;
    const w = await world();
    const o = await order(w);
    const { shipmentId } = await buy(w, o);
    await answer(w, shipmentId);
    const push = (await pushes(shipmentId))[0]?.id ?? '';
    // Seven timeouts (each may have reached eBay), then the dead letter.
    expect(await writes.claim(w.all, push, clock)).toBe(true);
    await writes.fail(w.all, push, { code: 'provider.timeout', attempted: true, at: clock });
    // An admin sends it again: pending, its attempts from 0; the worker has not claimed it yet.
    expect(await repo.resendTracking(w.all, push)).toMatchObject({ id: push });
    const err = await repo.voidShipment(w.all, shipmentId).catch((e: unknown) => e);
    expect((err as ShipmentRefused).code).toBe('tracking_sent');
    expect(await orderRow(o.id)).toMatchObject({ status: 'dispatched' });
    expect(await levels(w)).toEqual({ onHand: 48, reserved: 0 });
  });

  it('[SHP-4][SHP-5][INV-3] an order the channel reports shipped while its label is bought keeps the channel’s dispatch; the void is refused', async () => {
    clock = T0;
    const w = await world();
    const { o, shippedOnChannel } = await ingested(w);
    expect(await levels(w)).toEqual({ onHand: 50, reserved: 2 });
    const { shipmentId } = await buy(w, o);
    const channelDate = new Date(T0.getTime() - 60_000);
    await shippedOnChannel(channelDate);
    expect(await levels(w)).toEqual({ onHand: 48, reserved: 0 });
    expect(await answer(w, shipmentId)).toBe('created');
    // The label never re-dispatches or re-dates what the channel shipped.
    expect(await orderRow(o.id)).toEqual({ status: 'dispatched', dispatched_at: channelDate });
    const { rows } = await root.query<{ dispatched_at: Date | null }>(
      `SELECT dispatched_at FROM app.shipment_orders WHERE shipment_id = $1`,
      [shipmentId],
    );
    expect(rows).toEqual([{ dispatched_at: null }]);
    const err = await repo.voidShipment(w.all, shipmentId).catch((e: unknown) => e);
    expect((err as ShipmentRefused).code).toBe('tracking_sent');
    expect(await orderRow(o.id)).toEqual({ status: 'dispatched', dispatched_at: channelDate });
    expect(await levels(w)).toEqual({ onHand: 48, reserved: 0 });
    expect(await movements(o.lines[0]?.id ?? '')).toEqual(['reserve', 'dispatch']);
  });

  it('[TRK-1][AMZ-14] T-1801: an Amazon order’s label queues its shipment confirmation: its order item IDs, the tracking number, the carrier and one package reference', async () => {
    clock = T0;
    const w = await world();
    const amazonA = randomUUID();
    await root.query(
      `INSERT INTO app.channel_accounts (id, workspace_id, company_id, provider, display_name)
       VALUES ($1, $2, $3, 'amazon', 'amazon')`,
      [amazonA, w.workspaceId, w.a],
    );
    const { autoMapped } = await catalogue.upsertDiscovered(
      w.all,
      amazonA,
      'amazon',
      [
        {
          externalSku: 'MOCK-SKU-1',
          externalId: 'B0MOCK0001',
          title: null,
          fulfilment: 'mfn',
          inventoryApi: null,
          quantity: null,
        },
      ],
      clock,
    );
    const amz = await order(w, {
      account: amazonA,
      provider: 'amazon',
      listing: autoMapped[0]?.listingId ?? '',
      quantities: [2, 1],
    });
    const shipmentId = (await buy(w, amz)).shipmentId;
    await answer(w, shipmentId);
    const list = await pushes(shipmentId);
    expect(list.map((p) => [p.operation, p.state, p.payload])).toEqual([
      [
        'amazon.shipment_confirmation',
        'pending',
        {
          orderId: amz.ref,
          // Positive and numeric, as Amazon asks; the same on every attempt of this push.
          packageReferenceId: expect.stringMatching(/^[1-9][0-9]{0,9}$/) as string,
          items: amz.lines.map((l, i) => ({ orderItemId: l.ext, quantity: i === 0 ? 2 : 1 })),
          trackingNumber: expect.stringMatching(/^H00MOCK/) as string,
          carrier: 'evri',
          shippedAt: T0.toISOString(),
        },
      ],
    ]);
  });

  it('[SHP-4][SHP-5][INV-3] an order the channel reports shipped inside the tracking hold cannot be voided back', async () => {
    clock = T0;
    const w = await world();
    const { o, shippedOnChannel } = await ingested(w);
    const { shipmentId } = await buy(w, o);
    await answer(w, shipmentId);
    expect(await orderRow(o.id)).toEqual({ status: 'dispatched', dispatched_at: T0 });
    expect(await levels(w)).toEqual({ onHand: 48, reserved: 0 });
    // Ten minutes later, inside the 30-minute hold, the seller marks it shipped on eBay.
    clock = new Date(T0.getTime() + 10 * 60_000);
    await shippedOnChannel(new Date(T0.getTime() + 5 * 60_000));
    expect(await levels(w)).toEqual({ onHand: 48, reserved: 0 });
    const err = await repo.voidShipment(w.all, shipmentId).catch((e: unknown) => e);
    expect((err as ShipmentRefused).code).toBe('tracking_sent');
    expect((await orderRow(o.id))?.status).toBe('dispatched');
    expect(await levels(w)).toEqual({ onHand: 48, reserved: 0 });
    expect(await movements(o.lines[0]?.id ?? '')).toEqual(['reserve', 'dispatch']);
  });

  it('[SHP-5][INV-3] OmniBridge’s own dispatch read back unchanged is not the channel’s word: the void still undoes it', async () => {
    clock = T0;
    const w = await world();
    const { o, readBack } = await ingested(w);
    const { shipmentId } = await buy(w, o);
    await answer(w, shipmentId);
    // A website refund rebuilds the stored order (state dispatched) with the channel's old status.
    clock = new Date(T0.getTime() + 5 * 60_000);
    await readBack();
    const view = await repo.voidShipment(w.all, shipmentId);
    expect(view.status).toBe('voided');
    expect(await levels(w)).toEqual({ onHand: 50, reserved: 2 });
  });

  it('[SHP-5][TRK-1] a channel cancellation after auto-dispatch keeps it Dispatched, cancels its held push and raises one notice to stop the parcel and void the label (ADR-090 6)', async () => {
    clock = T0;
    const w = await world();
    const { o, cancelledOnChannel } = await ingested(w);
    const { shipmentId } = await buy(w, o);
    await answer(w, shipmentId);
    expect((await orderRow(o.id))?.status).toBe('dispatched');
    notices.length = 0;
    clock = new Date(T0.getTime() + 10 * 60_000);
    await cancelledOnChannel();
    // A later poll of the same cancellation raises nothing more.
    clock = new Date(T0.getTime() + 15 * 60_000);
    await cancelledOnChannel();
    expect((await orderRow(o.id))?.status).toBe('dispatched');
    expect((await pushes(shipmentId)).map((p) => p.state)).toEqual(['cancelled']);
    expect(notices.filter((n) => n.op === 'raise')).toEqual([
      { op: 'raise', type: 'shipping.cancelled_after_dispatch', id: o.id },
    ]);
    expect(notices).toContainEqual({ op: 'resolve', type: 'tracking.unconfirmed', id: o.id });
    // The user voids the label: the notice resolves with it.
    await repo.voidShipment(w.all, shipmentId);
    expect(notices).toContainEqual({
      op: 'resolve',
      type: 'shipping.cancelled_after_dispatch',
      id: o.id,
    });
  });

  it('[SHP-5][INV-3][DEL-1] voiding the label of an order the channel cancelled after dispatch moves it on to Cancelled: the stock comes back, the reservation is released and the buyer record is deleted (ADR-097 4)', async () => {
    clock = T0;
    const w = await world();
    const { o, cancelledOnChannel } = await ingested(w);
    const line = o.lines[0]?.id ?? '';
    const { shipmentId } = await buy(w, o);
    await answer(w, shipmentId);
    expect(await levels(w)).toEqual({ onHand: 48, reserved: 0 });
    const cancelledAt = new Date(T0.getTime() + 10 * 60_000);
    clock = cancelledAt;
    await cancelledOnChannel();
    expect((await orderRow(o.id))?.status).toBe('dispatched');
    cancellations.length = 0;
    expiries.length = 0;

    clock = new Date(T0.getTime() + 20 * 60_000);
    expect((await repo.voidShipment(w.all, shipmentId)).status).toBe('voided');
    expect(await orderRow(o.id)).toEqual({ status: 'cancelled', dispatched_at: null });
    const { rows } = await root.query<{ cancelled_at: Date | null; pii_subject: string }>(
      `SELECT cancelled_at, pii_subject FROM app.orders WHERE id = $1`,
      [o.id],
    );
    expect(rows[0]?.cancelled_at).toEqual(cancelledAt);
    // The two units come back on hand and none stays reserved for a cancelled order.
    expect(await levels(w)).toEqual({ onHand: 50, reserved: 0 });
    const kinds = await movements(line);
    expect(kinds.slice(0, 2)).toEqual(['reserve', 'dispatch']);
    expect(kinds.slice(2).sort()).toEqual(['dispatch_reversal', 'release']);
    // Deleted as for any cancellation; no new deletion date is worked out for it.
    expect(cancellations).toEqual([{ orderId: o.id, piiSubject: rows[0]?.pii_subject }]);
    expect(expiries).toEqual([]);

    // A later poll of the same cancellation moves nothing more.
    clock = new Date(T0.getTime() + 30 * 60_000);
    await cancelledOnChannel();
    expect((await orderRow(o.id))?.status).toBe('cancelled');
    expect(await levels(w)).toEqual({ onHand: 50, reserved: 0 });
    expect(await movements(line)).toHaveLength(4);
  });

  it('[INV-3] the stock movement kind rule is validated against every row', async () => {
    // 0063 added it NOT VALID; a later migration proves the existing rows (S4's F-07).
    const { rows } = await root.query<{ convalidated: boolean }>(
      `SELECT convalidated FROM pg_constraint WHERE conname = 'stock_movements_kind'`,
    );
    expect(rows).toEqual([{ convalidated: true }]);
  });

  it('[ORD-4][SHP-4] an address changed after the label holds the dispatch and the push until a user confirms the check', async () => {
    clock = T0;
    const w = await world();
    const o = await order(w);
    const { shipmentId } = await buy(w, o);
    // The buyer's record was corrected while the label was being bought (ADR-081).
    await root.query(`UPDATE app.orders SET address_changed_after_label = true WHERE id = $1`, [
      o.id,
    ]);
    await answer(w, shipmentId);
    expect((await orderRow(o.id))?.status).toBe('label_created');
    expect(await levels(w)).toEqual({ onHand: 50, reserved: 2 });
    expect(await pushes(shipmentId)).toEqual([]);
    expect(await repo.orderFlags(w.all, o.id)).toContain('address_changed_after_label');
    expect(await repo.confirmAddressCheck(w.all, o.id)).toBe(true);
    expect((await orderRow(o.id))?.status).toBe('dispatched');
    expect(await levels(w)).toEqual({ onHand: 48, reserved: 0 });
    expect(await pushes(shipmentId)).toHaveLength(1);
    // A second confirmation changes nothing.
    expect(await repo.confirmAddressCheck(w.all, o.id)).toBe(true);
    expect(await pushes(shipmentId)).toHaveLength(1);
  });

  it('[SHP-4][TRK-1] with auto-dispatch off the label stays Label created; its push is still queued', async () => {
    clock = T0;
    const w = await world();
    await repo.putSettings(w.all, { ...(await repo.settings(w.all)), autoDispatchOnLabel: false });
    const o = await order(w);
    const { shipmentId } = await buy(w, o);
    await answer(w, shipmentId);
    expect(await orderRow(o.id)).toEqual({ status: 'label_created', dispatched_at: null });
    expect(await levels(w)).toEqual({ onHand: 50, reserved: 2 });
    expect(await pushes(shipmentId)).toHaveLength(1);
  });

  it('[SHP-8] an eBay order ships some lines now and the rest later; a website order cannot', async () => {
    clock = T0;
    const w = await world();
    const o = await order(w, { quantities: [1, 2] });
    const [l1, l2] = o.lines;
    const first = await buy(w, o, { lineIds: [l1?.id ?? ''] });
    expect(first.refusal).toBeNull();
    await answer(w, first.shipmentId);
    // Only line 1 moved; the order still waits for the rest.
    expect((await orderRow(o.id))?.status).toBe('awaiting_dispatch');
    expect(await levels(w)).toEqual({ onHand: 49, reserved: 2 });
    expect((await pushes(first.shipmentId))[0]?.payload.lineItems).toEqual([
      { lineItemId: l1?.ext, quantity: 1 },
    ]);
    // A line already on a live label cannot be labelled again; a request for the order takes
    // the lines still open.
    expect((await buy(w, o, { lineIds: [l1?.id ?? ''] })).refusal).toBe('already_labelled');
    const second = await buy(w, o);
    expect(second.refusal).toBeNull();
    await answer(w, second.shipmentId);
    expect((await pushes(second.shipmentId))[0]?.payload.lineItems).toEqual([
      { lineItemId: l2?.ext, quantity: 2 },
    ]);
    expect((await buy(w, o)).refusal).toBe('already_labelled');
    expect((await orderRow(o.id))?.status).toBe('dispatched');
    expect(await levels(w)).toEqual({ onHand: 47, reserved: 0 });
    // The website shipment call has no lines: a partial label is refused there.
    const web = await order(w, {
      account: w.webA,
      provider: 'website',
      listing: w.listings.webA,
      quantities: [1, 1],
    });
    expect((await buy(w, web, { lineIds: [web.lines[0]?.id ?? ''] })).refusal).toBe(
      'partial_not_allowed',
    );
  });

  it('[SHP-1][SHP-2][TEN-5] the desk lists orders awaiting dispatch by ship-by, earliest first and none last, filtered, with a default weight', async () => {
    clock = T0;
    const w = await world();
    await repo.putSettings(w.all, { ...(await repo.settings(w.all)), packagingAllowanceG: 150 });
    const later = await order(w, { shipBy: new Date(T0.getTime() + 20 * HOUR) });
    const overdue = await order(w, { shipBy: new Date(T0.getTime() - 2 * HOUR) });
    const none = await order(w, { shipBy: null, quantities: [1, 2] });
    const ofB = await order(w, {
      company: w.b,
      account: w.ebayB,
      listing: w.listings.ebayB,
      shipBy: new Date(T0.getTime() + HOUR),
    });
    await order(w, { status: 'dispatched' });
    const labelled = await order(w, { shipBy: new Date(T0.getTime() - 5 * HOUR) });
    await buy(w, labelled);
    const page = { limit: 50, offset: 0 };
    const desk = await repo.desk(w.all, {}, page);
    expect(desk.rows.map((r) => r.orderId)).toEqual([overdue.id, ofB.id, later.id, none.id]);
    expect(desk.total).toBe(4);
    // 300 g per unit (3 units) plus the 150 g packaging allowance.
    expect(desk.rows.find((r) => r.orderId === none.id)).toMatchObject({
      itemCount: 3,
      defaultWeightG: 1050,
      partialDispatch: true,
    });
    expect((await repo.desk(w.all, { companyId: w.b }, page)).rows.map((r) => r.orderId)).toEqual([
      ofB.id,
    ]);
    expect(
      (await repo.desk(w.all, { shipBy: 'overdue' }, page)).rows.map((r) => r.orderId),
    ).toEqual([overdue.id]);
    // A child holding only company B sees B's orders only.
    const childB: TenantContext = { workspaceId: w.workspaceId, companyIds: [w.b] };
    expect((await repo.desk(childB, {}, page)).rows.map((r) => r.orderId)).toEqual([ofB.id]);
  });

  it('[SHP-1][AMZ-13][EBAY-11] the desk leaves out the orders of a deleted account', async () => {
    clock = T0;
    const w = await world();
    await order(w, { shipBy: new Date(T0.getTime() - 2 * HOUR) });
    const web = await order(w, { account: w.webA, provider: 'website', listing: w.listings.webA });
    await root.query(
      `INSERT INTO app.account_deletions
         (workspace_id, channel_account_id, company_id, deleted_at, deleted, kept)
       SELECT workspace_id, id, company_id, $2, '{}', '{}' FROM app.channel_accounts
        WHERE workspace_id = $1 AND provider = 'ebay'`,
      [w.workspaceId, T0],
    );
    const desk = await repo.desk(w.all, {}, { limit: 50, offset: 0 });
    expect(desk.rows.map((r) => r.orderId)).toEqual([web.id]);
    expect(desk).toMatchObject({ total: 1, counts: { all: 1, overdue: 0 } });
  });

  it('[DEL-1][NTF-1] an order neither dispatched nor cancelled 30 days after placement raises one warning; dispatch resolves it', async () => {
    clock = T0;
    const w = await world();
    const old = await order(w, { placedAt: new Date(T0.getTime() - 31 * 24 * HOUR) });
    await order(w, { placedAt: new Date(T0.getTime() - 29 * 24 * HOUR) });
    notices.length = 0;
    await repo.watch(w.all);
    await repo.watch(w.all);
    expect(notices.filter((n) => n.type === 'orders.not_dispatched')).toEqual([
      { op: 'raise', type: 'orders.not_dispatched', id: old.id },
    ]);
    const { shipmentId } = await buy(w, old);
    await answer(w, shipmentId);
    expect(notices.at(-1)).toEqual({ op: 'resolve', type: 'orders.not_dispatched', id: old.id });
    await repo.watch(w.all);
    expect(notices.filter((n) => n.type === 'orders.not_dispatched')).toHaveLength(2);
  });

  it('[AMZ-13][EBAY-11] an order kept from a deleted account raises no notice again', async () => {
    clock = T0;
    const w = await world();
    await order(w, { placedAt: new Date(T0.getTime() - 31 * 24 * HOUR) });
    await root.query(
      `INSERT INTO app.account_deletions
         (workspace_id, channel_account_id, company_id, deleted_at, deleted, kept)
       SELECT workspace_id, id, company_id, $2, '{}', '{}' FROM app.channel_accounts
        WHERE workspace_id = $1 AND provider = 'ebay'`,
      [w.workspaceId, T0],
    );
    notices.length = 0;
    expect(await repo.watch(w.all)).toMatchObject({ overdue: 0 });
    expect(notices).toEqual([]);
  });

  it('[TRK-2][TRK-3] a dead-lettered push shows Failed with its last error; an admin re-send makes it pending again', async () => {
    clock = T0;
    const w = await world();
    const o = await order(w);
    const { shipmentId } = await buy(w, o);
    await answer(w, shipmentId);
    const push = (await pushes(shipmentId))[0]?.id ?? '';
    expect(await repo.resendTracking(w.all, push)).toBe('not_failed');
    await root.query(
      `UPDATE app.outbound_writes SET state = 'failed', attempts = 7,
              last_error_code = 'provider.unavailable', updated_at = $2 WHERE id = $1`,
      [push, T0],
    );
    expect(await repo.tracking(w.all, o.id)).toEqual([
      expect.objectContaining({
        id: push,
        state: 'failed',
        attempts: 7,
        lastError: { code: 'provider.unavailable', at: T0 },
      }),
    ]);
    const again = await repo.resendTracking(w.all, push);
    expect(again).toMatchObject({ id: push, orderId: o.id, channelAccountId: w.ebayA });
    expect((await repo.tracking(w.all, o.id))?.[0]).toMatchObject({
      state: 'pending',
      attempts: 0,
    });
    // A voided label's push is never sent again.
    await root.query(`UPDATE app.outbound_writes SET state = 'failed' WHERE id = $1`, [push]);
    await root.query(`UPDATE app.shipment_orders SET live = false WHERE tracking_write_id = $1`, [
      push,
    ]);
    expect(await repo.resendTracking(w.all, push)).toBe('not_live');
    // Another workspace cannot see or re-send it.
    const other = await world();
    expect(await repo.resendTracking(other.all, push)).toBeUndefined();
    expect(await repo.tracking(other.all, o.id)).toBeUndefined();
  });
});
