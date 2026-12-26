import { randomUUID } from 'node:crypto';
import { providerDay, type TenantContext } from '@omnibridge/core';
import { startRoleCluster, type RoleCluster } from '@omnibridge/testkit';
import { Kysely, PostgresDialect, sql } from 'kysely';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { CatalogueRepository } from './catalogue.ts';
import { migrateMain } from './migrate.ts';
import { OutboundWriteRepository } from './outbound.ts';
import type { MainDb } from './schema.ts';
import { pushProblemReason, StockEngine, StockRefused, type UnmappedDemand } from './stock.ts';
import { withTenantTransaction } from './tenant.ts';

const ROLES = ['ob_owner', 'ob_app'] as const;
const NOW = new Date('2026-11-22T10:00:00.000Z');

interface Notice {
  op: 'raise' | 'resolve';
  type: string;
  id: string;
}

/**
 * The T-0901 stock engine on real PostgreSQL (ADR-078 5): movements append-only under a unique
 * key, on hand only through movements under the stock row's lock, writes queued through the
 * outbound table only when a target changes, and every C7.3 edge case of manual allocation.
 */
describe('stock engine (T-0901)', () => {
  let cluster: RoleCluster;
  let db: Kysely<MainDb>;
  let owner: pg.Pool;
  let catalogue: CatalogueRepository;
  let writes: OutboundWriteRepository;
  const notices: Notice[] = [];
  let clock = NOW;
  const demand: { lines: Map<string, Awaited<ReturnType<UnmappedDemand['openLines']>>> } = {
    lines: new Map(),
  };

  const engine = () =>
    new StockEngine(db, {
      pushes: { enqueue: (ctx, input) => writes.insert(ctx, input, clock) },
      notifier: {
        raise: (_ctx, input) => {
          notices.push({ op: 'raise', type: input.type, id: input.record.id });
          return Promise.resolve({ id: randomUUID(), created: true, reopened: false } as never);
        },
        resolve: (_ctx, type, record) => {
          notices.push({ op: 'resolve', type, id: record.id });
          return Promise.resolve(true);
        },
      },
      demand: {
        openLines: (_ctx, listingId) => Promise.resolve(demand.lines.get(listingId) ?? []),
        lockOrders: () => Promise.resolve(),
        markOversold: () => Promise.resolve(),
      },
      now: () => clock,
    });

  interface World {
    ctx: TenantContext;
    company: string;
    accounts: Record<'ebay1' | 'ebay2' | 'website' | 'amazon', string>;
    sku: string;
    listings: Record<'ebay1' | 'ebay2' | 'website' | 'fba', string>;
  }

  /** A workspace with one SKU listed on two eBay accounts, the website and Amazon FBA. */
  const world = async (onHand = 186, code = 'BB-BAM-M100'): Promise<World> => {
    const ctx: TenantContext = { workspaceId: randomUUID(), companyIds: [randomUUID()] };
    const company = ctx.companyIds[0] ?? '';
    const accounts = { ebay1: '', ebay2: '', website: '', amazon: '' };
    await withTenantTransaction(db, ctx, async (trx) => {
      await trx
        .insertInto('app.workspaces')
        .values({ id: ctx.workspaceId, name: 'Stock' })
        .execute();
      await trx
        .insertInto('app.companies')
        .values({
          id: company,
          workspace_id: ctx.workspaceId,
          legal_name: 'Stock Ltd',
          trading_name: 'Stock',
          address_line1: '1 Test Street',
          address_city: 'Testville',
          address_postcode: 'TE1 1ST',
        })
        .execute();
      for (const [key, provider] of [
        ['ebay1', 'ebay'],
        ['ebay2', 'ebay'],
        ['website', 'website'],
        ['amazon', 'amazon'],
      ] as const) {
        accounts[key] = randomUUID();
        await trx
          .insertInto('app.channel_accounts')
          .values({
            id: accounts[key],
            workspace_id: ctx.workspaceId,
            company_id: company,
            provider,
            display_name: key,
          })
          .execute();
      }
    });
    const sku = await catalogue.createSku(
      ctx,
      { sku: code, title: code, shortDescription: code, weightG: 1, vatType: 'standard' },
      null,
      clock,
    );
    const listings = { ebay1: '', ebay2: '', website: '', fba: '' };
    for (const [key, account, provider, fulfilment, ext] of [
      ['ebay1', accounts.ebay1, 'ebay', null, code],
      ['ebay2', accounts.ebay2, 'ebay', null, code],
      ['website', accounts.website, 'website', null, code],
      ['fba', accounts.amazon, 'amazon', 'fba', code],
    ] as const) {
      const { autoMapped } = await catalogue.upsertDiscovered(
        ctx,
        account,
        provider,
        [
          {
            externalSku: ext,
            externalId: `${key}-id`,
            title: null,
            fulfilment,
            inventoryApi: null,
            quantity: null,
          },
        ],
        clock,
      );
      listings[key] = autoMapped[0]?.listingId ?? '';
    }
    if (onHand !== 0) {
      await engine().stockIn(ctx, sku, { quantity: onHand, clientRef: randomUUID(), userId: null });
    }
    return { ctx, company, accounts, sku, listings };
  };

  /** The open (not cancelled) writes, newest first, as listing → quantity. */
  const queued = async (w: World) => {
    const { rows } = await withTenantTransaction(db, w.ctx, (trx) =>
      sql<{ listing_id: string; quantity: string; state: string; id: string }>`
        SELECT lw.listing_id, lw.quantity, o.state, o.id
          FROM app.listing_writes lw
          JOIN app.outbound_writes o ON o.workspace_id = lw.workspace_id AND o.id = lw.outbound_write_id
         WHERE lw.workspace_id = ${w.ctx.workspaceId}::uuid
         ORDER BY split_part(o.idempotency_key, ':', 3)::int DESC, o.created_at DESC`.execute(trx),
    );
    return rows;
  };
  const latest = async (w: World) => {
    const out = new Map<string, number>();
    for (const r of await queued(w)) {
      if (r.state !== 'cancelled' && !out.has(r.listing_id))
        out.set(r.listing_id, Number(r.quantity));
    }
    return out;
  };
  const stock = async (w: World, sku = w.sku) => {
    const detail = await engine().getStock(w.ctx, sku);
    if (detail === undefined) throw new Error('no stock');
    return detail;
  };
  const order = () => randomUUID();
  /** Each call its own short transaction, as the worker's tenancy runs them. */
  const run =
    (w: World) =>
    <T>(fn: (ctx: TenantContext) => Promise<T>) =>
      fn(w.ctx);
  const pick = (m: Map<string, number>, ids: readonly string[]) => ids.map((id) => m.get(id));
  const sell = (w: World, listing: string, quantity: number, line = order()) =>
    engine().reserve(w.ctx, {
      orderLineId: line,
      listingId: listing,
      quantity,
      companyId: w.company,
    });
  const sendAll = async (w: World) => {
    // The outbound path's own result, for the tests that read last_sent (INV-8).
    for (const r of await queued(w)) {
      if (r.state !== 'pending') continue;
      await withTenantTransaction(db, w.ctx, async (trx) => {
        await sql`UPDATE app.outbound_writes SET state = 'sent', result = '{"accepted":1,"refused":[]}'
                   WHERE workspace_id = ${w.ctx.workspaceId}::uuid AND id = ${r.id}::uuid`.execute(
          trx,
        );
      });
      await engine().recordPushResult(w.ctx, r.id);
    }
  };

  beforeAll(async () => {
    cluster = await startRoleCluster('db-main', 'omnibridge', ROLES);
    await migrateMain(cluster.connection('ob_owner'));
    db = new Kysely<MainDb>({
      dialect: new PostgresDialect({
        pool: new pg.Pool({ ...cluster.connection('ob_app'), max: 10 }),
      }),
    });
    owner = new pg.Pool({ connectionString: cluster.container.getConnectionUri(), max: 1 });
    catalogue = new CatalogueRepository(db);
    writes = new OutboundWriteRepository(db);
  });

  afterAll(async () => {
    await db.destroy();
    await owner.end();
    await cluster.container.stop();
  });

  it('[INV-1] [INV-3] each movement kind moves on hand and reserved once; a repeated event is a no-op', async () => {
    const w = await world(10);
    const e = engine();
    const line = order();
    expect(await sell(w, w.listings.ebay1, 2, line)).toMatchObject({
      applied: true,
      oversold: false,
    });
    expect(await sell(w, w.listings.ebay1, 2, line)).toMatchObject({ applied: false });
    expect(await stock(w)).toMatchObject({ onHand: 10, reserved: 2, available: 8 });
    await e.dispatch(w.ctx, { orderLineId: line, listingId: w.listings.ebay1, quantity: 2 });
    await e.dispatch(w.ctx, { orderLineId: line, listingId: w.listings.ebay1, quantity: 2 });
    expect(await stock(w)).toMatchObject({ onHand: 8, reserved: 0, available: 8 });
    const cancelled = order();
    await sell(w, w.listings.website, 3, cancelled);
    await e.release(w.ctx, { orderLineId: cancelled, listingId: w.listings.website, quantity: 3 });
    await e.release(w.ctx, { orderLineId: cancelled, listingId: w.listings.website, quantity: 3 });
    expect(await stock(w)).toMatchObject({ onHand: 8, reserved: 0 });
    await e.returnToStock(w.ctx, { refundLineId: line, listingId: w.listings.ebay1, quantity: 1 });
    const ref = randomUUID();
    const first = await e.stockIn(w.ctx, w.sku, {
      quantity: 5,
      supplier: 'Alder',
      clientRef: ref,
      userId: null,
    });
    const again = await e.stockIn(w.ctx, w.sku, {
      quantity: 5,
      supplier: 'Alder',
      clientRef: ref,
      userId: null,
    });
    expect(again.id).toBe(first.id);
    await e.adjust(w.ctx, w.sku, {
      delta: -2,
      reason: 'damaged',
      clientRef: randomUUID(),
      userId: null,
    });
    await expect(
      e.adjust(w.ctx, w.sku, { delta: -1, reason: 'other', clientRef: randomUUID(), userId: null }),
    ).rejects.toMatchObject({ code: 'reason_text_required' });
    await e.stockTake(w.ctx, 'take-1', [{ skuId: w.sku, onHand: 20 }], null);
    await e.stockTake(w.ctx, 'take-1', [{ skuId: w.sku, onHand: 20 }], null);
    expect(await stock(w)).toMatchObject({ onHand: 20, reserved: 0, available: 20 });
    const log = await e.listMovements(w.ctx, { skuId: w.sku, offset: 0, limit: 50 }, 100);
    expect(log.items.map((m) => m.kind).sort()).toEqual(
      [
        'adjust',
        'dispatch',
        'release',
        'reserve',
        'reserve',
        'return',
        'stock_in',
        'stock_in',
        'stock_take',
      ].sort(),
    );
    // On hand changes only through movements: the log sums to the number (INV-3, INV-5).
    expect(log.items.reduce((sum, m) => sum + m.onHandChange, 0)).toBe(20);
  });

  it('[INV-5] the change log is append-only and kept 3 years', async () => {
    const w = await world(4);
    await expect(
      withTenantTransaction(db, w.ctx, (trx) =>
        sql`UPDATE app.stock_movements SET note = 'x' WHERE workspace_id = ${w.ctx.workspaceId}::uuid`.execute(
          trx,
        ),
      ),
    ).rejects.toMatchObject({ code: 'OBS01' });
    await withTenantTransaction(db, w.ctx, (trx) =>
      sql`INSERT INTO app.stock_movements (workspace_id, id, master_sku_id, kind, source_kind, source_id,
            on_hand_change, reserved_change, on_hand_after, reserved_after, created_at)
          VALUES (${w.ctx.workspaceId}::uuid, ${randomUUID()}::uuid, ${w.sku}::uuid, 'adjust', 'user',
                  'old-row', 0, 0, 0, 0, now() - interval '3 years 1 day')`.execute(trx),
    );
    expect(await engine().purgeExpired(w.ctx)).toBe(1);
    const left = await engine().listMovements(w.ctx, { skuId: w.sku, offset: 0, limit: 10 }, 100);
    expect(left.total).toBe(1);
  });

  it('[INV-6] 20 parallel orders on the last 5 units: every movement counts, the overflow is flagged Oversold', async () => {
    const w = await world(5);
    notices.length = 0;
    const results = await Promise.all(
      Array.from({ length: 20 }, () => sell(w, w.listings.ebay1, 1)),
    );
    expect(results.filter((r) => r.applied)).toHaveLength(20);
    expect(results.filter((r) => r.oversold)).toHaveLength(15);
    expect(await stock(w)).toMatchObject({
      onHand: 5,
      reserved: 20,
      available: -15,
      oversold: true,
    });
    expect(notices.filter((n) => n.type === 'inventory.oversold')).toHaveLength(15);
    // Every other channel is told 0, never a negative number (the seller counted down itself).
    expect(pick(await latest(w), [w.listings.ebay2, w.listings.website])).toEqual([0, 0]);
  });

  it('[AT-4] [INV-4] [INV-9] one sale queues the lower quantity for every other mapped listing; FBA and the seller get none', async () => {
    const w = await world(10);
    await sendAll(w);
    await sell(w, w.listings.ebay1, 1);
    const after = await queued(w);
    // Everything before the sale was sent: the pending writes are the sale's.
    const fresh = after.filter((r) => r.state === 'pending');
    expect(fresh.map((r) => r.listing_id).sort()).toEqual(
      [w.listings.ebay2, w.listings.website].sort(),
    );
    expect(fresh.every((r) => Number(r.quantity) === 9)).toBe(true);
    // INV-9: the FBA listing is never written; nothing changes, nothing is queued.
    expect(after.some((r) => r.listing_id === w.listings.fba)).toBe(false);
    await engine().stockTake(w.ctx, 'same', [{ skuId: w.sku, onHand: 10 }], null);
    expect((await queued(w)).length).toBe(after.length);
  });

  /** T-1801: a merchant-fulfilled Amazon account, with one listing per SKU code given. */
  const amazonMfn = async (w: World, codes: readonly string[]) => {
    const account = randomUUID();
    await withTenantTransaction(db, w.ctx, async (trx) => {
      await trx
        .insertInto('app.channel_accounts')
        .values({
          id: account,
          workspace_id: w.ctx.workspaceId,
          company_id: w.company,
          provider: 'amazon',
          display_name: 'amazon mfn',
        })
        .execute();
    });
    const { autoMapped } = await catalogue.upsertDiscovered(
      w.ctx,
      account,
      'amazon',
      codes.map((code) => ({
        externalSku: code,
        externalId: `ASIN-${code}`,
        title: null,
        fulfilment: 'mfn' as const,
        inventoryApi: null,
        quantity: null,
      })),
      clock,
    );
    return { account, listings: autoMapped.map((m) => m.listingId) };
  };
  /** The account's open writes: operation, levels, when due and what the provider said so far. */
  const amazonWrites = async (w: World, account: string) => {
    const { rows } = await withTenantTransaction(db, w.ctx, (trx) =>
      sql<{
        id: string;
        operation: string;
        state: string;
        payload: { levels: { sku: string; quantity: number }[] };
        next_attempt_at: Date | null;
      }>`
        SELECT id, operation, state, payload, next_attempt_at FROM app.outbound_writes
         WHERE workspace_id = ${w.ctx.workspaceId}::uuid
           AND channel_account_id = ${account}::uuid
         ORDER BY created_at, id`.execute(trx),
    );
    return rows;
  };

  it('[AT-4][INV-4][INV-9] T-1801: a sale elsewhere lowers the Amazon MFN quantity, in a write that waits 30 seconds for others to join; FBA gets none', async () => {
    const w = await world(10, 'AMZ-AT4-1');
    const mfn = await amazonMfn(w, ['AMZ-AT4-1']);
    await sendAll(w);
    await sell(w, w.listings.ebay1, 1);
    const open = (await amazonWrites(w, mfn.account)).filter((r) => r.state === 'pending');
    expect(open).toEqual([
      {
        id: expect.any(String) as string,
        operation: 'amazon.stock_push',
        state: 'pending',
        payload: { levels: [{ sku: 'AMZ-AT4-1', quantity: 9 }] },
        next_attempt_at: new Date(clock.getTime() + 30_000),
      },
    ]);
    // INV-9: the FBA listing of the same SKU is never written.
    expect(await amazonWrites(w, w.accounts.amazon)).toEqual([]);
  });

  it('[INV-4][INV-8] T-1801 (ADR-104 4): an Amazon account’s changes join one waiting write, so more than 20 at once go as one; a write Amazon is processing is never changed', async () => {
    const w = await world(0, 'AMZ-MANY-00');
    const codes = Array.from({ length: 25 }, (_, i) => `AMZ-MANY-${String(i).padStart(2, '0')}`);
    const skus = [w.sku];
    for (const code of codes.slice(1)) {
      skus.push(
        await catalogue.createSku(
          w.ctx,
          { sku: code, title: code, shortDescription: code, weightG: 1, vatType: 'standard' },
          null,
          clock,
        ),
      );
    }
    const mfn = await amazonMfn(w, codes);
    for (const sku of skus) {
      await engine().stockIn(w.ctx, sku, { quantity: 5, clientRef: randomUUID(), userId: null });
    }
    const open = (await amazonWrites(w, mfn.account)).filter((r) => r.state === 'pending');
    expect(open).toHaveLength(1);
    expect(open[0]?.payload.levels.map((l) => l.sku).sort()).toEqual(codes);
    expect(open[0]?.payload.levels.every((l) => l.quantity === 5)).toBe(true);
    // Amazon took it as a feed and is processing it: the write is Amazon's now.
    const feed = open[0]?.id ?? '';
    await withTenantTransaction(db, w.ctx, async (trx) => {
      await sql`UPDATE app.outbound_writes SET progress = '{"feed_id":"MOCK-FEED-1"}'
                 WHERE workspace_id = ${w.ctx.workspaceId}::uuid AND id = ${feed}::uuid`.execute(
        trx,
      );
    });
    await sell(w, mfn.listings[0] ?? '', 1);
    await engine().stockIn(w.ctx, skus[1] ?? '', {
      quantity: 1,
      clientRef: randomUUID(),
      userId: null,
    });
    const after = await amazonWrites(w, mfn.account);
    const kept = after.find((r) => r.id === feed);
    expect(kept?.state).toBe('pending');
    expect(kept?.payload.levels.find((l) => l.sku === codes[0])?.quantity).toBe(5);
    // The newer quantities wait in a write of their own, joined together.
    const newer = after.filter((r) => r.id !== feed && r.state === 'pending');
    expect(newer.map((r) => r.payload.levels)).toEqual([
      [
        { sku: codes[0], quantity: 4 },
        { sku: codes[1], quantity: 6 },
      ],
    ]);
  });

  it('[INV-4] one write per listing: a newer target cancels the write still waiting', async () => {
    const w = await world(10);
    await sell(w, w.listings.ebay1, 1);
    await sell(w, w.listings.ebay1, 1);
    const rows = (await queued(w)).filter((r) => r.listing_id === w.listings.website);
    expect(rows.filter((r) => r.state === 'pending')).toHaveLength(1);
    expect(rows.find((r) => r.state === 'pending')?.quantity).toBe('8');
    expect(rows.filter((r) => r.state === 'cancelled').length).toBeGreaterThanOrEqual(1);
  });

  it('[EBAY-9][INV-4] an eBay stock write waits 60 seconds, so changes inside the minute make one revision; the website goes at once', async () => {
    const w = await world(10);
    await sendAll(w);
    await sell(w, w.listings.ebay1, 1);
    await sell(w, w.listings.ebay1, 1);
    const { rows } = await withTenantTransaction(db, w.ctx, (trx) =>
      sql<{ listing_id: string; quantity: string; next_attempt_at: Date | null }>`
        SELECT lw.listing_id, lw.quantity, o.next_attempt_at
          FROM app.listing_writes lw
          JOIN app.outbound_writes o ON o.workspace_id = lw.workspace_id AND o.id = lw.outbound_write_id
         WHERE lw.workspace_id = ${w.ctx.workspaceId}::uuid AND o.state = 'pending'
         ORDER BY lw.listing_id`.execute(trx),
    );
    // One waiting write per listing, at the newest quantity: eBay's a minute after the change.
    expect(rows.filter((r) => r.listing_id === w.listings.ebay2)).toEqual([
      {
        listing_id: w.listings.ebay2,
        quantity: '8',
        next_attempt_at: new Date(clock.getTime() + 60_000),
      },
    ]);
    // The website has no revision limit: its write is not held back.
    expect(rows.filter((r) => r.listing_id === w.listings.website)).toEqual([
      { listing_id: w.listings.website, quantity: '8', next_attempt_at: null },
    ]);
  });

  it('[EBAY-9][EBAY-10] the stock view shows a revision hold with its end, and when the channel was last read', async () => {
    const w = await world(10);
    const until = new Date(clock.getTime() + 3_600_000);
    await withTenantTransaction(db, w.ctx, (trx) =>
      sql`UPDATE app.listings SET revisions_today = 240, revision_hold_until = ${until}
           WHERE workspace_id = ${w.ctx.workspaceId}::uuid AND id = ${w.listings.ebay1}::uuid`.execute(
        trx,
      ),
    );
    const held = await engine().listingView(w.ctx, w.listings.ebay1);
    expect(held?.revisionHold).toEqual({ revisionsToday: 240, until });
    expect(held?.channelReadAt).toBeInstanceOf(Date);
    expect((await engine().listingView(w.ctx, w.listings.ebay2))?.revisionHold).toBeNull();
    // Review: once eBay's reset has passed, the badge goes, even before the next write.
    await withTenantTransaction(db, w.ctx, (trx) =>
      sql`UPDATE app.listings SET revision_hold_until = ${new Date(clock.getTime() - 1)}
           WHERE workspace_id = ${w.ctx.workspaceId}::uuid AND id = ${w.listings.ebay1}::uuid`.execute(
        trx,
      ),
    );
    expect((await engine().listingView(w.ctx, w.listings.ebay1))?.revisionHold).toBeNull();
  });

  it('[EBAY-9][INV-4] review: changes inside the minute never push the eBay write back, so a busy listing is still sent', async () => {
    const w = await world(10);
    await sendAll(w);
    const start = clock;
    try {
      await sell(w, w.listings.ebay1, 1);
      clock = new Date(start.getTime() + 40_000);
      await sell(w, w.listings.ebay1, 1);
      clock = new Date(start.getTime() + 80_000);
      await sell(w, w.listings.ebay1, 1);
    } finally {
      clock = start;
    }
    const { rows } = await withTenantTransaction(db, w.ctx, (trx) =>
      sql<{ quantity: string; next_attempt_at: Date | null }>`
        SELECT lw.quantity, o.next_attempt_at
          FROM app.listing_writes lw
          JOIN app.outbound_writes o ON o.workspace_id = lw.workspace_id AND o.id = lw.outbound_write_id
         WHERE lw.workspace_id = ${w.ctx.workspaceId}::uuid AND o.state = 'pending'
           AND lw.listing_id = ${w.listings.ebay2}::uuid`.execute(trx),
    );
    // The newest quantity, still due one minute after the first change, not after the last.
    expect(rows).toEqual([{ quantity: '7', next_attempt_at: new Date(start.getTime() + 60_000) }]);
  });

  it('[EBAY-7][INV-4] a listing the Inventory API does not manage gets its stock through Trading, by item ID (and SKU for a variation)', async () => {
    const w = await world(10);
    await sendAll(w);
    await withTenantTransaction(db, w.ctx, (trx) =>
      sql`UPDATE app.listings SET inventory_api = false, external_id = '110000000201'
           WHERE workspace_id = ${w.ctx.workspaceId}::uuid AND id = ${w.listings.ebay2}::uuid`.execute(
        trx,
      ),
    );
    await sell(w, w.listings.ebay1, 1);
    const { rows } = await withTenantTransaction(db, w.ctx, (trx) =>
      sql<{ listing_id: string; operation: string; payload: unknown }>`
        SELECT lw.listing_id, o.operation, o.payload
          FROM app.listing_writes lw
          JOIN app.outbound_writes o ON o.workspace_id = lw.workspace_id AND o.id = lw.outbound_write_id
         WHERE lw.workspace_id = ${w.ctx.workspaceId}::uuid AND o.state = 'pending'`.execute(trx),
    );
    const legacy = rows.find((r) => r.listing_id === w.listings.ebay2);
    expect(legacy?.operation).toBe('ebay.trading_stock_push');
    expect(legacy?.payload).toEqual({
      levels: [{ sku: 'BB-BAM-M100', itemId: '110000000201', quantity: 9, variation: false }],
    });
  });

  it('[EBAY-7] F-M15-end-04: a variation whose sibling variations have no SKU, or have ended, is still sent as a variation (kept from discovery)', async () => {
    const w = await world(10);
    await sendAll(w);
    // The only SKU'd variation of its listing: no other row shares its item ID.
    await withTenantTransaction(db, w.ctx, (trx) =>
      sql`UPDATE app.listings SET inventory_api = false, external_id = '110000000299',
                                  ebay_variation = true
           WHERE workspace_id = ${w.ctx.workspaceId}::uuid AND id = ${w.listings.ebay2}::uuid`.execute(
        trx,
      ),
    );
    await sell(w, w.listings.ebay1, 1);
    const { rows } = await withTenantTransaction(db, w.ctx, (trx) =>
      sql<{ listing_id: string; payload: unknown }>`
        SELECT lw.listing_id, o.payload
          FROM app.listing_writes lw
          JOIN app.outbound_writes o ON o.workspace_id = lw.workspace_id AND o.id = lw.outbound_write_id
         WHERE lw.workspace_id = ${w.ctx.workspaceId}::uuid AND o.state = 'pending'`.execute(trx),
    );
    expect(rows.find((r) => r.listing_id === w.listings.ebay2)?.payload).toEqual({
      levels: [{ sku: 'BB-BAM-M100', itemId: '110000000299', quantity: 9, variation: true }],
    });
  });

  /** A second SKU listed on the first eBay account, so two listings share it. */
  const secondSku = async (w: World, code: string) => {
    const sku = await catalogue.createSku(
      w.ctx,
      { sku: code, title: code, shortDescription: code, weightG: 1, vatType: 'standard' },
      null,
      clock,
    );
    const { autoMapped } = await catalogue.upsertDiscovered(
      w.ctx,
      w.accounts.ebay1,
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
    await engine().stockIn(w.ctx, sku, { quantity: 10, clientRef: randomUUID(), userId: null });
    return { sku, listing: autoMapped[0]?.listingId ?? '' };
  };
  const pendingOf = async (w: World, account: string) =>
    (
      await withTenantTransaction(db, w.ctx, (trx) =>
        sql<{ id: string; payload: { levels: { sku: string; quantity: number }[] } }>`
          SELECT id, payload FROM app.outbound_writes
           WHERE workspace_id = ${w.ctx.workspaceId}::uuid
             AND channel_account_id = ${account}::uuid AND state = 'pending'
           ORDER BY created_at, id`.execute(trx),
      )
    ).rows;
  const budget = async (calls: number) => {
    await owner.query(
      `INSERT INTO app.ebay_budget_daily (api, day, calls, cap, updated_at)
       VALUES ('sell.inventory', $1::date, $2, 1000, now())
       ON CONFLICT (api, day) DO UPDATE SET calls = excluded.calls, cap = excluded.cap`,
      [providerDay('ebay', clock), calls],
    );
  };

  it('[EBAY-8][RL-2][INV-4] T-1503: when the eBay budget is past half, an account’s stock changes join one waiting write (one call), and a newer change replaces its own level in it', async () => {
    const w = await world(10);
    const two = await secondSku(w, `BB-TWO-${randomUUID().slice(0, 6)}`);
    await sendAll(w);
    try {
      await budget(600);
      await engine().adjust(w.ctx, w.sku, {
        delta: -1,
        reason: 'damaged',
        clientRef: randomUUID(),
        userId: null,
      });
      await engine().adjust(w.ctx, two.sku, {
        delta: -2,
        reason: 'damaged',
        clientRef: randomUUID(),
        userId: null,
      });
      let pending = await pendingOf(w, w.accounts.ebay1);
      expect(pending).toHaveLength(1);
      expect(pending[0]?.payload.levels).toEqual([
        { sku: 'BB-BAM-M100', quantity: 9 },
        { sku: expect.stringMatching(/^BB-TWO-/) as string, quantity: 8 },
      ]);
      // A newer target for the first SKU changes its level in the same write; the other stays.
      await engine().adjust(w.ctx, w.sku, {
        delta: -1,
        reason: 'damaged',
        clientRef: randomUUID(),
        userId: null,
      });
      pending = await pendingOf(w, w.accounts.ebay1);
      expect(pending).toHaveLength(1);
      expect(pending[0]?.payload.levels.map((l) => l.quantity)).toEqual([8, 8]);
      expect(await latest(w)).toEqual(expect.objectContaining(new Map([[two.listing, 8]])));
    } finally {
      await budget(0);
    }
  });

  /** The account's eBay listing of `code` (each of its rows), as EBAY-9's guard leaves it. */
  const revisionState = (
    w: World,
    code: string,
    state: { holdUntil?: Date | null; revisionsToday?: number },
  ) =>
    owner.query(
      `UPDATE app.listings
          SET revision_hold_until = $3, revision_day = $4::date, revisions_today = $5
        WHERE channel_account_id = $1 AND external_sku = $2`,
      [
        w.accounts.ebay1,
        code,
        state.holdUntil ?? null,
        providerDay('ebay', clock),
        state.revisionsToday ?? 0,
      ],
    );
  const adjustBy = (w: World, sku: string, delta: number) =>
    engine().adjust(w.ctx, sku, {
      delta,
      reason: 'damaged',
      clientRef: randomUUID(),
      userId: null,
    });
  /** The account's waiting writes as their SKUs, in a fixed order (same-instant writes). */
  const batches = async (w: World) =>
    (await pendingOf(w, w.accounts.ebay1))
      .map((p) => p.payload.levels.map((l) => l.sku))
      .sort((a, b) => (a[0] ?? '').localeCompare(b[0] ?? ''));
  const writeOf = async (w: World, sku: string) =>
    (await pendingOf(w, w.accounts.ebay1)).find((p) => p.payload.levels.some((l) => l.sku === sku));
  const dueOf = async (writeId: string) =>
    (
      await owner.query<{ next_attempt_at: Date }>(
        `SELECT next_attempt_at FROM app.outbound_writes WHERE id = $1`,
        [writeId],
      )
    ).rows[0]?.next_attempt_at;

  it('[EBAY-9][INV-8] F-M15-T1503-01: with the budget past half, a change never joins a write held until eBay’s reset; it goes in its own write, due inside the debounce', async () => {
    const w = await world(10);
    const twoCode = `BB-TWO-${randomUUID().slice(0, 6)}`;
    const two = await secondSku(w, twoCode);
    await sendAll(w);
    try {
      await budget(600);
      await adjustBy(w, w.sku, -1);
      const [held] = await pendingOf(w, w.accounts.ebay1);
      // EBAY-9's guard held the first listing's write until the reset, 10 hours away.
      const reset = new Date(clock.getTime() + 10 * 3_600_000);
      await owner.query(`UPDATE app.outbound_writes SET next_attempt_at = $2 WHERE id = $1`, [
        held?.id,
        reset,
      ]);
      await revisionState(w, 'BB-BAM-M100', { holdUntil: reset, revisionsToday: 240 });
      await adjustBy(w, two.sku, -2);
      expect(await batches(w)).toEqual([['BB-BAM-M100'], [twoCode]]);
      const own = await writeOf(w, twoCode);
      expect((await dueOf(own?.id ?? ''))?.getTime()).toBeLessThanOrEqual(clock.getTime() + 60_000);
      // The held listing's own newer level stays in its own held write.
      await adjustBy(w, w.sku, -1);
      expect((await writeOf(w, 'BB-BAM-M100'))?.payload.levels).toEqual([
        { sku: 'BB-BAM-M100', quantity: 8 },
      ]);
      expect((await writeOf(w, twoCode))?.payload.levels).toEqual([{ sku: twoCode, quantity: 8 }]);
      expect(await batches(w)).toHaveLength(2);
    } finally {
      await budget(0);
      await revisionState(w, 'BB-BAM-M100', {});
    }
  });

  it('[EBAY-8][INV-8] ADR-101: a write the eBay budget put off for hours is never joined to a batch', async () => {
    const w = await world(10);
    const twoCode = `BB-TWO-${randomUUID().slice(0, 6)}`;
    const two = await secondSku(w, twoCode);
    await sendAll(w);
    try {
      await budget(600);
      await adjustBy(w, w.sku, -1);
      const put = await writeOf(w, 'BB-BAM-M100');
      // The governor had no calls left, so the write waits for eBay's next day. Nothing else marks
      // it: its listing is on no hold, and it was never tried.
      await writes.defer(w.ctx, put?.id ?? '', {
        until: new Date(clock.getTime() + 10 * 3_600_000),
        attempted: false,
        at: clock,
      });
      await adjustBy(w, two.sku, -2);
      expect(await batches(w)).toEqual([['BB-BAM-M100'], [twoCode]]);
      const own = await writeOf(w, twoCode);
      expect((await dueOf(own?.id ?? ''))?.getTime()).toBeLessThanOrEqual(clock.getTime() + 60_000);
    } finally {
      await budget(0);
    }
  });

  it('[EBAY-9][INV-8] F-M15-T1503-01: a listing at 200 revisions today is never batched, either way round', async () => {
    const w = await world(10);
    const twoCode = `BB-TWO-${randomUUID().slice(0, 6)}`;
    const two = await secondSku(w, twoCode);
    await sendAll(w);
    try {
      await budget(600);
      await revisionState(w, twoCode, { revisionsToday: 200 });
      // A healthy listing's write waits; the busy one does not join it.
      await adjustBy(w, w.sku, -1);
      await adjustBy(w, two.sku, -2);
      expect(await batches(w)).toEqual([['BB-BAM-M100'], [twoCode]]);
    } finally {
      await budget(0);
      await revisionState(w, twoCode, {});
    }
    // The other way round: the busy listing's write waits; the healthy one does not join it.
    const v = await world(10);
    const threeCode = `BB-TRE-${randomUUID().slice(0, 6)}`;
    const three = await secondSku(v, threeCode);
    await sendAll(v);
    try {
      await budget(600);
      await revisionState(v, threeCode, { revisionsToday: 200 });
      await adjustBy(v, three.sku, -2);
      await adjustBy(v, v.sku, -1);
      expect(await batches(v)).toEqual([['BB-BAM-M100'], [threeCode]]);
    } finally {
      await budget(0);
      await revisionState(v, threeCode, {});
    }
  });

  it('[INV-8][EBAY-8] T-1503: a write for two listings that eBay half refused marks only the refused one Sync failed', async () => {
    const w = await world(10);
    const two = await secondSku(w, `BB-TWO-${randomUUID().slice(0, 6)}`);
    await sendAll(w);
    let writeId = '';
    try {
      await budget(600);
      await engine().adjust(w.ctx, w.sku, {
        delta: -1,
        reason: 'damaged',
        clientRef: randomUUID(),
        userId: null,
      });
      await engine().adjust(w.ctx, two.sku, {
        delta: -2,
        reason: 'damaged',
        clientRef: randomUUID(),
        userId: null,
      });
      writeId = (await pendingOf(w, w.accounts.ebay1))[0]?.id ?? '';
    } finally {
      await budget(0);
    }
    const twoCode = (
      await owner.query<{ external_sku: string }>(
        `SELECT external_sku FROM app.listings WHERE id = $1`,
        [two.listing],
      )
    ).rows[0]?.external_sku;
    await owner.query(
      `UPDATE app.outbound_writes SET state = 'sent', result = $2::jsonb WHERE id = $1`,
      [
        writeId,
        JSON.stringify({
          accepted: ['BB-BAM-M100'],
          refused: [{ sku: twoCode, code: 'ebay.inventory.25002' }],
        }),
      ],
    );
    await engine().recordPushResult(w.ctx, writeId);
    const rows = (
      await owner.query<{ id: string; last_sent_qty: string | null; failed: boolean }>(
        `SELECT id, last_sent_qty, sync_failed_at IS NOT NULL AS failed FROM app.listings
          WHERE id = ANY($1::uuid[])`,
        [[w.listings.ebay1, two.listing]],
      )
    ).rows;
    expect(rows.find((r) => r.id === w.listings.ebay1)).toMatchObject({
      last_sent_qty: '9',
      failed: false,
    });
    expect(rows.find((r) => r.id === two.listing)).toMatchObject({ failed: true });
  });

  it('[INV-2] buffers: the account default, a listing override and back', async () => {
    const w = await world(20);
    await engine().setAccountBuffer(w.ctx, w.accounts.ebay2, 5);
    expect((await latest(w)).get(w.listings.ebay2)).toBe(15);
    await engine().setListingBuffer(w.ctx, w.listings.ebay2, 2);
    expect((await latest(w)).get(w.listings.ebay2)).toBe(18);
    await engine().setListingBuffer(w.ctx, w.listings.ebay2, null);
    expect((await latest(w)).get(w.listings.ebay2)).toBe(15);
    const listing = (await stock(w)).listings.find((l) => l.id === w.listings.ebay2);
    expect(listing).toMatchObject({ buffer: 5, bufferOverride: false, target: 15 });
  });

  it('[AT-27] manual allocation end to end: set, sell, cap by stock, back to Auto', async () => {
    const w = await world(186);
    await sendAll(w);
    const A = w.listings.ebay1;
    const B = w.listings.ebay2;
    const C = w.listings.website;
    // 1. Available 186; A = 120 and B = 10, C stays on Auto.
    const saved = await engine().saveAllocation(w.ctx, w.sku, {
      version: (await stock(w)).version,
      listings: [
        { listingId: A, mode: 'manual', manualQty: 120 },
        { listingId: B, mode: 'manual', manualQty: 10 },
      ],
      userId: null,
    });
    expect(saved.changes).toHaveLength(2);
    expect(pick(await latest(w), [A, B, C])).toEqual([120, 10, 186]);
    expect((await stock(w)).syncMode).toBe('mixed');
    // 2. Sell 5 on B: B = 5, A = 120, C follows available 181.
    await sell(w, B, 5);
    let view = await stock(w);
    const target = (id: string) => view.listings.find((l) => l.id === id)?.target;
    expect([target(A), target(B), target(C)]).toEqual([120, 5, 181]);
    expect(view.allocation).toEqual({ allocated: 125, available: 181 });
    // 3. Available 50 by adjustment: A is capped to 50 with the badge.
    await engine().adjust(w.ctx, w.sku, {
      delta: -131,
      reason: 'count_correction',
      clientRef: randomUUID(),
      userId: null,
    });
    view = await stock(w);
    expect(view.available).toBe(50);
    expect(view.listings.find((l) => l.id === A)).toMatchObject({
      target: 50,
      cappedByStock: true,
    });
    expect((await latest(w)).get(A)).toBe(50);
    // 4. Back to Auto: every listing gets max(0, available - buffer), one write each, now.
    const pushed = await engine().backToAuto(w.ctx, w.sku, { includeBundles: true, userId: null });
    expect(pushed.pushes.map((p) => p.result)).toEqual(['queued', 'queued', 'queued']);
    expect(pick(await latest(w), [A, B, C])).toEqual([50, 50, 50]);
    expect((await stock(w)).syncMode).toBe('auto');
    const log = await engine().listMovements(
      w.ctx,
      { skuId: w.sku, kind: 'allocation', offset: 0, limit: 10 },
      10,
    );
    expect(log.items.map((m) => m.note).sort()).toEqual([
      'auto',
      'auto',
      'manual 10',
      'manual 120',
    ]);
  });

  it('[AT-27] C7.3 an order arriving while the user edits: the version check refuses the save', async () => {
    const w = await world(30);
    const version = (await stock(w)).version;
    await sell(w, w.listings.website, 1);
    await expect(
      engine().saveAllocation(w.ctx, w.sku, {
        version,
        listings: [{ listingId: w.listings.ebay1, mode: 'manual', manualQty: 5 }],
        userId: null,
      }),
    ).rejects.toMatchObject({ code: 'version_conflict' });
  });

  it('[AT-27] [INV-9] C7.3 FBA cannot be manual; an unmapped listing gets no writes at all', async () => {
    const w = await world(30);
    await expect(
      engine().saveAllocation(w.ctx, w.sku, {
        version: (await stock(w)).version,
        listings: [{ listingId: w.listings.fba, mode: 'manual', manualQty: 1 }],
        userId: null,
      }),
    ).rejects.toBeInstanceOf(StockRefused);
    await catalogue.unmapListing(w.ctx, w.listings.website, clock);
    await engine().onListingMapped(w.ctx, {
      listingId: w.listings.website,
      masterSkuId: null,
      previousMasterSkuId: w.sku,
    });
    const count = (await queued(w)).filter((r) => r.listing_id === w.listings.website).length;
    await sell(w, w.listings.ebay1, 3);
    expect((await queued(w)).filter((r) => r.listing_id === w.listings.website)).toHaveLength(
      count,
    );
    // A sale on the unmapped listing moves no stock (CAT-6) until it is mapped.
    expect(await sell(w, w.listings.website, 1)).toMatchObject({ applied: false, unmapped: true });
  });

  it('[AT-27] C7.3 a listing remapped to another SKU resets to Auto, with a notice', async () => {
    const w = await world(30);
    await engine().saveAllocation(w.ctx, w.sku, {
      version: (await stock(w)).version,
      listings: [{ listingId: w.listings.ebay1, mode: 'manual', manualQty: 4 }],
      userId: null,
    });
    const other = await catalogue.createSku(
      w.ctx,
      {
        sku: 'OTHER-1',
        title: 'Other',
        shortDescription: 'Other',
        weightG: 1,
        vatType: 'standard',
      },
      null,
      clock,
    );
    await engine().stockIn(w.ctx, other, { quantity: 7, clientRef: randomUUID(), userId: null });
    await catalogue.unmapListing(w.ctx, w.listings.ebay1, clock);
    await catalogue.mapListing(w.ctx, w.listings.ebay1, other, 'manual', null, clock);
    notices.length = 0;
    await engine().onListingMapped(w.ctx, {
      listingId: w.listings.ebay1,
      masterSkuId: other,
      previousMasterSkuId: w.sku,
    });
    expect(notices).toContainEqual({
      op: 'raise',
      type: 'inventory.mode_reset',
      id: w.listings.ebay1,
    });
    const moved = (await stock(w, other)).listings.find((l) => l.id === w.listings.ebay1);
    expect(moved).toMatchObject({ mode: 'auto', manual: null, target: 7 });
    expect((await latest(w)).get(w.listings.ebay1)).toBe(7);
  });

  it('[AT-27] C7.3 a bundle listing of a manual component keeps its own mode', async () => {
    const w = await world(30);
    const bundle = await catalogue.createSku(
      w.ctx,
      {
        sku: 'BB-X3',
        title: 'Pack',
        shortDescription: 'Pack',
        weightG: 3,
        bundle: { componentId: w.sku, packSize: 3 },
      },
      null,
      clock,
    );
    const site = await catalogue.upsertDiscovered(
      w.ctx,
      w.accounts.website,
      'website',
      [
        {
          externalSku: 'BB-X3',
          externalId: 'pack',
          title: null,
          fulfilment: null,
          inventoryApi: null,
          quantity: null,
        },
      ],
      clock,
    );
    const packListing = site.autoMapped[0]?.listingId ?? '';
    await engine().onListingMapped(w.ctx, {
      listingId: packListing,
      masterSkuId: bundle,
      previousMasterSkuId: null,
    });
    expect((await latest(w)).get(packListing)).toBe(10);
    await engine().saveAllocation(w.ctx, w.sku, {
      version: (await stock(w)).version,
      listings: [{ listingId: w.listings.ebay1, mode: 'manual', manualQty: 6 }],
      userId: null,
    });
    // The pack listing is still on Auto: floor(30 / 3).
    expect((await stock(w, bundle)).listings[0]).toMatchObject({ mode: 'auto', target: 10 });
    // A sale of 2 packs takes 6 units of the component (CAT-3).
    await sell(w, packListing, 2);
    expect(await stock(w)).toMatchObject({ reserved: 6, available: 24 });
    expect((await latest(w)).get(w.listings.ebay1)).toBe(6);
  });

  it('[AT-27] C7.3 stock-in while manual: manual targets rise only to what is left; auto listings get it all', async () => {
    const w = await world(5);
    await engine().saveAllocation(w.ctx, w.sku, {
      version: (await stock(w)).version,
      listings: [{ listingId: w.listings.ebay1, mode: 'manual', manualQty: 8 }],
      userId: null,
    });
    expect((await latest(w)).get(w.listings.ebay1)).toBe(5);
    await engine().stockIn(w.ctx, w.sku, { quantity: 100, clientRef: randomUUID(), userId: null });
    const now = await latest(w);
    expect(now.get(w.listings.ebay1)).toBe(8);
    expect(now.get(w.listings.website)).toBe(105);
  });

  it('[AT-27] C7.3 a channel listing that ended loses its manual settings', async () => {
    const w = await world(30);
    await engine().saveAllocation(w.ctx, w.sku, {
      version: (await stock(w)).version,
      listings: [{ listingId: w.listings.ebay2, mode: 'manual', manualQty: 3 }],
      userId: null,
    });
    const later = new Date(clock.getTime() + 60_000);
    await catalogue.upsertDiscovered(
      w.ctx,
      w.accounts.ebay2,
      'ebay',
      [
        {
          externalSku: 'SOMETHING-ELSE',
          externalId: 'x',
          title: null,
          fulfilment: null,
          inventoryApi: true,
          quantity: 1,
        },
      ],
      later,
    );
    const ended = await catalogue.endUnseen(w.ctx, w.accounts.ebay2, later, later);
    expect(ended).toContain(w.listings.ebay2);
    await engine().onListingsEnded(w.ctx, ended);
    const { rows } = await withTenantTransaction(db, w.ctx, (trx) =>
      sql<{ stock_mode: string; manual_qty: string | null }>`
        SELECT stock_mode, manual_qty FROM app.listings WHERE id = ${w.listings.ebay2}::uuid`.execute(
        trx,
      ),
    );
    expect(rows[0]).toEqual({ stock_mode: 'auto', manual_qty: null });
  });

  // F-M10-end-27: a page that has just stored a line holds a key-share lock on its listing (the
  // foreign key). Ending the listing locks it FOR NO KEY UPDATE, so it never waits (F-M10-end-10).
  it('[INV-4][INV-10] ending a listing never waits for a page that holds its listing key', async () => {
    const w = await world();
    let held: () => void = () => undefined;
    const isHeld = new Promise<void>((r) => (held = r));
    let release: () => void = () => undefined;
    const gate = new Promise<void>((r) => (release = r));
    const page = withTenantTransaction(db, w.ctx, async (trx) => {
      await sql`SELECT 1 FROM app.listings WHERE id = ${w.listings.ebay2}::uuid FOR KEY SHARE`.execute(
        trx,
      );
      held();
      await gate;
    });
    await isHeld;
    const ended = engine()
      .onListingsEnded(w.ctx, [w.listings.ebay2])
      .then(() => 'done');
    const late = new Promise<string>((r) => setTimeout(r, 3000, 'waited'));
    const first = await Promise.race([ended, late]);
    release();
    await Promise.all([page, ended]);
    expect(first).toBe('done');
  });

  it('[AT-27] C7.3 a buffer change: the manual cap uses the new buffer', async () => {
    const w = await world(20);
    await engine().saveAllocation(w.ctx, w.sku, {
      version: (await stock(w)).version,
      listings: [{ listingId: w.listings.ebay1, mode: 'manual', manualQty: 50 }],
      userId: null,
    });
    expect((await latest(w)).get(w.listings.ebay1)).toBe(20);
    await engine().setAccountBuffer(w.ctx, w.accounts.ebay1, 4);
    expect((await latest(w)).get(w.listings.ebay1)).toBe(16);
  });

  it('[AT-27] C7.3 oversold is driven by master available, manual or not; the website follows the same rules', async () => {
    const w = await world(3);
    await engine().saveAllocation(w.ctx, w.sku, {
      version: (await stock(w)).version,
      listings: [{ listingId: w.listings.website, mode: 'manual', manualQty: 10 }],
      userId: null,
    });
    expect((await latest(w)).get(w.listings.website)).toBe(3);
    // The website sells 2 (it counts down to 1 itself), then eBay oversells the rest.
    expect((await sell(w, w.listings.website, 2)).oversold).toBe(false);
    const result = await sell(w, w.listings.ebay1, 4);
    expect(result.oversold).toBe(true);
    expect(await stock(w)).toMatchObject({ available: -3, oversold: true });
    // The manual website listing is capped by master available: 0, written once.
    expect((await latest(w)).get(w.listings.website)).toBe(0);
    expect(
      (await stock(w)).listings.find((l) => l.id === w.listings.website)?.manual,
    ).toMatchObject({ qty: 10, sold: 2 });
  });

  it('[AT-27] C7.3 a held account: the write waits as today and the result says held', async () => {
    const w = await world(30);
    await withTenantTransaction(db, w.ctx, (trx) =>
      sql`UPDATE app.channel_accounts SET paused_at = now() WHERE id = ${w.accounts.ebay2}::uuid`.execute(
        trx,
      ),
    );
    const pushed = await engine().backToAuto(w.ctx, w.sku, {
      listingIds: [w.listings.ebay2],
      includeBundles: false,
      userId: null,
    });
    expect(pushed.pushes).toEqual([{ listingId: w.listings.ebay2, result: 'held' }]);
  });

  it('[INV-10] used up: an info notice at 0; a cancellation gives it back, never below 0', async () => {
    const w = await world(50);
    await engine().saveAllocation(w.ctx, w.sku, {
      version: (await stock(w)).version,
      listings: [{ listingId: w.listings.ebay1, mode: 'manual', manualQty: 2 }],
      userId: null,
    });
    notices.length = 0;
    const line = order();
    await sell(w, w.listings.ebay1, 2, line);
    expect(notices).toContainEqual({
      op: 'raise',
      type: 'inventory.allocation_used_up',
      id: w.listings.ebay1,
    });
    // The listing shows 0: its channel counted down itself, so no write is needed (C7.1).
    expect((await stock(w)).listings.find((x) => x.id === w.listings.ebay1)?.target).toBe(0);
    await engine().release(w.ctx, { orderLineId: line, listingId: w.listings.ebay1, quantity: 2 });
    await engine().release(w.ctx, {
      orderLineId: order(),
      listingId: w.listings.ebay1,
      quantity: 9,
    });
    const l = (await stock(w)).listings.find((x) => x.id === w.listings.ebay1);
    expect(l?.manual?.sold).toBe(0);
    expect(l?.target).toBe(2);
  });

  it('[INV-8] a final failure sets Sync failed and the notice; the next success clears both', async () => {
    const w = await world(10);
    const pending = (await queued(w)).find(
      (r) => r.listing_id === w.listings.website && r.state === 'pending',
    );
    await withTenantTransaction(db, w.ctx, (trx) =>
      sql`UPDATE app.outbound_writes SET state = 'failed', last_error_code = 'provider.http_500'
           WHERE id = ${pending?.id ?? ''}::uuid`.execute(trx),
    );
    notices.length = 0;
    await engine().recordPushResult(w.ctx, pending?.id ?? '');
    expect(notices).toEqual([
      { op: 'raise', type: 'inventory.sync_failed', id: w.listings.website },
    ]);
    expect(await stock(w)).toMatchObject({ syncFailed: true });
    expect(
      (await stock(w)).listings.find((l) => l.id === w.listings.website)?.lastPush?.result,
    ).toBe('failed');
    await engine().pushAccounts(w.ctx, [w.accounts.website]);
    await sendAll(w);
    expect(notices).toContainEqual({
      op: 'resolve',
      type: 'inventory.sync_failed',
      id: w.listings.website,
    });
    expect(await stock(w)).toMatchObject({ syncFailed: false });
    expect((await stock(w)).listings.find((l) => l.id === w.listings.website)?.lastSentQty).toBe(
      10,
    );
  });

  it('[INV-7] reconciliation corrects drift, skips a listing with a recent order, and alerts on repeated drift', async () => {
    const w = await world(10);
    await sendAll(w);
    const scan = new Date(clock.getTime() + 3_600_000);
    const seen = async (qty: Record<string, number>, at: Date) => {
      for (const [account, provider, ext] of [
        [w.accounts.ebay1, 'ebay', 'BB-BAM-M100'],
        [w.accounts.ebay2, 'ebay', 'BB-BAM-M100'],
      ] as const) {
        await catalogue.upsertDiscovered(
          w.ctx,
          account,
          provider,
          [
            {
              externalSku: ext,
              externalId: 'x',
              title: null,
              fulfilment: null,
              inventoryApi: true,
              quantity: qty[account] ?? 10,
            },
          ],
          at,
        );
      }
    };
    // ebay1 drifted to 7; ebay2 had an order 5 minutes before the scan.
    await seen({ [w.accounts.ebay1]: 7, [w.accounts.ebay2]: 4 }, scan);
    await withTenantTransaction(db, w.ctx, (trx) =>
      sql`UPDATE app.listings SET last_order_at = ${new Date(scan.getTime() - 5 * 60_000)}
           WHERE id = ${w.listings.ebay2}::uuid`.execute(trx),
    );
    expect(await engine().reconcile(run(w), w.accounts.ebay1, scan)).toEqual({
      checked: 1,
      drifted: 1,
    });
    expect(await engine().reconcile(run(w), w.accounts.ebay2, scan)).toEqual({
      checked: 0,
      drifted: 0,
    });
    const fresh = (await queued(w)).filter((r) => r.state === 'pending');
    expect(fresh.map((r) => [r.listing_id, r.quantity])).toEqual([[w.listings.ebay1, '10']]);
    await sendAll(w);
    // The next night it drifted again: the alert.
    notices.length = 0;
    const next = new Date(scan.getTime() + 86_400_000);
    await seen({ [w.accounts.ebay1]: 6 }, next);
    await engine().reconcile(run(w), w.accounts.ebay1, next);
    expect(notices).toContainEqual({
      op: 'raise',
      type: 'inventory.sync_failed',
      id: w.listings.ebay1,
    });
  });

  it('[INV-7][INV-4] a new account holds its stock writes until a reconciliation finds no drift (FA-16 cutover)', async () => {
    const w = await world(10);
    await sendAll(w);
    await withTenantTransaction(db, w.ctx, (trx) =>
      sql`UPDATE app.channel_accounts SET stock_push_held_since = ${clock}
           WHERE id = ${w.accounts.ebay1}::uuid`.execute(trx),
    );
    await sell(w, w.listings.website, 1);
    const pending = async () =>
      (await queued(w)).filter((r) => r.state === 'pending').map((r) => r.listing_id);
    // The sale pushes to every listing except the held account's.
    expect(await pending()).toContain(w.listings.ebay2);
    expect(await pending()).not.toContain(w.listings.ebay1);
    await sendAll(w);
    const scan = async (qty: number, at: Date) => {
      await catalogue.upsertDiscovered(
        w.ctx,
        w.accounts.ebay1,
        'ebay',
        [
          {
            externalSku: 'BB-BAM-M100',
            externalId: 'x',
            title: null,
            fulfilment: null,
            inventoryApi: true,
            quantity: qty,
          },
        ],
        at,
      );
      return engine().reconcile(run(w), w.accounts.ebay1, at);
    };
    const held = async () =>
      (
        await withTenantTransaction(db, w.ctx, (trx) =>
          sql<{ held: boolean }>`SELECT stock_push_held_since IS NOT NULL AS held
                                   FROM app.channel_accounts WHERE id = ${w.accounts.ebay1}::uuid`.execute(
            trx,
          ),
        )
      ).rows[0]?.held;
    // Drift: still held, and no write goes out to correct it.
    expect(await scan(7, new Date(clock.getTime() + 3_600_000))).toEqual({
      checked: 1,
      drifted: 1,
    });
    expect(await held()).toBe(true);
    expect(await pending()).not.toContain(w.listings.ebay1);
    // The seller fixed the count: no drift, so writes switch on and the next sale reaches eBay.
    expect(await scan(9, new Date(clock.getTime() + 7_200_000))).toEqual({
      checked: 1,
      drifted: 0,
    });
    expect(await held()).toBe(false);
    await sell(w, w.listings.website, 1);
    expect(await pending()).toContain(w.listings.ebay1);
  });

  it('[INV-5] the change log shows the listings pushed after a movement, by result', async () => {
    const w = await world(10);
    // The first writes were sent, so only the sale's pushes are counted.
    await sendAll(w);
    await sell(w, w.listings.ebay1, 1);
    const log = await engine().listMovements(
      w.ctx,
      { skuId: w.sku, kind: 'reserve', offset: 0, limit: 5 },
      5,
    );
    expect(log.items[0]?.pushes).toEqual({
      pending: 2,
      sent: 0,
      held: 0,
      failed: 0,
      problems: [],
    });
    expect(log.items[0]?.companyVisible).toBe(true);
    // A user without the order's company sees the movement but not its order (6.1).
    const child: TenantContext = { workspaceId: w.ctx.workspaceId, companyIds: [] };
    const seen = await engine().listMovements(
      child,
      { skuId: w.sku, kind: 'reserve', offset: 0, limit: 5 },
      5,
    );
    expect(seen.items[0]?.companyVisible).toBe(false);
  });

  it('[INV-5][INV-8] the change log counts each listing by its own result, and names the ones that failed and why', async () => {
    const w = await world(10);
    const two = await secondSku(w, `BB-LOG-${randomUUID().slice(0, 6)}`);
    await sendAll(w);
    const lower = (sku: string) =>
      engine().adjust(w.ctx, sku, {
        delta: -1,
        reason: 'damaged',
        clientRef: randomUUID(),
        userId: null,
      });
    let shared = '';
    try {
      // Past half the day's budget the two SKUs' eBay levels share one write (T-1503).
      await budget(600);
      await lower(w.sku);
      await lower(two.sku);
      shared = (await pendingOf(w, w.accounts.ebay1))[0]?.id ?? '';
    } finally {
      await budget(0);
    }
    const website = (await queued(w)).find(
      (r) => r.listing_id === w.listings.website && r.state === 'pending',
    );
    await owner.query(
      `UPDATE app.outbound_writes SET state = 'sent', result = $2::jsonb WHERE id = $1`,
      [
        shared,
        JSON.stringify({
          accepted: [],
          refused: [{ sku: 'BB-BAM-M100', code: 'ebay.25002' }],
        }),
      ],
    );
    await owner.query(
      `UPDATE app.outbound_writes SET state = 'failed', last_error_code = 'provider.auth_failed'
        WHERE id = $1`,
      [website?.id],
    );

    const pushesOf = async (ctx: TenantContext, skuId: string) =>
      (await engine().listMovements(ctx, { skuId, kind: 'adjust', offset: 0, limit: 5 }, 5))
        .items[0]?.pushes;
    const refused = {
      listingId: w.listings.ebay1,
      provider: 'ebay',
      channelAccountId: w.accounts.ebay1,
      channelAccountName: 'ebay1',
      externalSku: 'BB-BAM-M100',
      reason: 'refused',
      code: 'ebay.25002',
    };
    const signIn = {
      listingId: w.listings.website,
      provider: 'website',
      channelAccountId: w.accounts.website,
      channelAccountName: 'website',
      externalSku: 'BB-BAM-M100',
      reason: 'sign_in',
      code: 'provider.auth_failed',
    };
    // The second eBay account's write still waits.
    expect(await pushesOf(w.ctx, w.sku)).toEqual({
      pending: 1,
      sent: 0,
      held: 0,
      failed: 2,
      problems: [refused, signIn],
    });
    // The other SKU's listing was taken by the same write, so nothing of it failed.
    expect(await pushesOf(w.ctx, two.sku)).toMatchObject({ sent: 1, failed: 0, problems: [] });
    // ARCHITECTURE 6.1: without the company, the account's name stays hidden.
    const child: TenantContext = { workspaceId: w.ctx.workspaceId, companyIds: [] };
    expect((await pushesOf(child, w.sku))?.problems).toEqual([
      { ...refused, channelAccountName: null },
      { ...signIn, channelAccountName: null },
    ]);
    // The export has the same answer.
    const all = await engine().exportMovements(w.ctx, { skuId: w.sku, kind: 'adjust' }, 10);
    expect(all?.map((m) => m.pushes.problems)).toEqual([[refused, signIn]]);
  });

  it('[INV-5] a movement whose listing left a shared write does not answer for the listing that stayed', async () => {
    const w = await world(10);
    const two = await secondSku(w, `BB-STAY-${randomUUID().slice(0, 6)}`);
    await sendAll(w);
    let shared = '';
    try {
      await budget(600);
      for (const sku of [w.sku, two.sku]) {
        await engine().adjust(w.ctx, sku, {
          delta: -1,
          reason: 'damaged',
          clientRef: randomUUID(),
          userId: null,
        });
      }
      shared = (await pendingOf(w, w.accounts.ebay1))[0]?.id ?? '';
      await engine().onListingsEnded(w.ctx, [w.listings.ebay1]);
    } finally {
      await budget(0);
    }
    await owner.query(
      `UPDATE app.outbound_writes SET state = 'failed', last_error_code = 'provider.rejected'
        WHERE id = $1`,
      [shared],
    );
    const pushesOf = async (skuId: string) =>
      (await engine().listMovements(w.ctx, { skuId, kind: 'adjust', offset: 0, limit: 5 }, 5))
        .items[0]?.pushes;
    expect(await pushesOf(w.sku)).toMatchObject({ failed: 0, problems: [] });
    expect((await pushesOf(two.sku))?.problems.map((p) => p.reason)).toEqual(['refused']);
  });

  it('[INV-5][INV-8] a listing Amazon gave no answer for reads as no answer, not as refused', async () => {
    const w = await world(10);
    await engine().adjust(w.ctx, w.sku, {
      delta: -1,
      reason: 'damaged',
      clientRef: randomUUID(),
      userId: null,
    });
    const write = (await queued(w)).find(
      (r) => r.listing_id === w.listings.ebay1 && r.state === 'pending',
    );
    // As the worker stores a feed without a result: every SKU refused, with this code.
    await owner.query(
      `UPDATE app.outbound_writes SET state = 'sent', result = $2::jsonb WHERE id = $1`,
      [
        write?.id,
        JSON.stringify({
          accepted: [],
          refused: [{ sku: 'BB-BAM-M100', code: 'amazon.feed_timeout' }],
        }),
      ],
    );
    const log = await engine().listMovements(
      w.ctx,
      { skuId: w.sku, kind: 'adjust', offset: 0, limit: 5 },
      5,
    );
    expect(log.items[0]?.pushes.problems.map((p) => [p.reason, p.code])).toEqual([
      ['no_answer', 'amazon.feed_timeout'],
    ]);
  });

  it.each([
    ['provider.rejected', 'refused'],
    ['provider.auth_failed', 'sign_in'],
    ['provider.disconnected', 'sign_in'],
    ['amazon.no_seller', 'sign_in'],
    ['provider.unavailable', 'no_answer'],
    ['provider.rate_limited', 'no_answer'],
    ['provider.parser_failed', 'no_answer'],
    ['outbound.attempts_exhausted', 'no_answer'],
    ['amazon.feed_timeout', 'no_answer'],
    ['amazon.feed_no_result', 'no_answer'],
    ['provider.failed', 'other'],
    [null, 'other'],
  ])('[INV-5] a write that failed with %s reads as %s', (code, reason) => {
    expect(pushProblemReason(code)).toBe(reason);
  });

  it('[CAT-6] mapping later back-fills the unmapped orders’ movements once', async () => {
    const w = await world(10, 'BF-1');
    await catalogue.unmapListing(w.ctx, w.listings.website, clock);
    await engine().onListingMapped(w.ctx, {
      listingId: w.listings.website,
      masterSkuId: null,
      previousMasterSkuId: w.sku,
    });
    demand.lines.set(w.listings.website, [
      { orderLineId: randomUUID(), quantity: 2, dispatched: false, companyId: w.company },
      { orderLineId: randomUUID(), quantity: 1, dispatched: true, companyId: w.company },
    ]);
    await catalogue.mapListing(w.ctx, w.listings.website, w.sku, 'manual', null, clock);
    const change = { listingId: w.listings.website, masterSkuId: w.sku, previousMasterSkuId: null };
    await engine().onListingMapped(w.ctx, change);
    await engine().onListingMapped(w.ctx, change);
    expect(await stock(w)).toMatchObject({ onHand: 9, reserved: 2, available: 7 });
    expect((await latest(w)).get(w.listings.website)).toBe(7);
  });

  it('[INV-4] a sale on a listing whose write is still waiting replaces that write', async () => {
    const w = await world(10);
    // The website's first write (10) is still pending when the website sells 1.
    await sell(w, w.listings.website, 1);
    const site = (await queued(w)).filter((r) => r.listing_id === w.listings.website);
    expect(site.find((r) => r.state === 'pending')?.quantity).toBe('9');
    expect(site.some((r) => r.state === 'cancelled' && r.quantity === '10')).toBe(true);
  });

  it('[INV-4] an older write that lands after a newer one is corrected with a fresh write', async () => {
    const w = await world(10);
    await sendAll(w);
    await sell(w, w.listings.ebay1, 1);
    const first = (await queued(w)).find(
      (r) => r.listing_id === w.listings.website && r.state === 'pending',
    );
    const mark = (id: string, state: string, sentAt?: Date) =>
      withTenantTransaction(db, w.ctx, (trx) =>
        sql`UPDATE app.outbound_writes SET state = ${state}, sent_at = ${sentAt ?? null},
              result = ${state === 'sent' ? '{"accepted":1,"refused":[]}' : null}
             WHERE id = ${id}::uuid`.execute(trx),
      );
    await mark(first?.id ?? '', 'sending');
    await sell(w, w.listings.ebay1, 1);
    const second = (await queued(w)).find(
      (r) => r.listing_id === w.listings.website && r.state === 'pending',
    );
    expect(second?.quantity).toBe('8');
    await mark(second?.id ?? '', 'sent', new Date('2026-11-22T10:00:01Z'));
    await engine().recordPushResult(w.ctx, second?.id ?? '');
    await mark(first?.id ?? '', 'sent', new Date('2026-11-22T10:00:02Z'));
    await engine().recordPushResult(w.ctx, first?.id ?? '');
    const third = (await queued(w)).find(
      (r) => r.listing_id === w.listings.website && r.state === 'pending',
    );
    expect(third?.quantity).toBe('8');
  });

  it('[INV-3] buffer changes and sales of one SKU at the same time all complete (one lock order)', async () => {
    const w = await world(100);
    const work = Array.from({ length: 6 }, (_, i) =>
      i % 2 === 0
        ? engine().setListingBuffer(w.ctx, w.listings.website, i)
        : sell(w, w.listings.ebay1, 1).then(() => undefined),
    );
    await expect(Promise.all(work)).resolves.toBeDefined();
    expect(await stock(w)).toMatchObject({ reserved: 3 });
  });

  it('[INV-10] cancelling an order placed before the allocation was set leaves manual_sold alone', async () => {
    const w = await world(50);
    const before = order();
    await sell(w, w.listings.ebay1, 2, before);
    clock = new Date(NOW.getTime() + 60_000);
    await engine().saveAllocation(w.ctx, w.sku, {
      version: (await stock(w)).version,
      listings: [{ listingId: w.listings.ebay1, mode: 'manual', manualQty: 10 }],
      userId: null,
    });
    await sell(w, w.listings.ebay1, 3);
    await engine().release(w.ctx, {
      orderLineId: before,
      listingId: w.listings.ebay1,
      quantity: 2,
    });
    expect((await stock(w)).listings.find((l) => l.id === w.listings.ebay1)?.manual?.sold).toBe(3);
    clock = NOW;
  });

  it('[INV-3] [CAT-5] reserve, remap, then dispatch: the line works from its own reservation, and both SKUs end right', async () => {
    const w = await world(10, 'RM-X');
    const y = await catalogue.createSku(
      w.ctx,
      { sku: 'RM-Y', title: 'Y', shortDescription: 'Y', weightG: 1, vatType: 'standard' },
      null,
      clock,
    );
    await engine().stockIn(w.ctx, y, { quantity: 10, clientRef: randomUUID(), userId: null });
    // Another order already holds 3 of Y.
    await catalogue.upsertDiscovered(
      w.ctx,
      w.accounts.website,
      'website',
      [
        {
          externalSku: 'RM-Y',
          externalId: 'y',
          title: null,
          fulfilment: null,
          inventoryApi: null,
          quantity: null,
        },
      ],
      clock,
    );
    const yListing = (await engine().getStock(w.ctx, y))?.listings[0]?.id ?? '';
    await engine().onListingMapped(w.ctx, {
      listingId: yListing,
      masterSkuId: y,
      previousMasterSkuId: null,
    });
    await sell(w, yListing, 3);
    // Line L reserves 2 of X on ebay1, then ebay1 is remapped to Y.
    const line = order();
    await sell(w, w.listings.ebay1, 2, line);
    await catalogue.unmapListing(w.ctx, w.listings.ebay1, clock);
    await catalogue.mapListing(w.ctx, w.listings.ebay1, y, 'manual', null, clock);
    const change = { listingId: w.listings.ebay1, masterSkuId: y, previousMasterSkuId: w.sku };
    await engine().onListingMapped(w.ctx, change);
    await engine().onListingMapped(w.ctx, change);
    // The reservation moved with the line: X holds none, Y holds 3 + 2.
    expect(await stock(w)).toMatchObject({ onHand: 10, reserved: 0, available: 10 });
    expect(await stock(w, y)).toMatchObject({ onHand: 10, reserved: 5, available: 5 });
    await engine().dispatch(w.ctx, { orderLineId: line, listingId: w.listings.ebay1, quantity: 2 });
    expect(await stock(w)).toMatchObject({ onHand: 10, reserved: 0 });
    expect(await stock(w, y)).toMatchObject({ onHand: 8, reserved: 3, available: 5 });
    const remaps = await engine().listMovements(w.ctx, { skuId: w.sku, offset: 0, limit: 20 }, 50);
    expect(
      remaps.items.filter((m) => m.kind === 'release' && m.reservedChange === -2),
    ).toHaveLength(1);
  });

  it('[INV-3] a dispatch with no reservation leaves other orders’ reserved alone', async () => {
    const w = await world(10, 'NR-1');
    await sell(w, w.listings.website, 4);
    // A line first seen already shipped: no reserve of its own.
    await engine().dispatch(w.ctx, {
      orderLineId: order(),
      listingId: w.listings.ebay1,
      quantity: 2,
    });
    expect(await stock(w)).toMatchObject({ onHand: 8, reserved: 4, available: 4 });
    // A release of a line that never reserved changes nothing.
    expect(
      await engine().release(w.ctx, {
        orderLineId: order(),
        listingId: w.listings.ebay1,
        quantity: 9,
      }),
    ).toEqual({ applied: false });
    expect(await stock(w)).toMatchObject({ onHand: 8, reserved: 4 });
  });

  it('[INV-3] release after dispatch changes nothing; dispatch after release moves on hand only', async () => {
    const w = await world(10, 'RD-1');
    await sell(w, w.listings.website, 3);
    const shipped = order();
    await sell(w, w.listings.ebay1, 2, shipped);
    await engine().dispatch(w.ctx, {
      orderLineId: shipped,
      listingId: w.listings.ebay1,
      quantity: 2,
    });
    expect(
      await engine().release(w.ctx, {
        orderLineId: shipped,
        listingId: w.listings.ebay1,
        quantity: 2,
      }),
    ).toEqual({ applied: false });
    expect(await stock(w)).toMatchObject({ onHand: 8, reserved: 3 });
    const cancelled = order();
    await sell(w, w.listings.ebay1, 1, cancelled);
    await engine().release(w.ctx, {
      orderLineId: cancelled,
      listingId: w.listings.ebay1,
      quantity: 1,
    });
    // Shipped anyway: on hand goes down, other orders keep their 3 reserved.
    await engine().dispatch(w.ctx, {
      orderLineId: cancelled,
      listingId: w.listings.ebay1,
      quantity: 1,
    });
    expect(await stock(w)).toMatchObject({ onHand: 7, reserved: 3, available: 4 });
  });

  it('[INV-7] reconciliation runs one short transaction per SKU: a sale of another SKU is not held up', async () => {
    const w = await world(10, 'RC-1');
    const other = await catalogue.createSku(
      w.ctx,
      { sku: 'RC-2', title: 'Two', shortDescription: 'Two', weightG: 1, vatType: 'standard' },
      null,
      clock,
    );
    await engine().stockIn(w.ctx, other, { quantity: 10, clientRef: randomUUID(), userId: null });
    const found = await catalogue.upsertDiscovered(
      w.ctx,
      w.accounts.ebay1,
      'ebay',
      [
        {
          externalSku: 'RC-2',
          externalId: 'rc2',
          title: null,
          fulfilment: null,
          inventoryApi: true,
          quantity: 3,
        },
      ],
      clock,
    );
    const otherListing = found.autoMapped[0]?.listingId ?? '';
    await engine().onListingMapped(w.ctx, {
      listingId: otherListing,
      masterSkuId: other,
      previousMasterSkuId: null,
    });
    await sendAll(w);
    const scan = new Date(clock.getTime() + 3_600_000);
    await catalogue.upsertDiscovered(
      w.ctx,
      w.accounts.ebay1,
      'ebay',
      [
        {
          externalSku: 'RC-1',
          externalId: 'x',
          title: null,
          fulfilment: null,
          inventoryApi: true,
          quantity: 4,
        },
        {
          externalSku: 'RC-2',
          externalId: 'rc2',
          title: null,
          fulfilment: null,
          inventoryApi: true,
          quantity: 3,
        },
      ],
      scan,
    );
    // Between the SKUs' transactions, a sale of the first SKU's other listing goes through at once.
    let calls = 0;
    const between = async <T>(fn: (ctx: TenantContext) => Promise<T>): Promise<T> => {
      calls += 1;
      // With one transaction for the whole account, this sale would wait for the run to end.
      if (calls === 3) await sell(w, w.listings.website, 1);
      return fn(w.ctx);
    };
    const result = await engine().reconcile(between, w.accounts.ebay1, scan);
    expect(result.checked).toBe(2);
    // One read, then one transaction per SKU.
    expect(calls).toBe(3);
  });

  it('[TEN-6] one workspace’s stock is invisible to another', async () => {
    const a = await world(10, 'ISO-1');
    const b = await world(3, 'ISO-2');
    expect(await engine().getStock(b.ctx, a.sku)).toBeUndefined();
    await expect(
      engine().stockIn(b.ctx, a.sku, { quantity: 1, clientRef: randomUUID(), userId: null }),
    ).rejects.toMatchObject({ code: 'not_found' });
    expect(
      (await engine().listStock(b.ctx, { offset: 0, limit: 10 }, 100)).items.map((r) => r.sku),
    ).toEqual(['ISO-2']);
    clock = NOW;
  });
});
