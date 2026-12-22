import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { TenantContext } from '@omnibridge/core';
import { startRoleCluster, type RoleCluster } from '@omnibridge/testkit';
import { sql } from 'kysely';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AmazonAccountRepository } from './amazon.ts';
import { DeletionLog } from './deletion.ts';
import { migrateMain } from './migrate.ts';
import { createMainDb, type MainDbHandle } from './pool.ts';
import { Tenancy, withTenantTransaction } from './tenant.ts';

/** What the restore runbook and the drill run on a restored db-main (invariant 10). */
const REPLAY = readFileSync(
  new URL('../../../infra/backup/apply-account-deletions.sql', import.meta.url),
  'utf8',
);
const T0 = new Date('2026-12-01T09:00:00.000Z');
const DAY10 = new Date('2026-12-11T09:00:00.000Z');

/**
 * T-1804 (AMZ-13, DEL-3, PRD 7.3, ADR-105): day 10 in db-main. The order records and lines stay
 * whole, the listings they point to stay as IDs, and everything else of the account goes, on the
 * day and again after a restore.
 */
describe('an Amazon account deleted from db-main (AMZ-13, DEL-3)', () => {
  let cluster: RoleCluster;
  let root: pg.Pool;
  let worker: MainDbHandle;
  let app: MainDbHandle;

  interface World {
    ws: string;
    ctx: TenantContext;
    company: string;
    account: string;
    /** The listing an order line points to, one nothing points to, one only the stock log names. */
    ordered: string;
    spare: string;
    counted: string;
    order: string;
    movement: string;
  }

  const insert = async (table: string, row: Record<string, unknown>) => {
    const keys = Object.keys(row);
    await root.query(
      `INSERT INTO app.${table} (${keys.join(', ')})
       VALUES (${keys.map((_, i) => `$${String(i + 1)}`).join(', ')})`,
      Object.values(row),
    );
  };

  /** A used Amazon account: at least one row in every store that names a channel account. */
  const usedAccount = async (at?: Pick<World, 'ws' | 'company'>): Promise<World> => {
    const ws = at?.ws ?? randomUUID();
    const company = at?.company ?? randomUUID();
    const [account, carrier, sku, order, shipment, write, movement, note] = Array.from(
      { length: 8 },
      () => randomUUID(),
    ) as [string, string, string, string, string, string, string, string];
    const [ordered, spare, counted] = [randomUUID(), randomUUID(), randomUUID()];
    if (at === undefined) {
      await insert('workspaces', { id: ws, name: 'Day 10' });
      await insert('companies', {
        id: company,
        workspace_id: ws,
        legal_name: 'D Ltd',
        trading_name: 'D',
        address_line1: '1 Road',
        address_city: 'Town',
        address_postcode: 'TE1 1ST',
      });
      await insert('data_keys', {
        workspace_id: ws,
        version: 1,
        kek_version: 1,
        wrapped_key: Buffer.alloc(65),
      });
    }
    for (const [id, provider] of [
      [account, 'amazon'],
      [carrier, 'evri'],
    ]) {
      await insert('channel_accounts', {
        id,
        workspace_id: ws,
        company_id: company,
        provider,
        display_name: 'Account',
      });
    }
    const own = { workspace_id: ws, channel_account_id: account };
    await insert('amazon_accounts', {
      ...own,
      company_id: company,
      selling_partner_id: `A${randomUUID().replaceAll('-', '').slice(0, 13).toUpperCase()}`,
      authorised_at: T0,
      created_at: T0,
    });
    await insert('master_skus', {
      workspace_id: ws,
      id: sku,
      sku: `SKU-${sku}`,
      title: 'T',
      short_description: 's',
      created_at: T0,
      updated_at: T0,
    });
    for (const id of [ordered, spare, counted]) {
      await insert('listings', {
        ...own,
        id,
        provider: 'amazon',
        origin: 'amazon',
        external_sku: `EXT-${id}`,
        external_id: `ASIN-${id}`,
        title: 'A synthetic product title',
        fulfilment: 'mfn',
        channel_qty: 4,
        master_sku_id: sku,
        mapping_source: 'manual',
        mapped_at: T0,
        stock_mode: 'manual',
        manual_qty: 3,
        last_sent_qty: 4,
        discovered_at: T0,
        last_seen_at: T0,
        updated_at: T0,
      });
    }
    await insert('orders', {
      ...own,
      id: order,
      company_id: company,
      provider: 'amazon',
      origin: 'amazon',
      external_order_id: `O-${order}`,
      pii_subject: `${account}:O-${order}`,
      status: 'dispatched',
      raw_status: 'Shipped',
      placed_at: T0,
      source_updated_at: T0,
      tax_point_date: '2026-12-01',
      goods_pence: 1200,
      gross_pence: 1200,
      stock_moves: true,
      created_at: T0,
      updated_at: T0,
    });
    await insert('order_lines', {
      workspace_id: ws,
      id: randomUUID(),
      company_id: company,
      order_id: order,
      line_no: 1,
      external_line_id: 'L1',
      external_sku: `EXT-${ordered}`,
      listing_id: ordered,
      quantity: 1,
      unit_gross_pence: 1200,
      line_gross_pence: 1200,
      provisional_rate_bp: 2000,
      stored_unmapped: false,
      created_at: T0,
    });
    await insert('outbound_writes', {
      ...own,
      id: write,
      provider: 'amazon',
      operation: 'amazon.stock',
      idempotency_key: `k:${write}`,
      payload: JSON.stringify({ sku: `EXT-${spare}`, quantity: 4 }),
      progress: JSON.stringify({ feed_id: 'F1' }),
      state: 'pending',
      created_at: T0,
      updated_at: T0,
    });
    await insert('listing_writes', {
      workspace_id: ws,
      outbound_write_id: write,
      listing_id: spare,
      quantity: 4,
      created_at: T0,
    });
    await insert('stock_movements', {
      workspace_id: ws,
      id: movement,
      master_sku_id: sku,
      kind: 'allocation',
      source_kind: 'allocation',
      source_id: movement,
      on_hand_change: 0,
      reserved_change: 0,
      on_hand_after: 5,
      reserved_after: 0,
      listing_id: counted,
      created_at: T0,
    });
    await insert('movement_pushes', {
      workspace_id: ws,
      movement_id: movement,
      outbound_write_id: write,
    });
    await insert('stock_reconciliations', {
      ...own,
      id: randomUUID(),
      listing_id: spare,
      channel_qty: 4,
      target: 3,
      created_at: T0,
    });
    await insert('shipments', {
      workspace_id: ws,
      id: shipment,
      company_id: company,
      carrier_account_id: carrier,
      provider: 'evri',
      service_code: 'standard',
      status: 'created',
      idempotency_key: `key:${shipment}`,
      label_format: 'THERMAL',
      created_at: T0,
      updated_at: T0,
    });
    await insert('shipment_orders', {
      workspace_id: ws,
      shipment_id: shipment,
      order_id: order,
      company_id: company,
      position: 1,
      tracking_write_id: write,
    });
    const company_id = company;
    await insert('amazon_reports', { ...own, company_id, kind: 'health', read_at: T0 });
    await insert('amazon_health_snapshots', {
      ...own,
      company_id,
      day: '2026-12-01',
      account_status: 'normal',
      metrics: '{}',
      parser_version: 1,
      captured_at: T0,
    });
    await insert('amazon_feedback', {
      ...own,
      id: randomUUID(),
      company_id,
      order_ref: `O-${order.slice(0, 8)}`,
      stars: 2,
      left_on: '2026-12-01',
      comment: 'A synthetic comment',
      first_seen_at: T0,
      updated_at: T0,
    });
    await insert('amazon_returns', {
      ...own,
      id: randomUUID(),
      company_id,
      order_ref: `O-${order.slice(0, 8)}`,
      rma: 'R-1',
      requested_on: '2026-12-01',
      status: 'Approved',
      skus: '{}',
      refunded_pence: 0,
      a_to_z: false,
      first_seen_at: T0,
      updated_at: T0,
    });
    await insert('amazon_solicitations', {
      ...own,
      order_id: order,
      company_id,
      state: 'not_eligible',
      checked_at: T0,
    });
    await insert('amazon_review_settings', {
      ...own,
      company_id,
      enabled: true,
      excluded_skus: '{}',
      updated_at: T0,
    });
    await insert('channel_stock_settings', { ...own, buffer: 2, updated_at: T0 });
    await insert('sync_cursors', { ...own, stream: 'orders.changes', updated_at: T0 });
    await insert('amazon_rate_buckets', {
      ...own,
      operation: 'patchListingsItem',
      rate: 5,
      burst: 5,
      tokens: 5,
      refilled_at: T0,
    });
    await insert('api_usage_daily', {
      ...own,
      provider: 'amazon',
      api: 'listings',
      day: '2026-12-01',
      calls: 3,
      updated_at: T0,
    });
    await insert('notifications', {
      ...own,
      id: note,
      company_id: company,
      type: 'channel.auth_lost',
      severity: 'critical',
      tab: 'connections',
      record_kind: 'channel_account',
      record_id: account,
      created_at: T0,
      updated_at: T0,
    });
    await insert('oauth_states', {
      ...own,
      state_hash: Buffer.alloc(32, account),
      user_id: randomUUID(),
      provider: 'amazon',
      created_at: T0,
      expires_at: new Date(T0.getTime() + 600_000),
    });
    await insert('credentials', {
      ...own,
      id: randomUUID(),
      kind: 'amazon.refresh_token',
      slot: 'current',
      encrypted_value: Buffer.from('ciphertext'),
      key_version: 1,
    });
    return {
      ws,
      company,
      account,
      ordered,
      spare,
      counted,
      order,
      movement,
      ctx: { workspaceId: ws, companyIds: [company] },
    };
  };

  /** Every store that names a channel account, with the rows it still holds for this one. */
  const stores = async (w: World): Promise<Record<string, number>> => {
    const { rows: tables } = await root.query<{ name: string }>(
      `SELECT c.table_name AS name FROM information_schema.columns c
         JOIN information_schema.tables t USING (table_schema, table_name)
        WHERE c.table_schema = 'app' AND c.column_name = 'channel_account_id'
          AND t.table_type = 'BASE TABLE' ORDER BY 1`,
    );
    const out: Record<string, number> = {};
    for (const { name } of tables) {
      const { rows } = await root.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM app.${name} WHERE channel_account_id = $1`,
        [w.account],
      );
      if ((rows[0]?.n ?? 0) > 0) out[name] = rows[0]?.n ?? 0;
    }
    return out;
  };
  const one = async (sql: string, ...args: unknown[]) =>
    (await root.query<Record<string, unknown>>(sql, args)).rows[0];
  const markDeleted = (w: World) =>
    root.query(
      `UPDATE app.amazon_accounts SET deletion_cause = 'revoked', deletion_started_at = $2,
              deleted_at = $3, selling_partner_id = NULL, checked_at = NULL
        WHERE channel_account_id = $1`,
      [w.account, T0, DAY10],
    );
  const purge = (w: World, ctx = w.ctx, db = worker) =>
    new Tenancy(db.db).run(ctx, (c) =>
      new AmazonAccountRepository(db.db, { environment: 'mock' }).purge(c, w.account, DAY10),
    );
  const certificate = (w: World) =>
    new Tenancy(app.db).run(w.ctx, (c) => new DeletionLog(app.db).certificate(c, w.account));

  const GONE = {
    outbound_writes: 1,
    stock_reconciliations: 1,
    listings: 2,
    channel_stock_settings: 1,
    sync_cursors: 1,
    amazon_rate_buckets: 1,
    api_usage_daily: 1,
    amazon_health_snapshots: 1,
    amazon_feedback: 1,
    amazon_reports: 1,
    amazon_returns: 1,
    amazon_solicitations: 1,
    amazon_review_settings: 1,
    notifications: 1,
    oauth_states: 1,
    credentials: 1,
  };
  const KEPT = { orders: 1, order_lines: 1, listing_ids: 1 };
  /** The statutory subset, the account's own row, and the record of the deletion. */
  const LEFT = { account_deletions: 1, amazon_accounts: 1, listings: 1, orders: 1 };

  /** Only the statutory subset is left of the account (PRD 7.3). */
  const expectOnlyTheSubset = async (w: World, before: Record<string, unknown>[]) => {
    expect(await stores(w)).toEqual(LEFT);
    // Orders and lines: whole, to the byte.
    expect(await records(w)).toEqual(before);
    // The listing the line points to: its IDs, and nothing Amazon said about it.
    const listing = await one(
      'SELECT * FROM app.listings WHERE channel_account_id = $1',
      w.account,
    );
    expect(listing).toMatchObject({
      id: w.ordered,
      external_sku: `EXT-${w.ordered}`,
      external_id: `ASIN-${w.ordered}`,
      title: null,
      fulfilment: null,
      channel_qty: null,
      master_sku_id: null,
      stock_mode: 'auto',
      manual_qty: null,
      last_sent_qty: null,
      ended_at: DAY10,
      discovered_at: DAY10,
    });
    // The stock log is the workspace's own: the movement stays and no longer names the listing.
    expect(
      await one('SELECT kind, listing_id FROM app.stock_movements WHERE id = $1', w.movement),
    ).toEqual({ kind: 'allocation', listing_id: null });
    expect(
      await one('SELECT tracking_write_id FROM app.shipment_orders WHERE order_id = $1', w.order),
    ).toEqual({ tracking_write_id: null });
  };
  const records = async (w: World) => [
    ...(
      await root.query<Record<string, unknown>>('SELECT * FROM app.orders WHERE id = $1', [w.order])
    ).rows,
    ...(
      await root.query<Record<string, unknown>>(
        'SELECT * FROM app.order_lines WHERE order_id = $1',
        [w.order],
      )
    ).rows,
  ];

  beforeAll(async () => {
    cluster = await startRoleCluster('db-main', 'omnibridge', ['ob_owner', 'ob_app', 'ob_worker']);
    await migrateMain(cluster.connection('ob_owner'));
    root = new pg.Pool({ connectionString: cluster.container.getConnectionUri(), max: 2 });
    worker = createMainDb({ ...cluster.connection('ob_worker'), max: 2 });
    app = createMainDb({ ...cluster.connection('ob_app'), max: 2 });
  }, 300_000);

  afterAll(async () => {
    await Promise.all([root.end(), worker.destroy(), app.destroy()]);
    await cluster.container.stop();
  });

  it('[AMZ-13][DEL-3] day 10 leaves the orders and lines whole, their listings as IDs, and nothing else; the certificate counts both', async () => {
    const w = await usedAccount();
    const neighbour = await usedAccount(w);
    const elsewhere = await usedAccount();
    // The fixture reaches every store the purge names, so nothing passes by being empty.
    expect(Object.keys(await stores(w))).toEqual(
      expect.arrayContaining(Object.keys(GONE).filter((k) => k !== 'listings')),
    );
    const [mine, next, other] = [
      await records(w),
      await stores(neighbour),
      await stores(elsewhere),
    ];
    expect((await certificate(w)).mainDb).toBeNull();

    await markDeleted(w);
    expect(await purge(w)).toEqual(GONE);
    await expectOnlyTheSubset(w, mine);
    expect((await certificate(w)).mainDb).toEqual({ deletedAt: DAY10, deleted: GONE, kept: KEPT });
    // Another account of the workspace, and another workspace, lose nothing.
    expect(await stores(neighbour)).toEqual(next);
    expect(await stores(elsewhere)).toEqual(other);

    // Again: nothing left to delete, and the first record stands.
    expect(Object.values(await purge(w)).every((n) => n === 0)).toBe(true);
    expect((await certificate(w)).mainDb).toEqual({ deletedAt: DAY10, deleted: GONE, kept: KEPT });
  });

  it('[AMZ-13][TEN-1] it runs only for an account marked deleted, in its own workspace, as the worker', async () => {
    const w = await usedAccount();
    const before = await stores(w);
    await expect(purge(w)).rejects.toThrow('marked deleted');
    await markDeleted(w);
    const other = await usedAccount();
    await expect(purge(w, other.ctx)).rejects.toThrow('marked deleted');
    await expect(purge(w, w.ctx, app)).rejects.toThrow('permission denied');
    expect(await stores(w)).toEqual(before);
  });

  it('[AMZ-13] a long history is deleted whole: the purge has its own time limit, and the job’s comes back after it', async () => {
    const w = await usedAccount();
    await markDeleted(w);
    // Deleting takes longer than any one statement of a job may.
    await root.query(`
      CREATE FUNCTION app.test_slow() RETURNS trigger LANGUAGE plpgsql AS
        $$ BEGIN PERFORM pg_sleep(1); RETURN OLD; END $$;
      CREATE TRIGGER test_slow BEFORE DELETE ON app.sync_cursors
        FOR EACH ROW EXECUTE FUNCTION app.test_slow();`);
    const job = createMainDb({ ...cluster.connection('ob_worker'), statement_timeout: 500 });
    try {
      const after = await new Tenancy(job.db).run(w.ctx, async (c) => {
        const amazon = new AmazonAccountRepository(job.db, { environment: 'mock' });
        expect(await amazon.purge(c, w.account, DAY10)).toEqual(GONE);
        return withTenantTransaction(job.db, c, (trx) =>
          sql<{ limit: string }>`SELECT current_setting('statement_timeout') AS limit`.execute(trx),
        );
      });
      expect(after.rows).toEqual([{ limit: '500ms' }]);
    } finally {
      await job.destroy();
      await root.query('DROP FUNCTION app.test_slow() CASCADE');
    }
  });

  it('[INV-3][DEL-3] the stock log and the record of a deletion stay append-only for the app and the worker', async () => {
    const w = await usedAccount();
    await markDeleted(w);
    await purge(w);
    for (const db of [app, worker]) {
      const run = (sql: string) => {
        const client = new pg.Client(cluster.connection(db === app ? 'ob_app' : 'ob_worker'));
        return client
          .connect()
          .then(() =>
            client.query(
              `BEGIN; SET LOCAL app.workspace_id = '${w.ws}'; SET LOCAL app.company_ids = '{${w.company}}';
               SET LOCAL app.account_purge = 'on'; ${sql}; COMMIT`,
            ),
          )
          .finally(() => client.end());
      };
      await expect(run('UPDATE app.stock_movements SET listing_id = NULL')).rejects.toThrow(
        'append-only',
      );
      await expect(run(`UPDATE app.account_deletions SET kept = '{}'`)).rejects.toThrow(
        'permission denied',
      );
      await expect(run('DELETE FROM app.account_deletions')).rejects.toThrow('permission denied');
    }
  });

  it('[DEL-2][AMZ-13][AT-8] a db-main restored from before day 10 has the deletion applied again', async () => {
    const w = await usedAccount();
    const neighbour = await usedAccount(w);
    const [mine, next] = [await records(w), await stores(neighbour)];
    // The restored copy knows no clock and no deletion; only the off-site journal does.
    const line = (extra: object) =>
      JSON.stringify({
        at: DAY10.toISOString(),
        workspace_id: w.ws,
        run_id: randomUUID(),
        trigger: 'amazon_revocation',
        ...extra,
      });
    const lines = [
      line({ pii_ref: randomUUID(), channel_account_id: w.account }),
      line({ type: 'account_deleted', channel_account_id: w.account }),
      // A retried run journals its line twice.
      line({ type: 'account_deleted', channel_account_id: w.account }),
      // An account connected after the backup was taken: the copy never had it.
      line({ type: 'account_deleted', channel_account_id: randomUUID() }),
    ];
    const replay = async () => {
      const c = new pg.Client({ connectionString: cluster.container.getConnectionUri() });
      await c.connect();
      try {
        await c.query('CREATE TEMP TABLE replay_journal (line text)');
        for (const l of lines) await c.query('INSERT INTO replay_journal VALUES ($1)', [l]);
        await c.query(REPLAY);
      } finally {
        await c.end();
      }
    };
    await replay();
    await expectOnlyTheSubset(w, mine);
    expect(
      await one(
        `SELECT a.deleted_at, a.selling_partner_id, c.archived_at FROM app.amazon_accounts a
           JOIN app.channel_accounts c ON c.id = a.channel_account_id WHERE c.id = $1`,
        w.account,
      ),
    ).toEqual({ deleted_at: DAY10, selling_partner_id: null, archived_at: DAY10 });
    expect((await certificate(w)).mainDb).toEqual({ deletedAt: DAY10, deleted: GONE, kept: KEPT });
    expect(await stores(neighbour)).toEqual(next);
    // Safe to run twice (docs/ops/runbooks/restore.md).
    await replay();
    await expectOnlyTheSubset(w, mine);
  });
});
