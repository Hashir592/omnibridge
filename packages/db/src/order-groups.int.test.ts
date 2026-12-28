import { randomUUID } from 'node:crypto';
import { pence, type TenantContext } from '@omnibridge/core';
import { startRoleCluster, type RoleCluster } from '@omnibridge/testkit';
import { Kysely, PostgresDialect, sql } from 'kysely';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { CatalogueRepository } from './catalogue.ts';
import { DeletionLog } from './deletion.ts';
import { migrateMain } from './migrate.ts';
import { OrderGroupRefused, OrderReads } from './order-reads.ts';
import { OrderIngest, piiSubject, type IncomingOrder } from './orders.ts';
import type { MainDb } from './schema.ts';
import { ShippingRepository } from './shipping.ts';
import { withBoundTenant, withTenantTransaction } from './tenant.ts';
import { WorkspaceRepository } from './workspaces.ts';

const p = (n: number) => pence(BigInt(n));
const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Same-buyer groups on real PostgreSQL (ORD-9, C3.3, F-M10-end-07): a person's "not the same buyer"
 * and "remove" against a recompute on another connection.
 */
describe('same-buyer groups and recomputes at once (T-1004)', () => {
  let cluster: RoleCluster;
  let db: Kysely<MainDb>;
  let pool: pg.Pool;
  let root: pg.Pool;
  let ingest: OrderIngest;
  let reads: OrderReads;
  const now = new Date('2026-11-20T12:00:00Z');

  const world = async () => {
    const company = randomUUID();
    const ctx: TenantContext = { workspaceId: randomUUID(), companyIds: [company] };
    const account = randomUUID();
    await withTenantTransaction(db, ctx, async (trx) => {
      await sql`INSERT INTO app.workspaces (id, name) VALUES (${ctx.workspaceId}::uuid, 'Groups')`.execute(
        trx,
      );
      await sql`INSERT INTO app.companies (id, workspace_id, legal_name, trading_name, address_line1,
                                           address_city, address_postcode)
                VALUES (${company}::uuid, ${ctx.workspaceId}::uuid, 'G Ltd', 'G', '1 Road', 'Town', 'TE1 1ST')`.execute(
        trx,
      );
      await sql`INSERT INTO app.channel_accounts (id, workspace_id, company_id, provider, display_name)
                VALUES (${account}::uuid, ${ctx.workspaceId}::uuid, ${company}::uuid, 'ebay', 'eBay')`.execute(
        trx,
      );
    });
    return { ctx, company, account };
  };
  type World = Awaited<ReturnType<typeof world>>;

  const order = (n: number, over: Partial<IncomingOrder> = {}): IncomingOrder => ({
    externalId: `G-${randomUUID().slice(0, 8)}`,
    rawStatus: 'NOT_STARTED/PAID',
    state: 'awaiting_dispatch',
    updatedAt: new Date(Date.UTC(2026, 10, 20, 9, n)),
    placedAt: new Date(Date.UTC(2026, 10, 20, 9, n)),
    paidAt: new Date(Date.UTC(2026, 10, 20, 9, n)),
    shipBy: null,
    dispatchedAt: null,
    deliveredAt: null,
    cancelledAt: null,
    discount: p(0),
    shipping: p(0),
    channelTotal: null,
    shipToCountry: 'GB',
    fba: false,
    cancelRequested: false,
    lines: [{ lineId: 'L1', sku: null, quantity: 1, title: null, linePrice: p(1200) }],
    refunds: [],
    pii: { kind: 'stored', piiRef: randomUUID() },
    ...over,
  });
  /** Stores `n` orders of one buyer; returns them, their ids and the recompute's classes. */
  const sameBuyer = async (w: World, n: number) => {
    const orders = Array.from({ length: n }, (_, i) => order(i));
    await ingest.apply(w.ctx, w.account, orders);
    const classes = new Map(orders.map((o) => [piiSubject(w.account, o.externalId), 'buyer']));
    const rows = await links(w);
    return { orders, classes, ids: orders.map((o) => rows.get(o.externalId)?.id ?? '') };
  };
  const links = async (w: World) => {
    const { rows } = await withTenantTransaction(db, w.ctx, (trx) =>
      sql<{ id: string; external_order_id: string; order_group_id: string | null }>`
        SELECT id, external_order_id, order_group_id FROM app.orders`.execute(trx),
    );
    return new Map(rows.map((r) => [r.external_order_id, r]));
  };
  const groupIds = async (w: World) => [
    ...new Set([...(await links(w)).values()].map((r) => r.order_group_id)),
  ];
  const groups = async (w: World, state: string) => {
    const { rows } = await withTenantTransaction(db, w.ctx, (trx) =>
      sql<{ id: string }>`SELECT id FROM app.order_groups WHERE state = ${state}`.execute(trx),
    );
    return rows.map((r) => r.id);
  };
  const exclusions = async (w: World) => {
    const { rows } = await withTenantTransaction(db, w.ctx, (trx) =>
      sql<{ order_a: string; order_b: string; kind: string }>`
        SELECT order_a, order_b, kind FROM app.order_group_exclusions`.execute(trx),
    );
    return rows;
  };
  /** Reads on a connection of their own, stopped just after the first statement that matches. */
  const held = (statement: RegExp) => {
    let reached: () => void = () => undefined;
    const atStatement = new Promise<void>((r) => (reached = r));
    let release: () => void = () => undefined;
    const gate = new Promise<void>((r) => (release = r));
    const gated = {
      connect: async () => {
        const c = await pool.connect();
        return {
          release: () => {
            c.release();
          },
          query: async (text: string, params?: unknown[]) => {
            const res = await c.query(text, params);
            if (statement.test(text)) {
              reached();
              await gate;
            }
            return res;
          },
        };
      },
      end: () => Promise.resolve(),
    } as unknown as pg.Pool;
    const own = new Kysely<MainDb>({ dialect: new PostgresDialect({ pool: gated }) });
    return {
      reads: new OrderReads(own, { now: () => now }),
      atStatement,
      release: () => {
        release();
      },
    };
  };
  /** A recompute held just after it has read the exclusions. */
  const heldRecompute = async (w: World, classes: ReadonlyMap<string, string>) => {
    const h = held(/FROM app\.order_group_exclusions/);
    const done = h.reads.applyGroups(w.ctx, w.account, classes);
    await h.atStatement;
    return { done, release: h.release };
  };

  beforeAll(async () => {
    cluster = await startRoleCluster('db-main', 'omnibridge', ['ob_owner', 'ob_app']);
    await migrateMain(cluster.connection('ob_owner'));
    root = new pg.Pool({ connectionString: cluster.container.getConnectionUri(), max: 1 });
    pool = new pg.Pool({ ...cluster.connection('ob_app'), max: 8 });
    db = new Kysely<MainDb>({ dialect: new PostgresDialect({ pool }) });
    reads = new OrderReads(db, { now: () => now });
    ingest = new OrderIngest(db, {
      catalogue: new CatalogueRepository(db),
      ports: {
        cancelPii: () => Promise.resolve(),
        shortenPii: () => Promise.resolve(),
        totalMismatch: () => Promise.resolve(),
        lateMapped: () => Promise.resolve(),
        regroup: () => Promise.resolve(),
      },
      now: () => now,
    });
  }, 300_000);

  afterAll(async () => {
    await db.destroy();
    await root.end();
    await cluster.container.stop();
  });

  it('[ORD-9] a group dismissed while a recompute runs stays dismissed', async () => {
    const w = await world();
    const { classes } = await sameBuyer(w, 3);
    await reads.applyGroups(w.ctx, w.account, classes);
    const [groupId] = await groupIds(w);
    const run = await heldRecompute(w, classes);
    const dismissed = reads.dismissGroup(w.ctx, groupId ?? '');
    await pause(300);
    run.release();
    await run.done;
    expect(await dismissed).toEqual({ memberCount: 3 });
    expect(await groupIds(w)).toEqual([null]);
    expect(await groups(w, 'open')).toEqual([]);
    expect(await groups(w, 'dismissed')).toEqual([groupId]);
    expect(await exclusions(w)).toHaveLength(3);
    await reads.applyGroups(w.ctx, w.account, classes);
    expect(await groupIds(w)).toEqual([null]);
  });

  it('[ORD-9][AMZ-13][EBAY-11] a recompute that comes after its account was deleted groups nothing again', async () => {
    const w = await world();
    const { classes } = await sameBuyer(w, 2);
    await root.query(
      `INSERT INTO app.account_deletions
         (workspace_id, channel_account_id, company_id, deleted_at, deleted, kept)
       SELECT workspace_id, id, company_id, now(), '{}', '{}' FROM app.channel_accounts
        WHERE id = $1`,
      [w.account],
    );
    expect(await reads.applyGroups(w.ctx, w.account, classes)).toEqual({ groups: 0, full: [] });
    expect(await groups(w, 'open')).toEqual([]);
    expect(await groupIds(w)).toEqual([null]);
  });

  it('[ORD-9] a member removed while a recompute runs stays out', async () => {
    const w = await world();
    const { classes, ids, orders } = await sameBuyer(w, 3);
    await reads.applyGroups(w.ctx, w.account, classes);
    const [groupId] = await groupIds(w);
    const run = await heldRecompute(w, classes);
    const removed = reads.removeMember(w.ctx, groupId ?? '', ids[1] ?? '');
    await pause(300);
    run.release();
    await run.done;
    expect((await removed).group.members.map((m) => m.id)).toEqual([ids[0], ids[2]]);
    const after = async () => {
      const rows = await links(w);
      return orders.map((o) => rows.get(o.externalId)?.order_group_id ?? null);
    };
    expect(await after()).toEqual([groupId, null, groupId]);
    await reads.applyGroups(w.ctx, w.account, classes);
    expect(await after()).toEqual([groupId, null, groupId]);
  });

  it('[ORD-9] a recompute that starts while a dismissal is open waits for it', async () => {
    const w = await world();
    const { classes } = await sameBuyer(w, 2);
    await reads.applyGroups(w.ctx, w.account, classes);
    const [groupId] = await groupIds(w);
    const h = held(/INSERT INTO app\.order_group_exclusions/);
    const dismissed = h.reads.dismissGroup(w.ctx, groupId ?? '');
    await h.atStatement;
    let finished = false;
    const run = reads.applyGroups(w.ctx, w.account, classes).then(() => (finished = true));
    await pause(300);
    expect(finished).toBe(false);
    h.release();
    await Promise.all([dismissed, run]);
    expect(await groupIds(w)).toEqual([null]);
    expect(await groups(w, 'open')).toEqual([]);
  });

  it('[ORD-9] two recomputes of one account run one after the other, and build one group', async () => {
    const w = await world();
    const { classes } = await sameBuyer(w, 2);
    const first = await heldRecompute(w, classes);
    let finished = false;
    const second = reads.applyGroups(w.ctx, w.account, classes).then(() => (finished = true));
    await pause(300);
    expect(finished).toBe(false);
    first.release();
    await Promise.all([first.done, second]);
    const ids = await groupIds(w);
    expect(ids).toHaveLength(1);
    expect(ids[0]).not.toBeNull();
    expect(await groups(w, 'open')).toEqual(ids);
    expect(await groups(w, 'closed')).toEqual([]);
  });

  it('[ORD-9][INV-4] a page of orders and a recompute, dismissal or removal of their groups never deadlock', async () => {
    const seen: unknown[] = [];
    for (let run = 0; run < 6; run += 1) {
      const w = await world();
      const { classes, orders, ids } = await sameBuyer(w, 12);
      await reads.applyGroups(w.ctx, w.account, classes);
      const [groupId = ''] = await groupIds(w);
      const gone = [...orders]
        .reverse()
        .map((o): IncomingOrder => ({ ...o, rawStatus: 'SEEN', updatedAt: now }));
      const act = [
        () => reads.dismissGroup(w.ctx, groupId ?? ''),
        () => reads.removeMember(w.ctx, groupId ?? '', ids[0] ?? ''),
        () => reads.applyGroups(w.ctx, w.account, new Map()),
      ][run % 3];
      const done = await Promise.allSettled([ingest.apply(w.ctx, w.account, gone), act?.()]);
      for (const d of done)
        if (d.status === 'rejected') seen.push((d.reason as { code?: string }).code);
    }
    expect(seen).toEqual([]);
  });

  it('[ORD-9][INV-4] a recompute, dismissal or removal locks the account’s open orders before it changes any', async () => {
    for (const act of ['recompute', 'dismiss', 'remove'] as const) {
      const w = await world();
      const { classes, ids } = await sameBuyer(w, 3);
      await reads.applyGroups(w.ctx, w.account, classes);
      const groupId = (await groupIds(w))[0] ?? '';
      // Another buyer's order of the same account: none of the three changes it.
      const stranger = order(9);
      await ingest.apply(w.ctx, w.account, [stranger]);
      const strangerId = (await links(w)).get(stranger.externalId)?.id ?? '';
      let locked: () => void = () => undefined;
      const isLocked = new Promise<void>((r) => (locked = r));
      let unlock: () => void = () => undefined;
      const gate = new Promise<void>((r) => (unlock = r));
      // A page of orders holding it, as F-M10-end-10's lock order has a page do.
      const page = withTenantTransaction(db, w.ctx, async (trx) => {
        await sql`SELECT 1 FROM app.orders WHERE id = ${strangerId}::uuid FOR UPDATE`.execute(trx);
        locked();
        await gate;
      });
      await isLocked;
      let finished = false;
      const run = (
        act === 'recompute'
          ? reads.applyGroups(w.ctx, w.account, classes)
          : act === 'dismiss'
            ? reads.dismissGroup(w.ctx, groupId)
            : reads.removeMember(w.ctx, groupId, ids[1] ?? '')
      ).then(() => (finished = true));
      await pause(300);
      expect(finished, act).toBe(false);
      unlock();
      await Promise.all([page, run]);
      expect(finished, act).toBe(true);
    }
  });

  // ADR-086 (3): an erased buyer leaves the group at once, not at the account's next change.
  it('[ORD-9][DEL-1] a deletion that tombstones a grouped order names its account for a recompute, which takes it out', async () => {
    const w = await world();
    const { classes, orders } = await sameBuyer(w, 2);
    const loner = order(5, { pii: { kind: 'stored', piiRef: randomUUID() } });
    await ingest.apply(w.ctx, w.account, [loner]);
    await reads.applyGroups(w.ctx, w.account, classes);
    const [groupId = null] = (await groupIds(w)).filter((g) => g !== null);
    expect(groupId).not.toBeNull();
    const log = new DeletionLog(db);
    const run = (piiRef: string) =>
      log.record(
        w.ctx,
        {
          id: randomUUID(),
          trigger: 'erasure',
          scopeType: 'refs',
          scope: { type: 'refs', pii_refs: [piiRef] },
          channelAccountId: null,
          startedAt: now,
          finishedAt: now,
        },
        [{ piiRef, channelAccountId: w.account }],
      );
    // An order in no group names nothing.
    expect(await run(loner.pii.kind === 'stored' ? loner.pii.piiRef : '')).toEqual({
      regroup: [],
    });
    const first = orders[0]?.pii;
    expect(await run(first?.kind === 'stored' ? first.piiRef : '')).toEqual({
      regroup: [w.account],
    });
    await reads.applyGroups(w.ctx, w.account, classes);
    expect(await groupIds(w)).toEqual([null]);
    expect(await groups(w, 'closed')).toEqual([groupId]);
  });

  // F-M10-end-27 (G14): through removeMember itself, not a recompute that has emptied the group.
  it('[ORD-9] removing one of two members leaves a group of one, which closes', async () => {
    const w = await world();
    const { classes, ids } = await sameBuyer(w, 2);
    await reads.applyGroups(w.ctx, w.account, classes);
    const groupId = (await groupIds(w)).find((g) => g !== null) ?? '';
    expect(await reads.removeMember(w.ctx, groupId, ids[1] ?? '')).toMatchObject({
      memberCount: 1,
    });
    expect(await groupIds(w)).toEqual([null]);
    expect(await groups(w, 'open')).toEqual([]);
    expect(await groups(w, 'closed')).toEqual([groupId]);
  });

  it('[ORD-9] an order that is dispatched or cancelled leaves its group, and a group of one closes', async () => {
    for (const leaving of [
      { state: 'dispatched' as const, dispatchedAt: now },
      { state: 'cancelled' as const, cancelledAt: now },
    ]) {
      const w = await world();
      const { classes, orders } = await sameBuyer(w, 3);
      await reads.applyGroups(w.ctx, w.account, classes);
      const [groupId] = await groupIds(w);
      const leave = async (i: number) => {
        const o = orders[i];
        if (o === undefined) throw new Error('no order');
        await ingest.apply(w.ctx, w.account, [{ ...o, ...leaving, updatedAt: now }]);
        await reads.applyGroups(w.ctx, w.account, classes);
        const rows = await links(w);
        return orders.map((x) => rows.get(x.externalId)?.order_group_id ?? null);
      };
      expect(await leave(0)).toEqual([null, groupId, groupId]);
      expect(await groups(w, 'open')).toEqual([groupId]);
      expect(await leave(1)).toEqual([null, null, null]);
      expect(await groups(w, 'open')).toEqual([]);
      expect(await groups(w, 'closed')).toEqual([groupId]);
      const { rows } = await withTenantTransaction(db, w.ctx, (trx) =>
        sql<{ ended_at: Date | null }>`SELECT ended_at FROM app.order_groups`.execute(trx),
      );
      expect(rows.map((r) => r.ended_at)).toEqual([now]);
    }
  });

  it('[ORD-9] the workspace decides how near midnight two days still group, and a group holds 20', async () => {
    const w = await world();
    const at = (iso: string) => ({
      placedAt: new Date(iso),
      paidAt: new Date(iso),
      updatedAt: new Date(iso),
    });
    const evening = order(0, at('2026-11-18T22:00:00Z'));
    const night = order(0, at('2026-11-19T00:30:00Z'));
    await ingest.apply(w.ctx, w.account, [evening, night]);
    const classes = new Map(
      [evening, night].map((o) => [piiSubject(w.account, o.externalId), 'buyer']),
    );
    const grouped = async (hours: number) => {
      await new WorkspaceRepository(db).setGroupGraceHours(w.ctx, hours);
      return (await reads.applyGroups(w.ctx, w.account, classes)).groups;
    };
    expect(await grouped(3)).toBe(1);
    expect(await grouped(2)).toBe(0);
    expect(await groupIds(w)).toEqual([null]);
    const many = await world();
    const big = await sameBuyer(many, 21);
    const result = await reads.applyGroups(many.ctx, many.account, big.classes);
    const rows = [...(await links(many)).values()].filter((r) => r.order_group_id !== null);
    expect(rows).toHaveLength(20);
    expect(new Set(rows.map((r) => r.order_group_id)).size).toBe(1);
    // ADR-087: the full group is reported, so the recompute raises its one notice.
    expect(result.full).toEqual([
      { groupId: rows[0]?.order_group_id, companyId: expect.any(String) as string },
    ]);
  });

  it('[ORD-9] a group says what differs between its members, and the earliest ship-by', async () => {
    const w = await world();
    const by = (day: number) => new Date(Date.UTC(2026, 10, day, 9));
    const orders = [
      order(0, { shipBy: by(23) }),
      order(1, { shipBy: by(22) }),
      order(2, { shipBy: null }),
    ];
    await ingest.apply(w.ctx, w.account, orders);
    const classes = new Map(orders.map((o) => [piiSubject(w.account, o.externalId), 'buyer']));
    await reads.applyGroups(w.ctx, w.account, classes);
    const [groupId] = await groupIds(w);
    const view = await reads.group(w.ctx, groupId ?? '');
    expect(view).toMatchObject({
      state: 'open',
      channelAccountId: w.account,
      warnings: ['different_ship_by', 'unmapped'],
      earliestShipBy: by(22),
    });
    expect(view?.members.map((m) => [m.orderRef, m.status, m.shipBy])).toEqual(
      orders.map((o) => [o.externalId, 'awaiting_dispatch', o.shipBy]),
    );
    await withTenantTransaction(db, w.ctx, (trx) =>
      sql`UPDATE app.orders SET address_shortened = true, unmapped = false, ship_by = ${by(22)}
           WHERE external_order_id = ${orders[0]?.externalId ?? ''}`.execute(trx),
    );
    expect((await reads.group(w.ctx, groupId ?? ''))?.warnings).toEqual([
      'address_shortened',
      'unmapped',
    ]);
    const stranger: TenantContext = { workspaceId: w.ctx.workspaceId, companyIds: [randomUUID()] };
    expect(await reads.group(stranger, groupId ?? '')).toBeUndefined();
  });

  it('[ORD-9][SHP-1] the rows of Orders and the desk carry the warnings of the whole group, as the group itself does', async () => {
    const w = await world();
    const by = (day: number, hour = 9) => new Date(Date.UTC(2026, 10, day, hour));
    const orders = [
      order(0, { shipBy: by(23) }),
      order(1, { shipBy: by(22) }),
      order(2, { shipBy: null }),
    ];
    const loner = order(3);
    await ingest.apply(w.ctx, w.account, [...orders, loner]);
    const classes = new Map(orders.map((o) => [piiSubject(w.account, o.externalId), 'buyer']));
    await reads.applyGroups(w.ctx, w.account, classes);
    const [groupId = ''] = (await groupIds(w)).filter((g) => g !== null);
    const shipping = new ShippingRepository(db, { now: () => now });
    const page = { offset: 0, limit: 50 };
    const listed = async (f: Parameters<OrderReads['list']>[1] = {}) =>
      (await reads.list(w.ctx, f, page, 100)).items;
    const onDesk = async (f: Parameters<ShippingRepository['desk']>[1] = {}) =>
      (await shipping.desk(w.ctx, f, page)).rows;
    /** Every row's group as each read shows it: the group's own words, on every member. */
    const same = async () => {
      const view = await reads.group(w.ctx, groupId);
      for (const rows of [await listed(), await onDesk()]) {
        const groups = rows.map((x) => x.group).filter((g) => g !== null);
        expect(groups).toHaveLength(3);
        for (const g of groups) {
          expect(g).toMatchObject({
            id: groupId,
            warnings: view?.warnings,
            earliestShipBy: view?.earliestShipBy,
          });
        }
      }
      return view?.warnings;
    };
    expect(await same()).toEqual(['different_ship_by', 'unmapped']);
    // One day with two times is one ship-by date.
    await withTenantTransaction(db, w.ctx, (trx) =>
      sql`UPDATE app.orders SET address_shortened = (external_order_id = ${orders[0]?.externalId ?? ''}),
                 unmapped = false,
                 ship_by = CASE WHEN external_order_id = ${orders[0]?.externalId ?? ''}
                                THEN ${by(22, 17)}::timestamptz ELSE ${by(22)}::timestamptz END
           WHERE order_group_id IS NOT NULL`.execute(trx),
    );
    expect(await same()).toEqual(['address_shortened']);
    // A filter that hides the member with the flag hides neither the warning nor the earliest date.
    const [ref] = orders.slice(1).map((o) => o.externalId);
    expect((await listed({ q: ref }))[0]?.group).toMatchObject({
      hidden: 2,
      warnings: ['address_shortened'],
      earliestShipBy: by(22),
    });
    // "+N related order not shown" asks for the group itself.
    const refs = orders.map((o) => o.externalId).sort();
    expect((await listed({ groupId })).map((x) => x.orderRef).sort()).toEqual(refs);
    expect((await onDesk({ groupId })).map((x) => x.orderRef).sort()).toEqual(refs);
    expect(await listed({ groupId: randomUUID() })).toEqual([]);
    expect(await onDesk({ groupId: randomUUID() })).toEqual([]);
    await reads.dismissGroup(w.ctx, groupId);
    expect(await listed({ groupId })).toEqual([]);
  });

  it('[ORD-9][SHP-9] an order keeps the delivery service its buyer paid for, and a group says when two known ones differ', async () => {
    const w = await world();
    const a = order(0, { deliveryService: { code: 'STANDARD', level: 'standard' } });
    const b = order(1, { deliveryService: { code: 'SOMETHING_NEW', level: null } });
    const c = order(2);
    const orders = [a, b, c];
    await ingest.apply(w.ctx, w.account, orders);
    await reads.applyGroups(
      w.ctx,
      w.account,
      new Map(orders.map((o) => [piiSubject(w.account, o.externalId), 'buyer'])),
    );
    const [group] = await groupIds(w);
    const groupId = group ?? '';
    const shipping = new ShippingRepository(db, { now: () => now });
    const page = { offset: 0, limit: 50 };
    /** Each order's service, the same in the list, on the desk and on its own page. */
    const services = async () => {
      const listed = (await reads.list(w.ctx, {}, page, 100)).items;
      const desk = (await shipping.desk(w.ctx, {}, page)).rows;
      return Promise.all(
        orders.map(async (o) => {
          const row = listed.find((r) => r.orderRef === o.externalId);
          const of = row?.deliveryService;
          expect(desk.find((r) => r.orderRef === o.externalId)?.deliveryService).toEqual(of);
          expect((await reads.detail(w.ctx, row?.id ?? ''))?.deliveryService).toEqual(of);
          return of;
        }),
      );
    };
    const warned = async () => {
      const view = await reads.group(w.ctx, groupId);
      const listed = (await reads.list(w.ctx, {}, page, 100)).items;
      const desk = (await shipping.desk(w.ctx, {}, page)).rows;
      for (const r of [...listed, ...desk]) expect(r.group?.warnings).toEqual(view?.warnings);
      return view?.warnings.includes('different_service');
    };
    expect(await services()).toEqual([a.deliveryService, b.deliveryService, null]);
    // One is known, one is not, and one has none: nothing to tell apart.
    expect(await warned()).toBe(false);

    // The channel changes its mind, or says it later: the newest word it gives stands.
    const again = (o: IncomingOrder, hour: number, over: Partial<IncomingOrder>) =>
      ingest.apply(w.ctx, w.account, [
        { ...o, updatedAt: new Date(Date.UTC(2026, 10, 20, hour)), ...over },
      ]);
    await again(c, 11, { deliveryService: { code: 'FREE_STANDARD', level: 'standard' } });
    expect(await warned()).toBe(false);
    await again(b, 11, { deliveryService: { code: 'NEXT_DAY', level: 'next_day' } });
    expect(await warned()).toBe(true);
    // An older update, and a newer one that does not say, change nothing.
    await again(b, 10, { deliveryService: { code: 'STANDARD', level: 'standard' } });
    await again(b, 12, { deliveryService: null });
    await again(a, 12, {});
    // A new code without a level takes the old level with it.
    await again(c, 13, { deliveryService: { code: 'UNHEARD_OF', level: null } });
    expect(await services()).toEqual([
      { code: 'STANDARD', level: 'standard' },
      { code: 'NEXT_DAY', level: 'next_day' },
      { code: 'UNHEARD_OF', level: null },
    ]);
    expect(await warned()).toBe(true);
  });

  describe('an order that comes after its buyer’s label (C3.4)', () => {
    const shipping = () => new ShippingRepository(db, { now: () => now });
    /** What the recompute job does, with every order of `w` one buyer's. */
    const recompute = async (w: World, strangers: readonly string[] = []) => {
      const all = [
        ...(await reads.groupCandidates(w.ctx, w.account)),
        ...(await reads.labelledNearby(w.ctx, w.account)),
      ].map((c) => c.piiSubject);
      const away = new Set(strangers.map((s) => piiSubject(w.account, s)));
      await reads.applyGroups(
        w.ctx,
        w.account,
        new Map(all.map((s) => [s, away.has(s) ? s : 'buyer'])),
      );
    };
    const setStatus = (w: World, status: string, refs: readonly string[]) =>
      withTenantTransaction(db, w.ctx, (trx) =>
        sql`UPDATE app.orders SET status = ${status}
             WHERE external_order_id = ANY (${sql.val(refs)}::text[])`.execute(trx),
      );
    /** The earlier order each row names, on Orders and on the desk. */
    const named = async (w: World, ref: string) => {
      const listed = (await reads.list(w.ctx, { q: ref }, { offset: 0, limit: 5 }, 10)).items[0];
      const detail = await reads.detail(w.ctx, listed?.id ?? '');
      expect(detail?.sameBuyerDispatched).toEqual(listed?.sameBuyerDispatched);
      const desk = (await shipping().desk(w.ctx, {}, { offset: 0, limit: 50 })).rows.find(
        (r) => r.orderRef === ref,
      );
      if (desk !== undefined) {
        expect(desk.sameBuyerDispatched).toEqual(listed?.sameBuyerDispatched);
      }
      return listed?.sameBuyerDispatched?.orderRef ?? null;
    };

    it('[SHP-9] it says "Same buyer as" the first order of the group that has its label, until it has its own', async () => {
      const w = await world();
      const early = [order(0), order(1)];
      await ingest.apply(w.ctx, w.account, early);
      await recompute(w);
      const refs = early.map((o) => o.externalId);
      expect(await named(w, refs[0] ?? '')).toBeNull();
      await setStatus(w, 'label_created', refs);
      const late = order(30);
      const other = order(31);
      await ingest.apply(w.ctx, w.account, [late, other]);
      await recompute(w, [other.externalId]);
      expect(await named(w, late.externalId)).toBe(refs[0]);
      expect(await named(w, other.externalId)).toBeNull();
      expect(await groups(w, 'open')).toEqual([]);
      await setStatus(w, 'dispatched', refs);
      await recompute(w, [other.externalId]);
      expect(await named(w, late.externalId)).toBe(refs[0]);
      // A voided label: the two can ship together again.
      await setStatus(w, 'awaiting_dispatch', refs);
      expect(await named(w, late.externalId)).toBeNull();
      await setStatus(w, 'dispatched', refs);
      await setStatus(w, 'label_created', [late.externalId]);
      expect(await named(w, late.externalId)).toBeNull();
    });

    it('[SHP-9][ORD-9] the rules of a group decide it: the day, the account and the pairs kept apart', async () => {
      const w = await world();
      const dayBefore = order(0, { placedAt: new Date(Date.UTC(2026, 10, 19, 9)) });
      const first = order(1);
      await ingest.apply(w.ctx, w.account, [dayBefore, first]);
      await setStatus(w, 'dispatched', [dayBefore.externalId, first.externalId]);
      const late = order(30);
      await ingest.apply(w.ctx, w.account, [late]);
      await recompute(w);
      expect(await named(w, late.externalId)).toBe(first.externalId);
      // "Not the same buyer", said while both waited, holds after one of them has gone.
      await setStatus(w, 'awaiting_dispatch', [first.externalId]);
      await recompute(w);
      const [groupId = ''] = (await groupIds(w)).filter((g) => g !== null);
      await reads.dismissGroup(w.ctx, groupId);
      await setStatus(w, 'dispatched', [first.externalId]);
      await recompute(w);
      expect(await named(w, late.externalId)).toBeNull();
    });

    it('[SHP-9][CAP-7] one very old order that still waits makes a recompute read only the days around it (F-M21-T2104-01)', async () => {
      const w = await world();
      const day = (d: number, hour = 9) => new Date(Date.UTC(2026, 8, 21 + d, hour));
      const [old, near, late] = [
        order(0, { placedAt: day(0) }),
        order(1, { placedAt: day(0, 11) }),
        order(2, { placedAt: day(60) }),
      ] as const;
      await ingest.apply(w.ctx, w.account, [old, near, late]);
      await setStatus(w, 'dispatched', [near.externalId]);
      // 60 days with 50 labelled orders each, by other buyers.
      await root.query(
        `INSERT INTO app.orders
           (workspace_id, id, company_id, provider, origin, channel_account_id, external_order_id,
            pii_subject, pii_ref, status, raw_status, placed_at, source_updated_at, tax_point_date,
            goods_pence, gross_pence, stock_moves, created_at, updated_at)
         SELECT o.workspace_id, gen_random_uuid(), o.company_id, o.provider, o.origin,
                o.channel_account_id, 'FILL-' || n, o.channel_account_id || ':FILL-' || n,
                gen_random_uuid(), 'dispatched', o.raw_status,
                o.placed_at + n * interval '1728 seconds', o.source_updated_at, o.tax_point_date,
                1200, 1200, false, o.created_at, o.updated_at
           FROM app.orders o, generate_series(1, 3000) n
          WHERE o.workspace_id = $1 AND o.external_order_id = $2`,
        [w.ctx.workspaceId, old.externalId],
      );
      await root.query('ANALYZE app.orders');
      const { found, read } = await withBoundTenant(db, w.ctx, async (trx, ctx) => {
        // The difference: PostgreSQL also counts what this connection read just before.
        const ordersRead = async () => {
          const { rows } = await sql<{ n: string }>`
            SELECT coalesce(seq_tup_read, 0) + coalesce(idx_tup_fetch, 0) AS n
              FROM pg_stat_xact_user_tables WHERE relid = 'app.orders'::regclass`.execute(trx);
          return Number(rows[0]?.n);
        };
        const before = await ordersRead();
        const rows = await reads.labelledNearby(ctx, w.account);
        return { found: rows, read: (await ordersRead()) - before };
      });
      // 25 hours to each side of the two, and nothing of the days between.
      const hours = found.map((r) => r.piiSubject);
      expect(hours).toContain(piiSubject(w.account, near.externalId));
      expect(found).toHaveLength(1 + 52 + 53);
      expect(new Set(hours).size).toBe(found.length);
      expect(read).toBeGreaterThanOrEqual(found.length);
      expect(read).toBeLessThan(600);
      const others = Array.from({ length: 3000 }, (_, i) => `FILL-${String(i + 1)}`);
      await recompute(w, [late.externalId, ...others]);
      expect(await named(w, old.externalId)).toBe(near.externalId);
    });

    it('[SHP-9][DEL-1][DEL-4] the link goes with either buyer record, and is IDs only', async () => {
      const w = await world();
      const [first, second, late] = [order(0), order(1), order(30)] as const;
      await ingest.apply(w.ctx, w.account, [first, second]);
      await setStatus(w, 'dispatched', [first.externalId, second.externalId]);
      await ingest.apply(w.ctx, w.account, [late]);
      await recompute(w);
      expect(await named(w, late.externalId)).toBe(first.externalId);
      const erase = async (o: IncomingOrder) => {
        const piiRef = o.pii.kind === 'stored' ? o.pii.piiRef : '';
        await new DeletionLog(db).record(
          w.ctx,
          {
            id: randomUUID(),
            trigger: 'erasure',
            scopeType: 'refs',
            scope: { type: 'refs', pii_refs: [piiRef] },
            channelAccountId: null,
            startedAt: now,
            finishedAt: now,
          },
          [{ piiRef, channelAccountId: w.account }],
        );
      };
      const stored = async () => {
        const { rows } = await withTenantTransaction(db, w.ctx, (trx) =>
          sql<{ n: string }>`SELECT count(*) AS n FROM app.orders
                              WHERE same_buyer_order_id IS NOT NULL`.execute(trx),
        );
        return Number(rows[0]?.n);
      };
      expect(await stored()).toBe(1);
      await erase(first);
      expect(await stored()).toBe(0);
      await recompute(w);
      expect(await named(w, late.externalId)).toBe(second.externalId);
      await erase(late);
      expect(await stored()).toBe(0);
    });
  });

  it('[ORD-9] an order whose buyer asked to cancel is in no group, until the channel refuses', async () => {
    const w = await world();
    const asked: string[] = [];
    const noting = new OrderIngest(db, {
      catalogue: new CatalogueRepository(db),
      ports: {
        cancelPii: () => Promise.resolve(),
        shortenPii: () => Promise.resolve(),
        totalMismatch: () => Promise.resolve(),
        lateMapped: () => Promise.resolve(),
        regroup: (_ctx, i) => {
          asked.push(i.channelAccountId);
          return Promise.resolve();
        },
      },
      now: () => now,
    });
    const { classes, orders } = await sameBuyer(w, 3);
    await reads.applyGroups(w.ctx, w.account, classes);
    const [first] = orders;
    if (first === undefined) throw new Error('no order');
    const send = (hour: number, cancelRequested: boolean) =>
      noting.apply(w.ctx, w.account, [
        {
          ...first,
          cancelRequested,
          pii: { kind: 'unchanged' },
          updatedAt: new Date(Date.UTC(2026, 10, 20, hour)),
        },
      ]);
    const grouped = async () => {
      await reads.applyGroups(w.ctx, w.account, classes);
      const rows = await links(w);
      const ids = new Set((await reads.groupCandidates(w.ctx, w.account)).map((c) => c.piiSubject));
      return orders.map((o) => [
        rows.get(o.externalId)?.order_group_id != null,
        ids.has(piiSubject(w.account, o.externalId)),
      ]);
    };
    const all = [
      [true, true],
      [true, true],
      [true, true],
    ];
    expect(await grouped()).toEqual(all);
    await send(12, true);
    expect(asked).toHaveLength(1);
    expect(await grouped()).toEqual([[false, false], ...all.slice(1)]);
    // An older update says nothing about it now; a repeat asks for nothing.
    await send(11, false);
    await send(12, true);
    expect(asked).toHaveLength(1);
    expect(await grouped()).toEqual([[false, false], ...all.slice(1)]);
    await send(13, false);
    expect(asked).toHaveLength(2);
    expect(await grouped()).toEqual(all);
    // First seen with the request open.
    const late = order(40, { cancelRequested: true });
    asked.length = 0;
    await noting.apply(w.ctx, w.account, [late]);
    expect(asked).toEqual([]);
    const more = new Map([...classes, [piiSubject(w.account, late.externalId), 'buyer']]);
    await reads.applyGroups(w.ctx, w.account, more);
    expect((await links(w)).get(late.externalId)?.order_group_id).toBeNull();
  });

  it('[ORD-9] a recompute never waits for, or stops, the actions of another account', async () => {
    const w = await world();
    const { classes } = await sameBuyer(w, 2);
    const other = await world();
    const there = await sameBuyer(other, 2);
    await reads.applyGroups(other.ctx, other.account, there.classes);
    const [groupId] = await groupIds(other);
    const run = await heldRecompute(w, classes);
    expect(await reads.dismissGroup(other.ctx, groupId ?? '')).toEqual({ memberCount: 2 });
    run.release();
    await run.done;
  });

  it('[ORD-9] only an open group of a company the user sees is dismissed or changed, and every pair is kept apart', async () => {
    const w = await world();
    const { classes, ids } = await sameBuyer(w, 4);
    await reads.applyGroups(w.ctx, w.account, classes);
    const [groupId = ''] = await groupIds(w);
    const refusal = async (done: Promise<unknown>) => {
      const e: unknown = await done.then(
        () => undefined,
        (err: unknown) => err,
      );
      return e instanceof OrderGroupRefused ? e.code : e;
    };
    const stranger: TenantContext = { workspaceId: w.ctx.workspaceId, companyIds: [randomUUID()] };
    expect(await refusal(reads.dismissGroup(stranger, groupId ?? ''))).toBe('not_found');
    expect(await refusal(reads.removeMember(stranger, groupId ?? '', ids[0] ?? ''))).toBe(
      'not_found',
    );
    expect(await refusal(reads.dismissGroup(w.ctx, randomUUID()))).toBe('not_found');
    expect(await refusal(reads.removeMember(w.ctx, groupId ?? '', randomUUID()))).toBe(
      'not_a_member',
    );
    // Removed: apart from each of the others, whichever id is smaller.
    await reads.removeMember(w.ctx, groupId ?? '', ids[2] ?? '');
    const apart = await exclusions(w);
    expect(apart.map((e) => e.kind)).toEqual(['removed', 'removed', 'removed']);
    expect(
      apart.map((e) => [e.order_a, e.order_b].filter((id) => id !== ids[2])[0]).sort(),
    ).toEqual([ids[0], ids[1], ids[3]].sort());
    expect(apart.every((e) => [e.order_a, e.order_b].includes(ids[2] ?? ''))).toBe(true);
    // Dismissed: every pair of those left.
    expect(await reads.dismissGroup(w.ctx, groupId ?? '')).toEqual({ memberCount: 3 });
    const pairs = (await exclusions(w)).filter((e) => e.kind === 'dismissed');
    expect(pairs).toHaveLength(3);
    expect(await refusal(reads.dismissGroup(w.ctx, groupId ?? ''))).toBe('not_open');
    expect(await refusal(reads.removeMember(w.ctx, groupId ?? '', ids[0] ?? ''))).toBe('not_open');
    expect(await groups(w, 'dismissed')).toEqual([groupId]);
    // A new order of the same buyer groups with none of those kept apart from each other.
    const late = order(30);
    await ingest.apply(w.ctx, w.account, [late]);
    const more = new Map([...classes, [piiSubject(w.account, late.externalId), 'buyer']]);
    await reads.applyGroups(w.ctx, w.account, more);
    const open = await groups(w, 'open');
    expect(open).toHaveLength(1);
    expect(open).not.toEqual([groupId]);
    expect([...(await links(w)).values()].filter((r) => r.order_group_id !== null)).toHaveLength(2);
  });
});
