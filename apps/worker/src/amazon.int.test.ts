import { randomUUID } from 'node:crypto';
import { Notifier, type TenantContext } from '@omnibridge/core';
import { generateKekLine, parseKeyring, Secret } from '@omnibridge/crypto';
import {
  AccountCredentials,
  AmazonAccountRepository,
  AmazonBucketRepository,
  CatalogueRepository,
  ChannelAccountRepository,
  CompanyRepository,
  ConnectionRepository,
  createMainDb,
  CredentialRepository,
  EbayBudgetRepository,
  migrateMain,
  NotificationRepository,
  OutboundWriteRepository,
  SellerAlreadyConnected,
  SyncCursorRepository,
  Tenancy,
  withTenantTransaction,
  WorkspaceRepository,
  type MainDbHandle,
} from '@omnibridge/db';
import { AmazonGovernor } from '@omnibridge/governor-amazon';
import { EbayGovernor } from '@omnibridge/governor-ebay';
import { createLogger } from '@omnibridge/logger';
import { amazonOrderStream, createAmazonAdapter } from '@omnibridge/provider-amazon';
import {
  AccessTokenCache,
  ProviderHttp,
  runOutboundSend,
  type ChannelOrder,
  type ProviderGovernor,
  type SyncPorts,
} from '@omnibridge/provider-kit';
import { buildMockServer, ScenarioStore } from '@omnibridge/provider-mocks';
import {
  GovernorWait,
  type JobDefinition,
  type PreparingJob,
  type SendInput,
  type SyncStreamName,
} from '@omnibridge/queue';
import { startRoleCluster, TOKEN_MARKER, type RoleCluster } from '@omnibridge/testkit';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { amazonFirstCallHandler, amazonKeepaliveHandler, gateAmazonAccounts } from './amazon.ts';
import { listingsDiscoverHandler } from './catalogue.ts';
import { createProviderGovernor } from './governor.ts';
import { outboundOperations } from './outbound.ts';
import { syncPollHandler } from './sync.ts';

const logger = createLogger({ service: 'test', version: '0', level: 'silent' });
const address = { line1: '1 Example Street', city: 'Testville', postcode: 'TE1 1ST' };
const NOW = new Date('2026-11-21T03:15:00.000Z');

/**
 * T-1801 in the worker, against the Amazon mock: the first call after connecting (AMZ-6, AMZ-7),
 * nothing read from an account before it passes, the listings report (CAT-5), and the order
 * stream, where an FBA order keeps no buyer (INV-9).
 */
describe('Amazon in the worker (AMZ-6, AMZ-7, CAT-5, INV-9)', () => {
  let cluster: RoleCluster;
  let db: MainDbHandle;
  let tenancy: Tenancy;
  let http: ProviderHttp;
  let ports: Omit<SyncPorts, 'cursors'>;
  let cursors: SyncCursorRepository;
  let connections: ConnectionRepository;
  let credentials: AccountCredentials;
  let amazon: AmazonAccountRepository;
  let catalogue: CatalogueRepository;
  let company = '';
  const scenarios = new ScenarioStore();
  const mock = buildMockServer(
    createLogger({ service: 'mock', version: '0', level: 'silent' }),
    scenarios,
  );
  const A = randomUUID();
  const sent: { type: string; key: string; account?: string; payload: unknown }[] = [];
  const governed: string[] = [];
  /** When set, the governor holds every call until then. */
  let heldUntil: Date | undefined;
  const queue = {
    send: <P>(def: JobDefinition, input: SendInput<P>) => {
      sent.push({
        type: def.type,
        key: input.idempotencyKey,
        ...(input.channelAccountId === undefined ? {} : { account: input.channelAccountId }),
        payload: input.payload,
      });
      return Promise.resolve({ id: randomUUID(), created: true });
    },
  };
  const governor: ProviderGovernor = {
    admit: (input) => {
      if (heldUntil !== undefined) return Promise.resolve({ ok: false, retryAt: heldUntil });
      governed.push(`${input.provider}:${input.api}`);
      return Promise.resolve({ ok: true, usageRecorded: false });
    },
    run: (_input, fn) => fn(),
  };
  const inA = <T>(fn: (ctx: TenantContext) => Promise<T>) =>
    tenancy.runWorkspace({ workspaceId: A }, fn);
  const job = <P>(type: string, account: string, payload: P): PreparingJob<P> => ({
    jobId: randomUUID(),
    envelope: {
      workspace_id: A,
      channel_account_id: account,
      idempotency_key: randomUUID(),
      attempt: 1,
      type,
      payload,
    },
    payload,
    attempt: 1,
    progress: () => Promise.resolve(),
  });
  const adapter = () =>
    createAmazonAdapter({
      http,
      clientId: new Secret('synthetic-client-id'),
      clientSecret: new Secret('synthetic-client-secret'),
      pageSize: 2,
    });
  const firstCall = () =>
    amazonFirstCallHandler({
      ports,
      amazon,
      credentials,
      adapter: () => Promise.resolve(adapter()),
      queue,
      logger,
    });
  /** The ports every Amazon read uses in main.ts: an unchecked account reads as disconnected. */
  const gated = () => ({ ...ports, accounts: gateAmazonAccounts(connections, amazon) });

  /** A connected Amazon account, its token stored and its seller authorised, not yet checked. */
  const connect = async () => {
    const id = await inA((c) =>
      new ChannelAccountRepository(db.db).create(c, {
        companyId: company,
        provider: 'amazon',
        displayName: 'Amazon UK',
      }),
    );
    const refresh = new Secret(`${TOKEN_MARKER}${randomUUID()}`);
    await inA((c) => credentials.replace(c, id, 'amazon', refresh));
    const seller = `A${randomUUID().replaceAll('-', '').slice(0, 13).toUpperCase()}`;
    await inA((c) =>
      amazon.authorise(
        c,
        { channelAccountId: id, companyId: company, sellingPartnerId: seller },
        NOW,
      ),
    );
    return { id, refresh, seller };
  };
  const lastError = async (id: string) =>
    (await inA((c) => connections.get(c, id, NOW)))?.lastError?.code ?? null;

  beforeAll(async () => {
    cluster = await startRoleCluster('db-main', 'omnibridge', ['ob_owner', 'ob_worker']);
    await migrateMain(cluster.connection('ob_owner'));
    db = createMainDb({ ...cluster.connection('ob_worker'), max: 4 });
    tenancy = new Tenancy(db.db);
    catalogue = new CatalogueRepository(db.db);
    cursors = new SyncCursorRepository(db.db);
    amazon = new AmazonAccountRepository(db.db, { environment: 'mock' });
    http = new ProviderHttp({
      mode: 'mock',
      mocksUrl: await mock.listen({ host: '127.0.0.1', port: 0 }),
    });
    const keyring = parseKeyring('secrets', generateKekLine(1));
    connections = new ConnectionRepository(db.db, { environment: 'mock' });
    credentials = new AccountCredentials(
      db.db,
      new CredentialRepository({ keyring, logger, environment: 'mock' }),
    );
    ports = {
      tenancy,
      accounts: connections,
      credentials,
      health: connections,
      notifier: new Notifier({ store: new NotificationRepository(db.db) }),
      tokens: new AccessTokenCache(),
      governor,
      now: () => NOW,
    };
    await tenancy.run({ workspaceId: A, companyIds: [] }, (c) =>
      new WorkspaceRepository(db.db).create(c, { name: 'Amazon worker test' }),
    );
    company = await inA((c) =>
      new CompanyRepository(db.db).create(c, {
        legalName: 'Amz Ltd',
        tradingName: 'Amz',
        registeredAddress: address,
      }),
    );
    await inA((c) =>
      catalogue.createSku(
        c,
        {
          sku: 'MOCK-SKU-1',
          title: 'MOCK-SKU-1',
          shortDescription: 'MOCK-SKU-1',
          weightG: 1,
          vatType: 'standard',
        },
        null,
        NOW,
      ),
    );
  });

  beforeEach(() => {
    sent.length = 0;
    governed.length = 0;
    heldUntil = undefined;
    scenarios.clear();
  });

  afterAll(async () => {
    await mock.close();
    await db.destroy();
    await cluster.container.stop();
  });

  it('[AMZ-6][AMZ-7] the first call confirms the UK marketplace and the seller, then starts the first sync jobs once', async () => {
    const { id } = await connect();
    expect(await firstCall().prepare(job('amazon.first_call', id, {}))).toEqual({
      checked: 'confirmed',
    });
    expect(governed).toEqual([
      'amazon:lwa.token',
      'amazon:sellers.getMarketplaceParticipations',
      'amazon:listings.searchListingsItems',
    ]);
    const row = await inA((c) => amazon.get(c, id, NOW));
    expect(row?.checkedAt).toEqual(NOW);
    expect(row?.ukConfirmedAt).toEqual(NOW);
    expect(sent.map((s) => [s.type, s.account, s.payload])).toEqual([
      ['listings.discover', id, {}],
      ['sync.poll', id, { stream: 'amazon.orders' }],
    ]);
    // A retry (say the queue failed after the confirmation) calls nobody, and sends the same jobs
    // under the same keys, so the queue keeps one of each.
    const first = sent.map((s) => s.key);
    sent.length = 0;
    governed.length = 0;
    expect(await firstCall().prepare(job('amazon.first_call', id, {}))).toEqual({
      skipped: 'checked',
    });
    expect(governed).toEqual([]);
    expect(sent.map((s) => s.key)).toEqual(first);
  });

  /** AMZ-7: the claim is given up: no seller ID, no token, and none of the 25 used (AMZ-2). */
  const expectReleased = async (id: string, usedBefore: number) => {
    const row = await inA((c) => amazon.get(c, id, NOW));
    expect(row?.checkedAt).toBeNull();
    expect(row?.sellingPartnerId).toBeNull();
    expect(await inA((c) => credentials.read(c, id, 'amazon'))).toBeUndefined();
    expect(await inA((c) => amazon.authorisationsUsed(c))).toBe(usedBefore);
  };
  /** The seller connects the same ID in a workspace of their own. */
  const connectsElsewhere = async (seller: string) => {
    const B = randomUUID();
    await tenancy.run({ workspaceId: B, companyIds: [] }, (c) =>
      new WorkspaceRepository(db.db).create(c, { name: 'The real seller' }),
    );
    const companyId = await tenancy.runWorkspace({ workspaceId: B }, (c) =>
      new CompanyRepository(db.db).create(c, {
        legalName: 'Real Ltd',
        tradingName: 'Real',
        registeredAddress: address,
      }),
    );
    // A transaction sees the companies there were when it began.
    return tenancy.runWorkspace({ workspaceId: B }, async (c) => {
      const channelAccountId = await new ChannelAccountRepository(db.db).create(c, {
        companyId,
        provider: 'amazon',
        displayName: 'Amazon UK',
      });
      return amazon.authorise(c, { channelAccountId, companyId, sellingPartnerId: seller }, NOW);
    });
  };

  it('[AMZ-6][AMZ-7][AMZ-2] a seller with no UK marketplace is not confirmed, the account says why, and its seller ID and token are given up', async () => {
    const used = await inA((c) => amazon.authorisationsUsed(c));
    const { id, refresh, seller } = await connect();
    expect(await inA((c) => amazon.authorisationsUsed(c))).toBe(used + 1);
    scenarios.set('amazon', refresh.reveal(), 'no_uk_marketplace');
    expect(await firstCall().prepare(job('amazon.first_call', id, {}))).toEqual({
      checked: 'no_uk_marketplace',
    });
    expect(await lastError(id)).toBe('amazon.no_uk_marketplace');
    expect(sent).toEqual([]);
    await expectReleased(id, used);
    expect(await connectsElsewhere(seller)).toBe('authorised');
  });

  it('[AMZ-7][AMZ-2] a token Amazon refuses at the first call gives the seller ID up, so the seller can connect elsewhere', async () => {
    const used = await inA((c) => amazon.authorisationsUsed(c));
    const { id, refresh, seller } = await connect();
    scenarios.set('amazon', refresh.reveal(), 'invalid_grant');
    await expect(firstCall().prepare(job('amazon.first_call', id, {}))).rejects.toThrow(
      'provider.auth_failed',
    );
    expect((await inA((c) => connections.get(c, id, NOW)))?.needsReauthAt).toEqual(NOW);
    await expectReleased(id, used);
    expect(await connectsElsewhere(seller)).toBe('authorised');
  });

  it.each([
    { scenario: 'no_uk_marketplace', why: 'the UK marketplace is gone' },
    { scenario: 'invalid_grant', why: 'the new token is refused' },
  ] as const)(
    '[AMZ-7][AMZ-8] an account confirmed earlier keeps its seller ID when, authorised again, $why',
    async ({ scenario }) => {
      const { id, refresh, seller } = await connect();
      await firstCall().prepare(job('amazon.first_call', id, {}));
      const again = new Date(NOW.getTime() + 60_000);
      await inA((c) =>
        amazon.authorise(
          c,
          { channelAccountId: id, companyId: company, sellingPartnerId: seller },
          again,
        ),
      );
      ports.tokens.invalidate(id);
      scenarios.set('amazon', refresh.reveal(), scenario);
      await firstCall()
        .prepare(job('amazon.first_call', id, {}))
        .catch(() => undefined);
      const row = await inA((c) => amazon.get(c, id, NOW));
      expect(row?.checkedAt).toBeNull();
      expect(row?.sellingPartnerId).toBe(seller);
      expect(await inA((c) => credentials.read(c, id, 'amazon'))).toBeDefined();
    },
  );

  it('[AMZ-7] a token that is not the claimed seller’s own is removed, and the seller ID is given up', async () => {
    const { id, refresh } = await connect();
    scenarios.set('amazon', refresh.reveal(), 'seller_mismatch');
    expect(await firstCall().prepare(job('amazon.first_call', id, {}))).toEqual({
      checked: 'seller_mismatch',
    });
    const row = await inA((c) => amazon.get(c, id, NOW));
    expect(row?.checkedAt).toBeNull();
    expect(row?.sellingPartnerId).toBeNull();
    expect(await inA((c) => credentials.read(c, id, 'amazon'))).toBeUndefined();
    expect(await lastError(id)).toBe('amazon.seller_mismatch');
    expect(sent).toEqual([]);
  });

  /** The repository calls of the Disconnect route (apps/web/src/website.ts), in its transaction. */
  const disconnect = (id: string) =>
    inA(async (c) => {
      await new ChannelAccountRepository(db.db).archive(c, id);
      await credentials.removeAll(c, id);
      await amazon.startDeletion(c, id, 'disconnected', NOW);
    });

  it('[AMZ-7][AMZ-2][AMZ-13] Disconnect before the first call gives the claimed seller ID up at once, and the seller connects elsewhere', async () => {
    const used = await inA((c) => amazon.authorisationsUsed(c));
    const { id, seller } = await connect();
    await disconnect(id);
    await expectReleased(id, used);
    expect((await inA((c) => amazon.get(c, id, NOW)))?.deletion?.cause).toBe('disconnected');
    // The first call that was still queued calls nobody.
    expect(await firstCall().prepare(job('amazon.first_call', id, {}))).toEqual({
      skipped: 'disconnected',
    });
    expect(governed).toEqual([]);
    expect(await connectsElsewhere(seller)).toBe('authorised');
  });

  it('[AMZ-7][AMZ-13] Disconnect after a confirmed first call keeps the seller ID, so the same seller can come back', async () => {
    const used = await inA((c) => amazon.authorisationsUsed(c));
    const { id, seller } = await connect();
    await firstCall().prepare(job('amazon.first_call', id, {}));
    await disconnect(id);
    const row = await inA((c) => amazon.get(c, id, NOW));
    expect(row?.sellingPartnerId).toBe(seller);
    expect(row?.deletion?.cause).toBe('disconnected');
    expect(await inA((c) => amazon.authorisationsUsed(c))).toBe(used + 1);
    await expect(connectsElsewhere(seller)).rejects.toBeInstanceOf(SellerAlreadyConnected);
    const again = { channelAccountId: id, companyId: company, sellingPartnerId: seller };
    expect(await inA((c) => amazon.authorise(c, again, new Date(NOW.getTime() + 1000)))).toBe(
      'authorised',
    );
    expect((await inA((c) => amazon.get(c, id, NOW)))?.deletion).toBeNull();
  });

  it('[AMZ-7][AMZ-2][AMZ-13] Disconnect while the first call is under way: it confirms nothing, holds no seller ID and starts no sync', async () => {
    const used = await inA((c) => amazon.authorisationsUsed(c));
    const { id, seller } = await connect();
    const real = adapter();
    const call = amazonFirstCallHandler({
      ports,
      amazon,
      credentials,
      adapter: () =>
        Promise.resolve({
          ...real,
          // Amazon has answered both checks; the admin disconnects before the answer is stored.
          isSeller: async (...args: Parameters<typeof real.isSeller>) => {
            const own = await real.isSeller(...args);
            await disconnect(id);
            return own;
          },
        }),
      queue,
      logger,
    });
    expect(await call.prepare(job('amazon.first_call', id, {}))).toEqual({ skipped: 'checked' });
    await expectReleased(id, used);
    expect((await inA((c) => amazon.get(c, id, NOW)))?.ukConfirmedAt).toBeNull();
    expect(sent).toEqual([]);
    expect(await connectsElsewhere(seller)).toBe('authorised');
  });

  it('[AMZ-6][RL-1] a governor hold before the first call waits for the governor; nothing is recorded against the account', async () => {
    const { id } = await connect();
    heldUntil = new Date(NOW.getTime() + 90_000);
    const err = await firstCall()
      .prepare(job('amazon.first_call', id, {}))
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(GovernorWait);
    expect((err as GovernorWait).until).toEqual(heldUntil);
    expect(await lastError(id)).toBeNull();
  });

  it('[AMZ-6] nothing is read from an account the first call has not confirmed', async () => {
    const { id } = await connect();
    const discover = listingsDiscoverHandler({
      ports: gated(),
      adapters: { amazon: () => Promise.resolve(adapter()) },
      catalogue,
      queue,
      logger,
    });
    expect(await discover.prepare(job('listings.discover', id, {}))).toEqual({
      skipped: 'disconnected',
    });
    const poll = syncPollHandler({
      ports: { ...gated(), cursors },
      streams: {
        'amazon.orders': () =>
          Promise.resolve(amazonOrderStream(adapter(), { sink: () => Promise.resolve() })),
      },
      logger,
    });
    const stream: SyncStreamName = 'amazon.orders';
    expect(await poll.prepare(job('sync.poll', id, { stream }))).toEqual({
      skipped: 'disconnected',
    });
    expect(governed).toEqual([]);
  });

  it('[CAT-5][INV-9] discovery asks for the listings report, waits for it through the queue, then stores its rows', async () => {
    const { id } = await connect();
    await firstCall().prepare(job('amazon.first_call', id, {}));
    sent.length = 0;
    governed.length = 0;
    const discover = listingsDiscoverHandler({
      ports: gated(),
      adapters: { amazon: () => Promise.resolve(adapter()) },
      catalogue,
      queue,
      logger,
    });
    const run = () => discover.prepare(job('listings.discover', id, {})).catch((e: unknown) => e);
    // Asked for: Amazon builds it, so the job comes back a minute later, not at once.
    const asked = await run();
    expect(asked).toBeInstanceOf(GovernorWait);
    expect((asked as GovernorWait).until).toEqual(new Date(NOW.getTime() + 60_000));
    // Still being built.
    expect(await run()).toBeInstanceOf(GovernorWait);
    // Ready: the document is read and the scan concludes in the same run.
    expect(await run()).toEqual({ pages: 2, listings: 4, complete: true, concluded: true });
    // The first call's access token is still good: no new one is asked for.
    expect(governed).toEqual([
      'amazon:reports.createReport',
      'amazon:reports.getReport',
      'amazon:reports.getReport',
      'amazon:reports.getReportDocument',
    ]);
    // No job was queued to go on at once while the report was being built.
    expect(sent.filter((s) => s.type === 'listings.discover')).toEqual([]);
    const listed = await inA((c) =>
      catalogue.listListings(c, { channelAccountId: id, offset: 0, limit: 50 }, 100),
    );
    const bySku = new Map(listed.items.map((l) => [l.externalSku, l]));
    expect(bySku.get('MOCK-SKU-1')?.masterSku?.sku).toBe('MOCK-SKU-1');
    expect(bySku.get('MOCK-SKU-1')?.fulfilment).toBe('mfn');
    expect(bySku.get('MOCK-SKU-1-FBA')?.fulfilment).toBe('fba');
    expect(bySku.get('MOCK-UNMATCHED-1')?.masterSku).toBeNull();
  });

  it('[CAT-5] a FATAL report starts the next scan from a new report, never a page it skipped', async () => {
    const { id, refresh } = await connect();
    await firstCall().prepare(job('amazon.first_call', id, {}));
    const discover = listingsDiscoverHandler({
      ports: gated(),
      adapters: { amazon: () => Promise.resolve(adapter()) },
      catalogue,
      queue,
      logger,
    });
    const run = () => discover.prepare(job('listings.discover', id, {})).catch((e: unknown) => e);
    expect(await run()).toBeInstanceOf(GovernorWait);
    scenarios.set('amazon', refresh.reveal(), 'report_fatal');
    expect(await run()).toMatchObject({ name: 'ProviderRejected', code: 'report_failed' });
    scenarios.clear();
    governed.length = 0;
    expect(await run()).toBeInstanceOf(GovernorWait);
    expect(governed).toEqual(['amazon:reports.createReport']);
  });

  it('[INV-9][ORD-4] the order stream reads every page; the FBA order reaches the sink with no buyer', async () => {
    const { id } = await connect();
    await firstCall().prepare(job('amazon.first_call', id, {}));
    governed.length = 0;
    const received: ChannelOrder[] = [];
    const poll = syncPollHandler({
      ports: { ...gated(), cursors },
      streams: {
        'amazon.orders': () =>
          Promise.resolve(
            amazonOrderStream(adapter(), {
              sink: (_ctx, _id, items) => {
                received.push(...items);
                return Promise.resolve();
              },
            }),
          ),
      },
      logger,
    });
    const stream: SyncStreamName = 'amazon.orders';
    expect(await poll.prepare(job('sync.poll', id, { stream }))).toMatchObject({ fetched: 4 });
    expect(governed.filter((g) => g === 'amazon:orders.searchOrders')).toHaveLength(2);
    expect(received.map((o) => [o.externalId, o.fba, o.buyer === null])).toEqual([
      ['MOCK-1001', false, false],
      ['MOCK-1002', false, false],
      ['MOCK-1003', false, false],
      ['MOCK-2001', true, true],
    ]);
  });

  it('[AMZ-9][RL-1] an order poll the governor holds is skipped: the next 2-minute poll reads it, and nothing is an error', async () => {
    const { id } = await connect();
    await firstCall().prepare(job('amazon.first_call', id, {}));
    heldUntil = new Date(NOW.getTime() + 30_000);
    const poll = syncPollHandler({
      ports: { ...gated(), cursors },
      streams: {
        'amazon.orders': () =>
          Promise.resolve(amazonOrderStream(adapter(), { sink: () => Promise.resolve() })),
      },
      logger,
    });
    const stream: SyncStreamName = 'amazon.orders';
    expect(await poll.prepare(job('sync.poll', id, { stream }))).toEqual({ skipped: 'waiting' });
    expect(await lastError(id)).toBeNull();
  });

  /** T-1801 (ADR-104 4): an Amazon stock write through the outbound path, against the mock. */
  const stockWrite = (levels: { sku: string; quantity: number }[]) =>
    amazonWrite('amazon.stock_push', { levels });
  const amazonWrite = async (
    operation: string,
    payload: Record<string, unknown>,
    options: {
      governor?: ProviderGovernor;
      clock?: () => Date;
      adapter?: (real: ReturnType<typeof adapter>) => ReturnType<typeof adapter>;
    } = {},
  ) => {
    const clock = options.clock ?? (() => NOW);
    const { id, seller, refresh } = await connect();
    await firstCall().prepare(job('amazon.first_call', id, {}));
    const writes = new OutboundWriteRepository(db.db);
    const write = await inA((c) =>
      writes.insert(
        c,
        {
          channelAccountId: id,
          provider: 'amazon',
          operation,
          urgent: false,
          idempotencyKey: `${operation}:${randomUUID()}`,
          payload,
        },
        NOW,
      ),
    );
    const dispatched: (Date | undefined)[] = [];
    const sellers: string[] = [];
    const operations = outboundOperations({
      ebay: () => Promise.reject(new Error('not eBay')),
      website: () => Promise.reject(new Error('not the website')),
      amazon: {
        adapter: () => Promise.resolve(options.adapter?.(adapter()) ?? adapter()),
        sellerId: async (workspaceId, accountId) => {
          const row = await tenancy.runWorkspace({ workspaceId }, (c) =>
            amazon.get(c, accountId, NOW),
          );
          sellers.push(row?.sellingPartnerId ?? '');
          return row?.sellingPartnerId ?? undefined;
        },
      },
      now: clock,
    });
    governed.length = 0;
    const send = () =>
      runOutboundSend(
        {
          ...gated(),
          governor: options.governor ?? governor,
          now: clock,
          writes,
          dispatch: (_c, _w, _seq, startAfter) => {
            dispatched.push(startAfter);
            return Promise.resolve();
          },
        },
        operations,
        { workspaceId: A, writeId: write.id },
      );
    const row = () => inA((c) => writes.get(c, write.id));
    const result = async () => {
      const found = await withTenantTransaction(db.db, { workspaceId: A, companyIds: [] }, (trx) =>
        trx
          .selectFrom('app.outbound_writes')
          .select('result')
          .where('workspace_id', '=', A)
          .where('id', '=', write.id)
          .executeTakeFirstOrThrow(),
      );
      return found.result;
    };
    return { send, row, result, dispatched, sellers, seller, refresh };
  };

  it('[INV-8][RL-1] an Amazon stock write of up to 20 levels is one patchListingsItem per SKU, each admitted, with a result per SKU', async () => {
    const w = await stockWrite([
      { sku: 'MOCK-SKU-1', quantity: 3 },
      { sku: 'MOCK-BAD-1', quantity: 2 },
    ]);
    expect(await w.send()).toEqual({ sent: true });
    // The access token from the first call is still good: no token call.
    expect(governed).toEqual([
      'amazon:listings.patchListingsItem',
      'amazon:listings.patchListingsItem',
    ]);
    // The seller the account authorised, read at send time: never one carried in the payload.
    expect(w.sellers).toEqual([w.seller]);
    expect(await w.result()).toEqual({
      accepted: ['MOCK-SKU-1'],
      refused: [{ sku: 'MOCK-BAD-1', code: 'amazon.4000001' }],
    });
  });

  it('[INV-8][RL-1] with the real governor (a burst of 5), a 12-level write patches each SKU exactly once over a few sends, and settles with 12 results', async () => {
    let clock = NOW;
    const patched: string[] = [];
    const real = createProviderGovernor({
      amazon: new AmazonGovernor(new AmazonBucketRepository(db.db), () => clock),
      ebay: new EbayGovernor(new EbayBudgetRepository(db.db), {}, () => clock),
      limiter: { acquire: () => Promise.resolve(true), release: () => Promise.resolve() },
      notifier: ports.notifier,
      now: () => clock,
    });
    const levels = Array.from({ length: 12 }, (_, i) => ({
      sku: i === 7 ? 'MOCK-BAD-7' : `MOCK-P-${String(i)}`,
      quantity: i,
    }));
    const w = await amazonWrite(
      'amazon.stock_push',
      { levels },
      {
        governor: real,
        clock: () => clock,
        adapter: (a) => ({
          ...a,
          patchQuantity: (access, seller, level) => {
            patched.push(level.sku);
            return a.patchQuantity(access, seller, level);
          },
        }),
      },
    );
    let sends = 0;
    for (;;) {
      sends += 1;
      const out = await w.send();
      if (!('deferred' in out)) {
        expect(out).toEqual({ sent: true });
        break;
      }
      expect(out).toEqual({ deferred: 'rate_limit' });
      expect(sends).toBeLessThan(12);
      // The queue brings it back when the bucket said, and no sooner than a second later.
      clock = new Date(Math.max(w.dispatched.at(-1)?.getTime() ?? 0, clock.getTime() + 1_000));
    }
    expect(patched).toEqual(levels.map((l) => l.sku));
    expect(await w.result()).toEqual({
      accepted: levels.filter((l) => l.sku !== 'MOCK-BAD-7').map((l) => l.sku),
      refused: [{ sku: 'MOCK-BAD-7', code: 'amazon.4000001' }],
    });
    // Waiting for the governor is no failed attempt.
    expect((await w.row())?.attempts).toBe(1);
  });

  it('[INV-8][AMZ-9] more than 20 levels go as one JSON_LISTINGS_FEED: the write waits while Amazon processes it, with no attempt spent, then settles per SKU', async () => {
    const levels = [
      ...Array.from({ length: 22 }, (_, i) => ({ sku: `MOCK-FEED-${String(i)}`, quantity: i })),
      { sku: 'MOCK-BAD-9', quantity: 1 },
    ];
    const w = await stockWrite(levels);
    expect(await w.send()).toEqual({ deferred: 'pending' });
    expect(governed).toEqual([
      'amazon:feeds.createFeedDocument',
      'amazon:feeds.upload',
      'amazon:feeds.createFeed',
    ]);
    expect(await w.row()).toMatchObject({
      state: 'pending',
      attempts: 0,
      progress: { feed_id: expect.stringMatching(/^MOCK-FEED-\d+$/) as string },
    });
    expect(w.dispatched).toEqual([new Date(NOW.getTime() + 60_000)]);
    // Still processing: asked again a minute later, nothing sent again.
    governed.length = 0;
    expect(await w.send()).toEqual({ deferred: 'pending' });
    expect(governed).toEqual(['amazon:feeds.getFeed']);
    expect(await w.send()).toEqual({ sent: true });
    expect(await w.result()).toEqual({
      accepted: levels.slice(0, 22).map((l) => l.sku),
      refused: [{ sku: 'MOCK-BAD-9', code: 'amazon.4000001' }],
    });
    expect((await w.row())?.attempts).toBe(1);
  });

  it('[TRK-1][TRK-2][AMZ-14] a label’s tracking is confirmed on Amazon once; after a lost answer the retry finds the package and sends nothing again', async () => {
    const shipment = {
      orderId: '202-0000000-0000001',
      packageReferenceId: '1234',
      items: [{ orderItemId: 'MOCK-ITEM-1', quantity: 1 }],
      trackingNumber: 'H00MOCK000000001',
      carrier: 'evri',
      shippedAt: NOW.toISOString(),
    };
    const w = await amazonWrite('amazon.shipment_confirmation', shipment);
    scenarios.set('amazon', w.refresh.reveal(), 'lost_answer', 1);
    // Amazon kept it, but the answer was lost: a retry at TRK-2's first step, a minute later.
    expect(await w.send()).toEqual({ deferred: 'retry' });
    expect(governed).toEqual(['amazon:orders.confirmShipment']);
    expect(w.dispatched).toEqual([new Date(NOW.getTime() + 60_000)]);
    governed.length = 0;
    expect(await w.send()).toEqual({ sent: true });
    // The order's packages hold it already: read once, never confirmed a second time.
    expect(governed).toEqual(['amazon:orders.getOrder']);
    expect(await w.result()).toEqual({ confirmed: true });

    const again = await amazonWrite('amazon.shipment_confirmation', {
      ...shipment,
      orderId: '202-0000000-0000002',
    });
    expect(await again.send()).toEqual({ sent: true });
    expect(governed).toEqual(['amazon:orders.confirmShipment']);
  });

  it('[AMZ-11][AMZ-12] the weekly keepalive makes one cheap call and records it; a revoked token marks the account at once', async () => {
    const keepalive = () =>
      amazonKeepaliveHandler({ ports: gated(), adapter: () => Promise.resolve(adapter()), logger });
    const { id, refresh } = await connect();
    // Not confirmed yet: nothing is called.
    expect(await keepalive().prepare(job('amazon.keepalive', id, {}))).toEqual({
      skipped: 'disconnected',
    });
    expect(governed).toEqual([]);
    await firstCall().prepare(job('amazon.first_call', id, {}));
    governed.length = 0;
    ports.tokens.invalidate(id);
    expect(await keepalive().prepare(job('amazon.keepalive', id, {}))).toEqual({ kept: true });
    expect(governed).toEqual(['amazon:lwa.token', 'amazon:sellers.getMarketplaceParticipations']);
    expect((await inA((c) => connections.get(c, id, NOW)))?.lastSuccessAt).toEqual(NOW);

    ports.tokens.invalidate(id);
    scenarios.set('amazon', refresh.reveal(), 'invalid_grant');
    await expect(keepalive().prepare(job('amazon.keepalive', id, {}))).rejects.toThrow(
      'provider.auth_failed',
    );
    expect((await inA((c) => connections.get(c, id, NOW)))?.needsReauthAt).toEqual(NOW);
  });
});
