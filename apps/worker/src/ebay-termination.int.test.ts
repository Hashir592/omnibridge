import { randomUUID } from 'node:crypto';
import type { TenantContext } from '@omnibridge/core';
import {
  AuditLog,
  CatalogueRepository,
  ChannelAccountRepository,
  createMainDb,
  DeletionLog,
  EbayTerminationWatch,
  migrateMain,
  Tenancy,
  type MainDbHandle,
} from '@omnibridge/db';
import type { JobDefinition, RunningJob, SendInput } from '@omnibridge/queue';
import { startRoleCluster, type RoleCluster } from '@omnibridge/testkit';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ebayAccountPurgeHandler, ebayTerminateHandler } from './ebay-termination.ts';

const T0 = new Date('2026-12-04T10:00:00.000Z');
const HOUR_MS = 3_600_000;

/**
 * T-1805 (EBAY-11, DEL-1, DEL-3, ADR-108): an eBay termination on db-main, as the worker runs it.
 * What goes and what stays per store is packages/db/src/account-deletion.int.test.ts.
 */
describe('an eBay termination in db-main (EBAY-11, DEL-1, DEL-3)', () => {
  let cluster: RoleCluster;
  let root: pg.Pool;
  let db: MainDbHandle;
  let tenancy: Tenancy;
  let clock = T0;
  const termination = randomUUID();
  const sent: { type: string; account: string | undefined; startAfter: Date | undefined }[] = [];
  const queue = {
    send: <P>(def: JobDefinition, input: SendInput<P>) => {
      sent.push({ type: def.type, account: input.channelAccountId, startAfter: input.startAfter });
      return Promise.resolve({ id: randomUUID(), created: true });
    },
  };
  const run = (
    ws: string,
    handler: (job: RunningJob<{ termination_id: string }>) => Promise<unknown>,
    account?: string,
  ) =>
    tenancy.runWorkspace({ workspaceId: ws }, (ctx) =>
      handler({
        jobId: randomUUID(),
        ctx,
        envelope: {
          workspace_id: ws,
          ...(account === undefined ? {} : { channel_account_id: account }),
          idempotency_key: randomUUID(),
          attempt: 1,
          type: 'ebay.terminate',
          payload: { termination_id: termination },
        },
        payload: { termination_id: termination },
        attempt: 1,
        progress: () => Promise.resolve(),
      }),
    );
  const terminate = (ws: string) =>
    run(
      ws,
      ebayTerminateHandler({
        accounts: new ChannelAccountRepository(db.db),
        listings: new CatalogueRepository(db.db),
        stock: { onListingsEnded: () => Promise.resolve() },
        audit: new AuditLog(db.db),
        queue,
        now: () => clock,
      }),
    );
  const purge = (ws: string, account: string) =>
    run(
      ws,
      ebayAccountPurgeHandler({
        accounts: new ChannelAccountRepository(db.db),
        queue,
        now: () => clock,
      }),
      account,
    );
  /** The buyer records' run, as the deletion job logs it. */
  const buyersGone = (ws: string, account: string, at: Date) =>
    tenancy.runWorkspace({ workspaceId: ws }, (ctx) =>
      new DeletionLog(db.db).record(
        ctx,
        {
          id: randomUUID(),
          trigger: 'ebay_termination',
          scopeType: 'channel_account',
          scope: { type: 'channel_account', channel_account_id: account },
          channelAccountId: account,
          startedAt: at,
          finishedAt: at,
        },
        [],
      ),
    );
  const progress = () => new EbayTerminationWatch(db.db).progress();
  const certificate = (ws: string, account: string) =>
    tenancy.runWorkspace({ workspaceId: ws }, (ctx: TenantContext) =>
      new DeletionLog(db.db).certificate(ctx, account),
    );

  /** A workspace with an eBay account that has a token, a listing and a sync position. */
  const seller = async (connectedAt = new Date(T0.getTime() - 30 * 24 * HOUR_MS)) => {
    const [ws, company, account, listing] = [
      randomUUID(),
      randomUUID(),
      randomUUID(),
      randomUUID(),
    ];
    await root.query("INSERT INTO app.workspaces (id, name) VALUES ($1, 'Termination')", [ws]);
    await root.query(
      `INSERT INTO app.companies (id, workspace_id, legal_name, trading_name, address_line1,
                                  address_city, address_postcode)
       VALUES ($1, $2, 'T Ltd', 'T', '1 Road', 'Town', 'TE1 1ST')`,
      [company, ws],
    );
    await root.query(
      `INSERT INTO app.channel_accounts (id, workspace_id, company_id, provider, display_name,
                                         created_at)
       VALUES ($1, $2, $3, 'ebay', 'eBay UK', $4)`,
      [account, ws, company, connectedAt],
    );
    await root.query(
      `INSERT INTO app.listings (workspace_id, id, origin, channel_account_id, provider,
                                 external_sku, external_id, title, discovered_at, last_seen_at,
                                 updated_at)
       VALUES ($1, $2, 'ebay', $3, 'ebay', 'S-1', '1', 'Mock mug', $4, $4, $4)`,
      [ws, listing, account, T0],
    );
    await root.query(
      `INSERT INTO app.sync_cursors (workspace_id, channel_account_id, stream, updated_at)
       VALUES ($1, $2, 'orders.changes', $3)`,
      [ws, account, T0],
    );
    return { ws, account };
  };

  beforeAll(async () => {
    cluster = await startRoleCluster('db-main', 'omnibridge', ['ob_owner', 'ob_worker']);
    await migrateMain(cluster.connection('ob_owner'));
    root = new pg.Pool({ connectionString: cluster.container.getConnectionUri(), max: 1 });
    db = createMainDb({ ...cluster.connection('ob_worker'), max: 2 });
    tenancy = new Tenancy(db.db);
  }, 300_000);

  afterAll(async () => {
    await Promise.all([root.end(), db.destroy()]);
    await cluster.container.stop();
  });

  it('[EBAY-11][DEL-1] an account connected after the termination started keeps its data, also when its workspace’s job runs late', async () => {
    const { rows: before } = await root.query('SELECT 1 FROM app.ebay_terminations');
    expect(before).toEqual([]);
    const old = await seller();
    const late = await seller(new Date(T0.getTime() + 2 * 24 * HOUR_MS));
    await root.query(
      `INSERT INTO app.ebay_terminations (id, started_at, started_by, deadline_at)
       VALUES ($1, $2, $1, $2::timestamptz + interval '10 days')`,
      [termination, T0],
    );
    clock = new Date(T0.getTime() + 3 * 24 * HOUR_MS);
    try {
      expect(await terminate(late.ws)).toEqual({ accounts: 0 });
      expect(await terminate(old.ws)).toEqual({ accounts: 1 });
      expect(sent.map((s) => s.account)).toEqual([old.account]);
      // A job that names it all the same is refused by the database, and changes nothing.
      await expect(purge(late.ws, late.account)).rejects.toThrow('ebay_account_purge');
      const { rows } = await root.query(
        `SELECT c.archived_at, l.ended_at,
                (SELECT count(*)::int FROM app.sync_cursors s WHERE s.channel_account_id = c.id) AS cursors
           FROM app.channel_accounts c JOIN app.listings l ON l.channel_account_id = c.id
          WHERE c.id = $1`,
        [late.account],
      );
      expect(rows).toEqual([{ archived_at: null, ended_at: null, cursors: 1 }]);
      await purge(old.ws, old.account);
      expect(await progress()).toMatchObject({ accountsTotal: 1 });
    } finally {
      clock = T0;
      sent.length = 0;
      await root.query('DELETE FROM app.ebay_terminations');
      await root.query(
        `TRUNCATE app.account_deletions, app.sync_cursors, app.listings, app.channel_accounts CASCADE`,
      );
    }
  });

  it('[EBAY-11][DEL-1][DEL-3] it is complete only when every account’s buyer records and its data in the main database are both gone', async () => {
    const [a, b] = [await seller(), await seller()];
    await root.query(
      `INSERT INTO app.ebay_terminations (id, started_at, started_by, deadline_at)
       VALUES ($1, $2, $1, $2::timestamptz + interval '10 days')`,
      [termination, T0],
    );
    for (const { ws } of [a, b]) await terminate(ws);
    // Nothing reads or writes eBay for them from now on; the data goes an hour later.
    const { rows } = await root.query<{ archived: boolean; ended: boolean }>(
      `SELECT bool_and(c.archived_at IS NOT NULL) AS archived,
              bool_and(l.ended_at IS NOT NULL) AS ended
         FROM app.channel_accounts c JOIN app.listings l ON l.channel_account_id = c.id`,
    );
    expect(rows).toEqual([{ archived: true, ended: true }]);
    expect(sent).toEqual(
      [a, b].map(({ account }) => ({
        type: 'ebay.account_purge',
        account,
        startAfter: new Date(T0.getTime() + HOUR_MS),
      })),
    );
    expect(await progress()).toMatchObject({
      accountsTotal: 2,
      accountsDone: 0,
      completedAt: null,
    });

    // The first account: its data, then its buyers. The second: its buyers only.
    clock = new Date(T0.getTime() + HOUR_MS);
    sent.length = 0;
    await purge(a.ws, a.account);
    expect(sent.map((s) => [s.type, s.account])).toEqual([['pii.delete', a.account]]);
    expect(await progress()).toMatchObject({ accountsDone: 0, completedAt: null });
    await buyersGone(a.ws, a.account, new Date(clock.getTime() + 60_000));
    await buyersGone(b.ws, b.account, new Date(clock.getTime() + 60_000));
    expect(await progress()).toMatchObject({ accountsDone: 1, completedAt: null });

    const later = new Date(clock.getTime() + 2 * HOUR_MS);
    clock = later;
    await purge(b.ws, b.account);
    expect(await progress()).toMatchObject({ accountsDone: 2, completedAt: later });
    const done = await certificate(b.ws, b.account);
    expect(done.mainDb).toMatchObject({
      deletedAt: later,
      deleted: { listings: 1, sync_cursors: 1 },
      kept: { orders: 0, vat_ledger: 0 },
    });

    // The watch queues the jobs again until it is complete: a second run changes nothing.
    clock = new Date(later.getTime() + HOUR_MS);
    await terminate(b.ws);
    await purge(b.ws, b.account);
    expect((await certificate(b.ws, b.account)).mainDb).toEqual(done.mainDb);
    expect(await progress()).toMatchObject({ accountsDone: 2, completedAt: later });

    // An account connected afterwards, with OmniBridge's new eBay keys, is no part of it.
    await seller(new Date(later.getTime() + HOUR_MS));
    expect(await progress()).toMatchObject({
      accountsTotal: 2,
      accountsDone: 2,
      completedAt: later,
    });
  });
});
