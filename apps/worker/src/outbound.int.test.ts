import { randomUUID } from 'node:crypto';
import { Notifier, providerDay, type TenantContext } from '@omnibridge/core';
import { generateKekLine, parseKeyring, Secret } from '@omnibridge/crypto';
import {
  AccountCredentials,
  AmazonBucketRepository,
  ChannelAccountRepository,
  CompanyRepository,
  ConnectionRepository,
  createMainDb,
  CredentialRepository,
  EbayBudgetRepository,
  EbayRateLimitRepository,
  EbayRevisionGuard,
  EbayShopRepository,
  JobLeaseRepository,
  migrateMain,
  NotificationRepository,
  OutboundWriteRepository,
  SyncCursorRepository,
  Tenancy,
  WorkspaceRepository,
  type MainDbHandle,
} from '@omnibridge/db';
import { AmazonGovernor } from '@omnibridge/governor-amazon';
import { EBAY_DAILY_CAPS, EbayGovernor } from '@omnibridge/governor-ebay';
import { createLogger } from '@omnibridge/logger';
import { createEbayAdapter, ebayOrderStream } from '@omnibridge/provider-ebay';
import {
  AccessTokenCache,
  AuthFailed,
  ProviderHttp,
  runIncrementalSync,
  runOutboundSend,
  type OutboundPorts,
} from '@omnibridge/provider-kit';
import { buildMockServer } from '@omnibridge/provider-mocks';
import { createWebsiteAdapter } from '@omnibridge/provider-website';
import { websiteChannelOrder } from './orders.ts';
import { OutboundQueue, type PreparingJob } from '@omnibridge/queue';
import { startRoleCluster, type RoleCluster } from '@omnibridge/testkit';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createProviderGovernor } from './governor.ts';
import { gateEbayAccounts, provenEbayCredentials } from './ebay-first-call.ts';
import { ebayHourlyHandler } from './ebay-hourly.ts';
import { outboundOperations, outboundSendHandler } from './outbound.ts';

const logger = createLogger({ service: 'test', version: '0', destination: { write: () => 0 } });
const address = { line1: '1 Example Street', city: 'Testville', postcode: 'TE1 1ST' };
/** One master key for the whole test: tokens stored and read under it. */
const keyring = parseKeyring('secrets', generateKekLine(1));

/**
 * The outbound send path end to end (T-0702): writes queued through OutboundQueue, sent by the
 * outbound.send handler to the eBay mock through the real governors, with the switches read just
 * before each send. The mock counts what actually reached it.
 */
describe('outbound writes, switches and governors against the eBay mock (SAFE-2, SAFE-3, RL-2)', () => {
  let cluster: RoleCluster;
  let db: MainDbHandle;
  let root: pg.Pool;
  let tenancy: Tenancy;
  const mock = buildMockServer(createLogger({ service: 'mock', version: '0', level: 'silent' }));
  const pushes: string[] = [];
  /** EBAY-8: the Developer Analytics reads the mock received. */
  const limitReads: string[] = [];
  /** EBAY-6: the Trading calls the mock received, by name. */
  const tradingCalls: string[] = [];
  const reads: string[] = [];
  /** eBay shipping fulfilments the mock received (TRK-1). */
  const fulfilments: string[] = [];
  let http: ProviderHttp;
  let mockUrl = '';
  let ports: OutboundPorts;
  const sent: { writeId: string; startAfter: Date | undefined }[] = [];
  let outbound: OutboundQueue;
  const writes = () => new OutboundWriteRepository(db.db);
  const connections = () => new ConnectionRepository(db.db, { environment: 'mock' });
  let caps: Record<string, number> = {
    'identity.user_token': 1000,
    'sell.inventory': 1000,
    'sell.fulfillment': 1000,
  };

  const ebay = () =>
    Promise.resolve(
      createEbayAdapter({
        http,
        clientId: new Secret('synthetic-client-id'),
        clientSecret: new Secret('synthetic-client-secret'),
      }),
    );

  /** A workspace with one eBay account, connected. */
  async function workspace(): Promise<{ id: string; account: string; key: string }> {
    const id = randomUUID();
    await tenancy.run({ workspaceId: id, companyIds: [] }, (c) =>
      new WorkspaceRepository(db.db).create(c, { name: 'Outbound test' }),
    );
    const company = await tenancy.runWorkspace({ workspaceId: id }, (c) =>
      new CompanyRepository(db.db).create(c, {
        legalName: 'Out Ltd',
        tradingName: 'Out',
        registeredAddress: address,
      }),
    );
    const account = await tenancy.runWorkspace({ workspaceId: id }, (c) =>
      new ChannelAccountRepository(db.db).create(c, {
        companyId: company,
        provider: 'ebay',
        displayName: 'eBay',
      }),
    );
    const credentials = new AccountCredentials(
      db.db,
      new CredentialRepository({ keyring, logger }),
    );
    const key = `TOKENMARK-${randomUUID()}`;
    await tenancy.runWorkspace({ workspaceId: id }, (c) =>
      credentials.replace(c, account, 'ebay', new Secret(key)),
    );
    return { id, account, key };
  }

  const inWs = <T>(id: string, fn: (ctx: TenantContext) => Promise<T>) =>
    tenancy.runWorkspace({ workspaceId: id }, fn);
  const enqueue = (ws: { id: string; account: string }, sku = 'MOCK-SKU-1') =>
    inWs(ws.id, (ctx) =>
      outbound.enqueue(ctx, {
        channelAccountId: ws.account,
        provider: 'ebay',
        operation: 'ebay.stock_push',
        urgent: false,
        idempotencyKey: `stock:${sku}:${randomUUID()}`,
        payload: { levels: [{ sku, quantity: 4 }] },
      }),
    );
  const send = (ws: { id: string; account: string }, writeId: string, at?: Date) =>
    outboundSendHandler({
      ports: at === undefined ? ports : { ...ports, now: () => at },
      operations: outboundOperations({
        ebay,
        website: () =>
          Promise.resolve(createWebsiteAdapter({ http, toChannelOrder: websiteChannelOrder })),
      }),
      logger,
    }).prepare({
      jobId: randomUUID(),
      envelope: {
        workspace_id: ws.id,
        channel_account_id: ws.account,
        idempotency_key: randomUUID(),
        attempt: 1,
        type: 'outbound.send',
        payload: { write_id: writeId },
      },
      payload: { write_id: writeId },
      attempt: 1,
      progress: () => Promise.resolve(),
    } satisfies PreparingJob<{ write_id: string }>);
  const setMaintenance = async (on: boolean) => {
    if (on) {
      await root.query(
        `INSERT INTO app.platform_settings (key, value, updated_at, updated_by)
         VALUES ('maintenance', 'true', now(), (SELECT id FROM app.users LIMIT 1))
         ON CONFLICT (key) DO UPDATE SET value = 'true'`,
      );
    } else {
      await root.query(`DELETE FROM app.platform_settings WHERE key = 'maintenance'`);
    }
  };

  beforeAll(async () => {
    cluster = await startRoleCluster('db-main', 'omnibridge', ['ob_owner', 'ob_worker']);
    await migrateMain(cluster.connection('ob_owner'));
    root = new pg.Pool({ connectionString: cluster.container.getConnectionUri(), max: 2 });
    await root.query(
      `INSERT INTO app.users (id, email, name) VALUES ($1, 'op@example.test', 'Operator')`,
      [randomUUID()],
    );
    db = createMainDb({ ...cluster.connection('ob_worker'), max: 6 });
    tenancy = new Tenancy(db.db);
    mock.addHook('onRequest', (request, _reply, done) => {
      if (request.url.includes('bulk_update_price_quantity')) pushes.push(request.url);
      if (request.url.includes('/developer/analytics/')) limitReads.push(request.url);
      if (request.url.includes('/ws/api.dll')) {
        tradingCalls.push(String(request.headers['x-ebay-api-call-name']));
      }
      if (request.url.includes('/shipping_fulfillment')) {
        fulfilments.push(`${request.method} ${request.url}`);
      } else if (request.url.includes('/sell/fulfillment/')) reads.push(request.url);
      done();
    });
    mockUrl = await mock.listen({ host: '127.0.0.1', port: 0 });
    http = new ProviderHttp({ mode: 'mock', mocksUrl: mockUrl });
    outbound = new OutboundQueue({
      queue: {
        send: (_def, input) => {
          sent.push({
            writeId: (input.payload as { write_id: string }).write_id,
            startAfter: input.startAfter,
          });
          return Promise.resolve({ id: randomUUID(), created: true });
        },
      },
      writes: writes(),
    });
    const notifier = new Notifier({ store: new NotificationRepository(db.db) });
    ports = {
      tenancy,
      writes: writes(),
      dispatch: (ctx, w, seq, startAfter) => outbound.dispatch(ctx, w, seq, startAfter),
      accounts: connections(),
      credentials: new AccountCredentials(db.db, new CredentialRepository({ keyring, logger })),
      health: connections(),
      notifier,
      tokens: new AccessTokenCache(),
      governor: createProviderGovernor({
        amazon: new AmazonGovernor(new AmazonBucketRepository(db.db)),
        ebay: new EbayGovernor(
          new EbayBudgetRepository(db.db),
          // The test's caps, else the governor's own (the APIs a test does not squeeze).
          new Proxy({}, { get: (_t, api: string) => caps[api] ?? EBAY_DAILY_CAPS[api] }),
        ),
        limiter: new JobLeaseRepository(db.db),
        notifier,
      }),
      revisions: new EbayRevisionGuard(db.db, { notifier }),
    };
  });

  afterAll(async () => {
    await mock.close();
    await db.destroy();
    await root.end();
    await cluster.container.stop();
  });

  it('[SAFE-2] a write for a paused account is not sent and spends no attempt; resuming sends it once', async () => {
    const ws = await workspace();
    await inWs(ws.id, (ctx) => connections().setPaused(ctx, ws.account, true, new Date()));
    const { id } = await enqueue(ws);
    expect(await send(ws, id)).toEqual({ paused: 'kill_switch' });
    expect(pushes).toHaveLength(0);
    expect(await inWs(ws.id, (ctx) => writes().get(ctx, id))).toMatchObject({
      state: 'pending',
      pausedReason: 'kill_switch',
      attempts: 0,
    });

    // Unpause: the waiting write is dispatched again at once (SAFE-2).
    sent.length = 0;
    await inWs(ws.id, async (ctx) => {
      await connections().setPaused(ctx, ws.account, false, new Date());
      expect(await outbound.resumeAccount(ctx, ws.account)).toBe(1);
    });
    expect(sent.map((s) => s.writeId)).toEqual([id]);
    expect(await send(ws, id)).toEqual({ sent: true });
    expect(pushes).toHaveLength(1);
    expect(await inWs(ws.id, (ctx) => writes().get(ctx, id))).toMatchObject({
      state: 'sent',
      attempts: 1,
    });
  });

  it('[SAFE-2] the switch is read at send time: paused after the write was queued, it is still held', async () => {
    const ws = await workspace();
    const { id } = await enqueue(ws);
    await inWs(ws.id, (ctx) => connections().setPaused(ctx, ws.account, true, new Date()));
    const before = pushes.length;
    expect(await send(ws, id)).toEqual({ paused: 'kill_switch' });
    expect(pushes).toHaveLength(before);
  });

  it('[EBAY-1][EBAY-4] a write for an account whose shop is not proven yet waits with no attempt spent; proven, it goes; refused, it fails', async () => {
    const shops = new EbayShopRepository(db.db, { environment: 'mock' });
    const gated: OutboundPorts = {
      ...ports,
      accounts: gateEbayAccounts(connections()),
      credentials: provenEbayCredentials(ports.credentials, shops),
    };
    const through = (ws: { id: string }, writeId: string) =>
      runOutboundSend(
        gated,
        outboundOperations({
          ebay,
          website: () => Promise.reject(new Error('no website here')),
        }),
        { workspaceId: ws.id, writeId },
      );
    const ws = await workspace();
    const { id } = await enqueue(ws);
    const before = pushes.length;
    sent.length = 0;
    const at = Date.now();
    expect(await through(ws, id)).toEqual({ deferred: 'sign_in' });
    expect(pushes).toHaveLength(before);
    expect(await inWs(ws.id, (ctx) => writes().get(ctx, id))).toMatchObject({
      state: 'pending',
      attempts: 0,
    });
    expect(sent.map((s) => s.writeId)).toEqual([id]);
    const wait = (sent[0]?.startAfter?.getTime() ?? 0) - at;
    expect(wait).toBeGreaterThanOrEqual(60_000);
    expect(wait).toBeLessThanOrEqual(5 * 60_000);

    // The first call proves the shop: the same write goes, once.
    await inWs(ws.id, async (ctx) => {
      const held = await new AccountCredentials(
        db.db,
        new CredentialRepository({ keyring, logger }),
      ).readCurrent(ctx, ws.account, 'ebay');
      expect(
        await shops.confirm(ctx, {
          channelAccountId: ws.account,
          shopId: `shop-${ws.account}`,
          credentialId: held?.id ?? '',
        }),
      ).toEqual({ outcome: 'confirmed' });
    });
    expect(await through(ws, id)).toEqual({ sent: true });
    expect(pushes).toHaveLength(before + 1);

    // Refused: its sign-in is deleted, so a write has nowhere to go, as after Disconnect.
    const second = await enqueue(ws, 'MOCK-SKU-2');
    await inWs(ws.id, (ctx) =>
      new AccountCredentials(db.db, new CredentialRepository({ keyring, logger })).removeAll(
        ctx,
        ws.account,
      ),
    );
    expect(await through(ws, second.id)).toEqual({ failed: 'provider.disconnected' });
    expect(pushes).toHaveLength(before + 1);
  });

  it('[SAFE-3] maintenance stops writes in every workspace while reads go on', async () => {
    const one = await workspace();
    const two = await workspace();
    const w1 = await enqueue(one);
    const w2 = await enqueue(two);
    const before = pushes.length;
    await setMaintenance(true);
    try {
      expect(await send(one, w1.id)).toEqual({ paused: 'maintenance' });
      expect(await send(two, w2.id)).toEqual({ paused: 'maintenance' });
      expect(pushes).toHaveLength(before);
      // A read is not a write: polling goes on.
      const readsBefore = reads.length;
      await runIncrementalSync(
        { ...ports, cursors: new SyncCursorRepository(db.db) },
        ebayOrderStream(await ebay(), { sink: () => Promise.resolve() }),
        { workspaceId: one.id, channelAccountId: one.account },
      );
      expect(reads.length).toBeGreaterThan(readsBefore);
    } finally {
      await setMaintenance(false);
    }
    // Maintenance off: each workspace's held writes go again.
    expect(await writes().maintenanceWorkspaces()).toEqual(
      expect.arrayContaining([one.id, two.id]),
    );
    await inWs(one.id, (ctx) => outbound.resumeMaintenance(ctx));
    await inWs(two.id, (ctx) => outbound.resumeMaintenance(ctx));
    expect(await send(one, w1.id)).toEqual({ sent: true });
    expect(await send(two, w2.id)).toEqual({ sent: true });
    expect(pushes).toHaveLength(before + 2);
  });

  it('[RL-2][RL-5] the eBay budget is reserved before the send; past the limit nothing is sent and the write waits', async () => {
    const ws = await workspace();
    // Room for exactly one more non-urgent write today (80% of 10 = 8 calls; 2 per write).
    caps = { 'identity.user_token': 10, 'sell.inventory': 10, 'sell.fulfillment': 1000 };
    await root.query(`DELETE FROM app.ebay_budget_daily`);
    const first = await enqueue(ws);
    expect(await send(ws, first.id)).toEqual({ sent: true });
    // Usage is visible at once, written by the reservation (RL-5).
    const { rows } = await root.query<{ api: string; calls: string }>(
      `SELECT api, calls FROM app.api_usage_daily WHERE channel_account_id = $1 ORDER BY api`,
      [ws.account],
    );
    expect(rows).toEqual([
      { api: 'identity.user_token', calls: '1' },
      { api: 'sell.inventory', calls: '1' },
    ]);
    await root.query(`UPDATE app.ebay_budget_daily SET calls = 8 WHERE api = 'sell.inventory'`);
    const before = pushes.length;
    const second = await enqueue(ws);
    sent.length = 0;
    expect(await send(ws, second.id)).toEqual({ deferred: 'rate_limit' });
    expect(pushes).toHaveLength(before);
    expect(await inWs(ws.id, (ctx) => writes().get(ctx, second.id))).toMatchObject({
      state: 'pending',
      attempts: 0,
    });
    expect(sent).toHaveLength(1);
    expect(sent[0]?.startAfter?.getTime()).toBeGreaterThan(Date.now());
    caps = { 'identity.user_token': 1000, 'sell.inventory': 1000, 'sell.fulfillment': 1000 };
  });

  it('[RL-2][TRK-1] an eBay tracking push reserves the eBay budget before it is sent; past the limit nothing reaches eBay and it waits', async () => {
    const ws = await workspace();
    await root.query(`DELETE FROM app.ebay_budget_daily`);
    const push = () =>
      inWs(ws.id, (ctx) =>
        outbound.enqueue(ctx, {
          channelAccountId: ws.account,
          provider: 'ebay',
          operation: 'ebay.shipping_fulfilment',
          urgent: false,
          idempotencyKey: `tracking:${randomUUID()}`,
          payload: {
            orderId: '12-34567-89012',
            lineItems: [{ lineItemId: '10000000001', quantity: 2 }],
            trackingNumber: 'H00MOCK000000123',
            carrier: 'evri',
            shippedAt: '2026-11-28T10:00:00.000Z',
          },
        }),
      );
    const first = await push();
    expect(await send(ws, first.id)).toEqual({ sent: true });
    expect(fulfilments).toEqual([
      'POST /ebay/sell/fulfillment/v1/order/12-34567-89012/shipping_fulfillment',
    ]);
    const { rows } = await root.query<{ api: string; calls: string }>(
      `SELECT api, calls FROM app.ebay_budget_daily ORDER BY api`,
    );
    expect(rows.find((r) => r.api === 'sell.fulfillment')?.calls).toBe('1');
    // The day's fulfilment budget is spent: the push waits, unsent, with no attempt used.
    caps = { 'identity.user_token': 1000, 'sell.inventory': 1000, 'sell.fulfillment': 10 };
    await root.query(`UPDATE app.ebay_budget_daily SET calls = 8 WHERE api = 'sell.fulfillment'`);
    const second = await push();
    expect(await send(ws, second.id)).toEqual({ deferred: 'rate_limit' });
    expect(fulfilments).toHaveLength(1);
    expect(await inWs(ws.id, (ctx) => writes().get(ctx, second.id))).toMatchObject({
      state: 'pending',
      attempts: 0,
    });
    caps = { 'identity.user_token': 1000, 'sell.inventory': 1000, 'sell.fulfillment': 1000 };
  });

  /** An eBay listing with its stock write queued, as the stock engine queues one (INV-4). */
  const listingWrite = async (
    ws: { id: string; account: string },
    listing: string,
    sku: string,
  ) => {
    const w = await enqueue(ws, sku);
    await root.query(
      `INSERT INTO app.listing_writes (workspace_id, outbound_write_id, listing_id, quantity, created_at)
       VALUES ($1, $2, $3, 4, now())`,
      [ws.id, w.id, listing],
    );
    return w;
  };
  const ebayListing = async (ws: { id: string; account: string }, sku: string) => {
    const id = randomUUID();
    await root.query(
      `INSERT INTO app.listings (workspace_id, id, channel_account_id, provider, origin,
                                 external_sku, external_id, inventory_api, discovered_at,
                                 last_seen_at, updated_at)
       VALUES ($1, $2, $3, 'ebay', 'ebay', $4, $4, true, now(), now(), now())`,
      [ws.id, id, ws.account, sku],
    );
    return id;
  };
  const revisions = async (listing: string) =>
    (
      await root.query<{ day: string | null; n: number; until: Date | null }>(
        `SELECT revision_day::text AS day, revisions_today::int AS n, revision_hold_until AS until
           FROM app.listings WHERE id = $1`,
        [listing],
      )
    ).rows[0];
  const notices = async (ws: string, type: string) =>
    (
      await root.query<{ state: string }>(
        `SELECT CASE WHEN resolved_at IS NULL THEN 'open' ELSE 'resolved' END AS state
           FROM app.notifications WHERE workspace_id = $1 AND type = $2`,
        [ws, type],
      )
    ).rows.map((r) => r.state);

  it('[AT-7][EBAY-9][RL-2] the 241st revision of one eBay listing in a day is held, nothing is sent, and it goes after eBay’s reset', async () => {
    const ws = await workspace();
    const sku = `REV-${randomUUID().slice(0, 8)}`;
    const listing = await ebayListing(ws, sku);
    // Noon in London, 4am in California: eBay's day is the Pacific one.
    const at = new Date('2026-12-03T12:00:00Z');
    const today = providerDay('ebay', at);
    await root.query(
      `UPDATE app.listings SET revision_day = $2::date, revisions_today = 239 WHERE id = $1`,
      [listing, today],
    );
    // The 240th goes.
    const ok = await listingWrite(ws, listing, sku);
    expect(await send(ws, ok.id, at)).toEqual({ sent: true });
    expect(await revisions(listing)).toMatchObject({ day: today, n: 240, until: null });
    // The 241st is held: counted before the send, so eBay never sees it.
    const before = pushes.length;
    const held = await listingWrite(ws, listing, sku);
    sent.length = 0;
    expect(await send(ws, held.id, at)).toEqual({ deferred: 'revision_hold' });
    expect(pushes).toHaveLength(before);
    // Midnight US Pacific on 3 Dec is 08:00 UTC on 4 Dec.
    const reset = new Date('2026-12-04T08:00:00Z');
    expect(await revisions(listing)).toMatchObject({ n: 240, until: reset });
    expect(await inWs(ws.id, (ctx) => writes().get(ctx, held.id))).toMatchObject({
      state: 'pending',
      attempts: 0,
    });
    expect(sent.map((x) => x.startAfter)).toEqual([reset]);
    expect(await notices(ws.id, 'ebay.revision_hold')).toEqual(['open']);
    // Sent again before the reset, it is still held, and raises nothing more.
    expect(await send(ws, held.id, new Date('2026-12-04T07:59:00Z'))).toEqual({
      deferred: 'revision_hold',
    });
    // After the reset it goes, as the new day's first revision, and the notice resolves.
    expect(await send(ws, held.id, new Date('2026-12-04T08:00:30Z'))).toEqual({ sent: true });
    expect(pushes).toHaveLength(before + 1);
    expect(await revisions(listing)).toMatchObject({ day: '2026-12-04', n: 1, until: null });
    expect(await notices(ws.id, 'ebay.revision_hold')).toEqual(['resolved']);
  });

  it('[EBAY-9] the 200th revision of a listing in a day raises one warning; the writes go on', async () => {
    const ws = await workspace();
    const sku = `REV-${randomUUID().slice(0, 8)}`;
    const listing = await ebayListing(ws, sku);
    const at = new Date('2026-12-03T12:00:00Z');
    await root.query(
      `UPDATE app.listings SET revision_day = $2::date, revisions_today = 198 WHERE id = $1`,
      [listing, providerDay('ebay', at)],
    );
    for (let i = 0; i < 3; i += 1) {
      const w = await listingWrite(ws, listing, sku);
      expect(await send(ws, w.id, at)).toEqual({ sent: true });
    }
    expect((await revisions(listing))?.n).toBe(201);
    expect(await notices(ws.id, 'ebay.revisions_high')).toEqual(['open']);
  });

  it('[AT-7][EBAY-9] F-M15-end-01: two variations of one eBay listing share its 240 revisions; the next write to either is held until the reset, with one notice', async () => {
    const ws = await workspace();
    const itemId = `1100${randomUUID().replace(/\D/g, '').slice(0, 8)}`;
    const red = await ebayListing(ws, `VAR-${randomUUID().slice(0, 8)}-RED`);
    const blue = await ebayListing(ws, `VAR-${randomUUID().slice(0, 8)}-BLUE`);
    await root.query(
      `UPDATE app.listings SET inventory_api = false, external_id = $2 WHERE id = ANY($1::uuid[])`,
      [[red, blue], itemId],
    );
    const at = new Date('2026-12-03T12:00:00Z');
    const today = providerDay('ebay', at);
    // The listing took 239 revisions today, all through its red variation.
    await root.query(
      `UPDATE app.listings SET revision_day = $2::date, revisions_today = 239 WHERE id = $1`,
      [red, today],
    );
    // The 240th, to blue, goes: one revision of the listing, shown on both variations.
    const ok = await listingWrite(ws, blue, 'blue');
    expect(await send(ws, ok.id, at)).toEqual({ sent: true });
    expect(await revisions(red)).toMatchObject({ day: today, n: 240, until: null });
    expect(await revisions(blue)).toMatchObject({ day: today, n: 240, until: null });
    // The next write to either variation is held until midnight US Pacific.
    const reset = new Date('2026-12-04T08:00:00Z');
    for (const [listing, sku] of [
      [blue, 'blue'],
      [red, 'red'],
    ] as const) {
      const held = await listingWrite(ws, listing, sku);
      expect(await send(ws, held.id, at)).toEqual({ deferred: 'revision_hold' });
    }
    expect(await revisions(red)).toMatchObject({ n: 240, until: reset });
    expect(await revisions(blue)).toMatchObject({ n: 240, until: reset });
    expect(await notices(ws.id, 'ebay.revision_hold')).toEqual(['open']);
  });

  it('[RL-2][EBAY-8][EBAY-9] F-M15-end-02: a held listing’s write that comes round three times before the reset reserves nothing from the eBay budget', async () => {
    const ws = await workspace();
    const sku = `REV-${randomUUID().slice(0, 8)}`;
    const listing = await ebayListing(ws, sku);
    const at = new Date('2026-12-03T12:00:00Z');
    await root.query(
      `UPDATE app.listings SET revision_day = $2::date, revisions_today = 240 WHERE id = $1`,
      [listing, providerDay('ebay', at)],
    );
    const held = await listingWrite(ws, listing, sku);
    expect(await send(ws, held.id, at)).toEqual({ deferred: 'revision_hold' });
    const reserved = async () =>
      (
        await root.query<{ calls: string }>(
          `SELECT coalesce(sum(calls), 0)::text AS calls FROM app.ebay_budget_daily`,
        )
      ).rows[0]?.calls;
    const before = await reserved();
    for (const minutes of [1, 2, 3]) {
      const w = await listingWrite(ws, listing, sku);
      expect(await send(ws, w.id, new Date(at.getTime() + minutes * 60_000))).toEqual({
        deferred: 'revision_hold',
      });
    }
    expect(await reserved()).toBe(before);
  });

  it('[TRK-1][RL-2][EBAY-8] a fulfilment retried after a lost answer reads the order’s fulfilments first and never uploads the tracking twice (ADR-090 2)', async () => {
    const ws = await workspace();
    // A cap an earlier test lowered stays lowered for the day (F-M07-T0702-02): start afresh.
    await root.query(`DELETE FROM app.ebay_budget_daily`);
    const orderId = `12-${randomUUID().slice(0, 5)}-00001`;
    const w = await inWs(ws.id, (ctx) =>
      outbound.enqueue(ctx, {
        channelAccountId: ws.account,
        provider: 'ebay',
        operation: 'ebay.shipping_fulfilment',
        urgent: false,
        idempotencyKey: `tracking:${randomUUID()}`,
        payload: {
          orderId,
          lineItems: [{ lineItemId: '10000000002', quantity: 1 }],
          trackingNumber: 'H00MOCK000000777',
          carrier: 'evri',
          shippedAt: '2026-11-28T10:00:00.000Z',
        },
      }),
    );
    const posted = () =>
      fulfilments.filter((u) => u.startsWith(`POST /ebay/sell/fulfillment/v1/order/${orderId}/`));
    // eBay stores the fulfilment, but the answer is lost: the write waits for a retry.
    await fetch(`${mockUrl}/_mock/scenarios`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ provider: 'ebay', scenario: 'lost_answer', count: 1 }),
    });
    expect(await send(ws, w.id)).toEqual({ deferred: 'retry' });
    expect(posted()).toHaveLength(1);
    const before = await root.query<{ calls: string }>(
      `SELECT calls FROM app.ebay_budget_daily WHERE api = 'sell.fulfillment'`,
    );
    // The retry reads the fulfilments (counted first), finds the tracking number and stops.
    expect(await send(ws, w.id)).toEqual({ sent: true });
    expect(posted()).toHaveLength(1);
    expect(fulfilments).toContain(
      `GET /ebay/sell/fulfillment/v1/order/${orderId}/shipping_fulfillment`,
    );
    const after = await root.query<{ calls: string }>(
      `SELECT calls FROM app.ebay_budget_daily WHERE api = 'sell.fulfillment'`,
    );
    expect(Number(after.rows[0]?.calls) - Number(before.rows[0]?.calls)).toBe(1);
    expect(await inWs(ws.id, (ctx) => writes().get(ctx, w.id))).toMatchObject({ state: 'sent' });
  });

  it('[EBAY-8][EBAY-5][RL-2] the hourly read stores eBay’s limits, sets the day’s caps from them, reads the app’s once an hour, and marks a revoked account', async () => {
    const at = new Date();
    const run = (ws: { id: string; account: string }) =>
      ebayHourlyHandler({
        ports,
        connections: connections(),
        limits: new EbayRateLimitRepository(db.db),
        adapter: ebay,
        logger,
      }).prepare({
        jobId: randomUUID(),
        envelope: {
          workspace_id: ws.id,
          idempotency_key: randomUUID(),
          attempt: 1,
          type: 'ebay.hourly',
          payload: {},
        },
        payload: {},
        attempt: 1,
        progress: () => Promise.resolve(),
      } satisfies PreparingJob<Record<string, never>>);
    await root.query(`DELETE FROM app.ebay_rate_limit_reads`);
    await root.query(`DELETE FROM app.ebay_budget_daily`);
    const a = await workspace();
    limitReads.length = 0;
    expect(await run(a)).toEqual({ accounts: 1, read: 1, app: true, shipDates: 0 });
    // The account's own limits, under its workspace, and the app's.
    const stored = await root.query<{ scope_key: string; resource: string; limit: string }>(
      `SELECT scope_key, resource, "limit" FROM app.ebay_rate_limits ORDER BY scope_key, resource`,
    );
    expect(stored.rows.filter((r) => r.scope_key === a.account)).toEqual([
      { scope_key: a.account, resource: 'ReviseInventoryStatus', limit: '5000' },
    ]);
    expect(stored.rows.filter((r) => r.scope_key === 'app').map((r) => r.resource)).toEqual(
      expect.arrayContaining(['sell.inventory', 'sell.fulfillment', 'ReviseInventoryStatus']),
    );
    // F-M07-T0702-02: today's caps are eBay's (the smallest daily limit per API), and a worker
    // passing a higher one cannot raise them.
    const caps = async () =>
      Object.fromEntries(
        (
          await root.query<{ api: string; cap: string }>(
            `SELECT api, cap FROM app.ebay_budget_daily WHERE day = $1::date`,
            [providerDay('ebay', at)],
          )
        ).rows.map((r) => [r.api, Number(r.cap)]),
      );
    // The same resource reported twice (two API versions) is one row, at the smaller limit.
    expect(
      stored.rows.filter((r) => r.scope_key === 'app' && r.resource === 'sell.inventory'),
    ).toEqual([{ scope_key: 'app', resource: 'sell.inventory', limit: '1500000' }]);
    expect(await caps()).toMatchObject({
      'sell.inventory': 1_500_000,
      'sell.fulfillment': 80_000,
      trading: 5_000,
    });
    await new EbayGovernor(new EbayBudgetRepository(db.db), {
      'sell.fulfillment': 100_000,
    }).reserve(
      { workspaceId: a.id, companyIds: [] },
      { channelAccountId: a.account, api: 'sell.fulfillment', urgent: true },
    );
    expect((await caps())['sell.fulfillment']).toBe(80_000);
    // Another workspace inside the hour reads its own limits only.
    const b = await workspace();
    limitReads.length = 0;
    expect(await run(b)).toEqual({ accounts: 1, read: 1, app: false, shipDates: 0 });
    expect(
      limitReads.filter((u) => u.includes('/rate_limit/') && !u.includes('/user_rate_limit/')),
    ).toEqual([]);
    // EBAY-5: the seller revoked access: the hourly read marks the account at once.
    await fetch(`${mockUrl}/_mock/scenarios`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ provider: 'ebay', scenario: 'revoked' }),
    });
    const c = await workspace();
    try {
      expect(await run(c)).toEqual({ accounts: 1, read: 0, app: false, shipDates: 0 });
    } finally {
      await fetch(`${mockUrl}/_mock/scenarios`, { method: 'DELETE' });
    }
    const status = await inWs(
      c.id,
      async (ctx) => (await connections().get(ctx, c.account, new Date()))?.status,
    );
    expect(status).toBe('needs_reauth');
  });

  it('[EBAY-7][EBAY-9][RL-2] a legacy listing’s stock write goes through Trading: counted as Trading and as a revision before it is sent', async () => {
    const ws = await workspace();
    const listing = await ebayListing(ws, 'MOCK-LEGACY-1');
    await root.query(
      `UPDATE app.listings SET inventory_api = false, external_id = '110000000201' WHERE id = $1`,
      [listing],
    );
    const w = await inWs(ws.id, (ctx) =>
      outbound.enqueue(ctx, {
        channelAccountId: ws.account,
        provider: 'ebay',
        operation: 'ebay.trading_stock_push',
        urgent: false,
        idempotencyKey: `stock:${listing}:1`,
        payload: {
          levels: [{ sku: 'MOCK-LEGACY-1', itemId: '110000000201', quantity: 2, variation: false }],
        },
      }),
    );
    await root.query(
      `INSERT INTO app.listing_writes (workspace_id, outbound_write_id, listing_id, quantity, created_at)
       VALUES ($1, $2, $3, 2, now())`,
      [ws.id, w.id, listing],
    );
    expect(await send(ws, w.id)).toEqual({ sent: true });
    expect(tradingCalls).toContain('ReviseInventoryStatus');
    expect((await revisions(listing))?.n).toBe(1);
    const usage = await root.query<{ api: string }>(
      `SELECT api FROM app.api_usage_daily WHERE channel_account_id = $1 ORDER BY api`,
      [ws.account],
    );
    expect(usage.rows.map((r) => r.api)).toContain('trading');
    const stored = await root.query<{ state: string; result: unknown }>(
      `SELECT state, result FROM app.outbound_writes WHERE id = $1`,
      [w.id],
    );
    expect(stored.rows).toEqual([
      { state: 'sent', result: { accepted: ['MOCK-LEGACY-1'], refused: [] } },
    ]);
  });

  it('[DEL-1][EBAY-6] S5 needs-validation 2: the hourly job reads eBay’s real ship date for an order stored with a stand-in', async () => {
    const ws = await workspace();
    const orderId = `12-${randomUUID().slice(0, 5)}-00002`;
    const adapter = await ebay();
    const token = await adapter.authenticate(new Secret(ws.key));
    await adapter.createShippingFulfilment(token, {
      orderId,
      lineItems: [{ lineItemId: '10000000003', quantity: 1 }],
      trackingNumber: 'H00MOCK000000888',
      carrier: 'evri',
      shippedAt: '2026-11-27T15:30:00.000Z',
    });
    const applied: { orderId: string; at: string }[] = [];
    const result = await ebayHourlyHandler({
      ports,
      connections: connections(),
      limits: new EbayRateLimitRepository(db.db),
      orders: {
        estimatedDispatches: () =>
          Promise.resolve([{ orderId: 'order-1', externalOrderId: orderId }]),
        realDispatch: (_ctx, id, at) => {
          applied.push({ orderId: id, at: at.toISOString() });
          return Promise.resolve(true);
        },
      },
      adapter: ebay,
      logger,
    }).prepare({
      jobId: randomUUID(),
      envelope: {
        workspace_id: ws.id,
        idempotency_key: randomUUID(),
        attempt: 1,
        type: 'ebay.hourly',
        payload: {},
      },
      payload: {},
      attempt: 1,
      progress: () => Promise.resolve(),
    } satisfies PreparingJob<Record<string, never>>);
    expect(result).toMatchObject({ read: 1, shipDates: 1 });
    expect(applied).toEqual([{ orderId: 'order-1', at: '2026-11-27T15:30:00.000Z' }]);
  });

  it('[EBAY-9][RL-2] review: a write the eBay budget defers spends no revision of its listing', async () => {
    const ws = await workspace();
    const sku = `REV-${randomUUID().slice(0, 8)}`;
    const listing = await ebayListing(ws, sku);
    await root.query(`DELETE FROM app.ebay_budget_daily`);
    caps = { 'identity.user_token': 1000, 'sell.inventory': 10, 'sell.fulfillment': 1000 };
    try {
      await root.query(
        `INSERT INTO app.ebay_budget_daily (api, day, calls, cap, updated_at)
         VALUES ('sell.inventory', $1::date, 8, 10, now())`,
        [providerDay('ebay', new Date())],
      );
      const w = await listingWrite(ws, listing, sku);
      expect(await send(ws, w.id)).toEqual({ deferred: 'rate_limit' });
      expect(await send(ws, w.id)).toEqual({ deferred: 'rate_limit' });
      // Nothing reached eBay: the listing has spent no revision today.
      expect((await revisions(listing))?.n).toBe(0);
    } finally {
      caps = { 'identity.user_token': 1000, 'sell.inventory': 1000, 'sell.fulfillment': 1000 };
      await root.query(`DELETE FROM app.ebay_budget_daily`);
    }
  });

  it('[EBAY-8][INT-4] review: the app’s own limits failing never counts against a seller’s account', async () => {
    await root.query(`DELETE FROM app.ebay_rate_limit_reads`);
    const ws = await workspace();
    const result = await ebayHourlyHandler({
      ports,
      connections: connections(),
      limits: new EbayRateLimitRepository(db.db),
      // The keyset is refused at eBay: the client-credentials call answers 401.
      adapter: async () => ({
        ...(await ebay()),
        appToken: () => Promise.reject(new AuthFailed('ebay', false)),
      }),
      logger,
    }).prepare({
      jobId: randomUUID(),
      envelope: {
        workspace_id: ws.id,
        idempotency_key: randomUUID(),
        attempt: 1,
        type: 'ebay.hourly',
        payload: {},
      },
      payload: {},
      attempt: 1,
      progress: () => Promise.resolve(),
    } satisfies PreparingJob<Record<string, never>>);
    expect(result).toMatchObject({ read: 1, app: false });
    const account = await inWs(ws.id, (ctx) => connections().get(ctx, ws.account, new Date()));
    expect({ status: account?.status, failures: account?.authFailures }).toEqual({
      status: 'active',
      failures: 0,
    });
  });
});
