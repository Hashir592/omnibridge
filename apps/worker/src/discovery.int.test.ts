import { randomUUID } from 'node:crypto';
import { Notifier, type TenantContext } from '@omnibridge/core';
import { generateKekLine, parseKeyring, Secret } from '@omnibridge/crypto';
import {
  AccountCredentials,
  CatalogueRepository,
  ChannelAccountRepository,
  CompanyRepository,
  ConnectionRepository,
  createMainDb,
  CredentialRepository,
  migrateMain,
  NotificationRepository,
  Tenancy,
  withTenantTransaction,
  WorkspaceRepository,
  type MainDbHandle,
} from '@omnibridge/db';
import { createLogger } from '@omnibridge/logger';
import { createEbayAdapter } from '@omnibridge/provider-ebay';
import { AccessTokenCache, ProviderHttp, type SyncPorts } from '@omnibridge/provider-kit';
import { buildMockServer, ScenarioStore } from '@omnibridge/provider-mocks';
import type { JobDefinition, PreparingJob, SendInput } from '@omnibridge/queue';
import { startRoleCluster, TOKEN_MARKER, type RoleCluster } from '@omnibridge/testkit';
import { sql } from 'kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  listingMappedHandler,
  listingsDiscoverAccountsHandler,
  listingsDiscoverHandler,
} from './catalogue.ts';

const logger = createLogger({ service: 'test', version: '0', level: 'silent' });
const address = { line1: '1 Example Street', city: 'Testville', postcode: 'TE1 1ST' };
const NOW = new Date('2026-11-21T03:15:00.000Z');

/**
 * CAT-5 discovery end to end (T-0801): a listings.discover job reads every page of an account's
 * listings from provider-mocks through the egress allowlist and the governor, upserts them by
 * (account, external SKU), maps exact codes, queues the rest, and ends what a complete scan no
 * longer finds. Each auto-mapping sends the CAT-6 event.
 */
describe('listings.discover against the eBay and website mocks (CAT-5, CAT-6)', () => {
  let cluster: RoleCluster;
  let db: MainDbHandle;
  let tenancy: Tenancy;
  let http: ProviderHttp;
  let ports: Omit<SyncPorts, 'cursors'>;
  let catalogue: CatalogueRepository;
  const scenarios = new ScenarioStore();
  const mock = buildMockServer(
    createLogger({ service: 'mock', version: '0', level: 'silent' }),
    scenarios,
  );
  const A = randomUUID();
  const accounts = { ebay: '', website: '' };
  const sent: { type: string; key: string; account?: string; payload: unknown }[] = [];
  const governed: string[] = [];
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
  const inA = <T>(fn: (ctx: TenantContext) => Promise<T>) =>
    tenancy.runWorkspace({ workspaceId: A }, fn);
  const job = (account: string): PreparingJob<Record<string, never>> => ({
    jobId: randomUUID(),
    envelope: {
      workspace_id: A,
      channel_account_id: account,
      idempotency_key: randomUUID(),
      attempt: 1,
      type: 'listings.discover',
      payload: {},
    },
    payload: {},
    attempt: 1,
    progress: () => Promise.resolve(),
  });
  const handler = (maxRunMs?: number, now?: () => Date) =>
    listingsDiscoverHandler({
      ...(maxRunMs === undefined ? {} : { maxRunMs }),
      ports: now === undefined ? ports : { ...ports, now },
      adapters: {
        ebay: () =>
          Promise.resolve(
            createEbayAdapter({
              http,
              clientId: new Secret('synthetic-client-id'),
              clientSecret: new Secret('synthetic-client-secret'),
            }),
          ),
      },
      catalogue,
      queue,
      lateMapped: (_ctx, accountId) => {
        lateChecks.push(accountId);
        return Promise.resolve();
      },
      logger,
    });
  const lateChecks: string[] = [];

  beforeAll(async () => {
    cluster = await startRoleCluster('db-main', 'omnibridge', ['ob_owner', 'ob_worker']);
    await migrateMain(cluster.connection('ob_owner'));
    db = createMainDb({ ...cluster.connection('ob_worker'), max: 4 });
    tenancy = new Tenancy(db.db);
    catalogue = new CatalogueRepository(db.db);
    http = new ProviderHttp({
      mode: 'mock',
      mocksUrl: await mock.listen({ host: '127.0.0.1', port: 0 }),
    });
    const keyring = parseKeyring('secrets', generateKekLine(1));
    const connections = new ConnectionRepository(db.db, { environment: 'mock' });
    const credentials = new AccountCredentials(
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
      governor: {
        admit: (input) => {
          governed.push(`${input.provider}:${input.api}`);
          return Promise.resolve({ ok: true, usageRecorded: false });
        },
        run: (_input, fn) => fn(),
      },
      now: () => NOW,
    };
    await tenancy.run({ workspaceId: A, companyIds: [] }, (c) =>
      new WorkspaceRepository(db.db).create(c, { name: 'Discovery test' }),
    );
    const company = await inA((c) =>
      new CompanyRepository(db.db).create(c, {
        legalName: 'Disc Ltd',
        tradingName: 'Disc',
        registeredAddress: address,
      }),
    );
    for (const provider of ['ebay', 'website'] as const) {
      accounts[provider] = await inA((c) =>
        new ChannelAccountRepository(db.db).create(c, {
          companyId: company,
          provider,
          displayName: `${provider} main`,
        }),
      );
      await inA((c) =>
        credentials.replace(
          c,
          accounts[provider],
          provider,
          new Secret(`${TOKEN_MARKER}${randomUUID()}`),
        ),
      );
    }
    for (const code of ['MOCK-SKU-1', 'MOCK-SKU-2']) {
      await inA((c) =>
        catalogue.createSku(
          c,
          { sku: code, title: code, shortDescription: code, weightG: 1, vatType: 'standard' },
          null,
          NOW,
        ),
      );
    }
  });

  afterAll(async () => {
    await mock.close();
    await db.destroy();
    await cluster.container.stop();
  });

  it('[CAT-5] [CAT-6] an eBay scan maps the exact codes, queues the rest and sends one event per new mapping', async () => {
    // A listing the account had before, which the mock no longer serves: it has ended.
    await inA((c) =>
      catalogue.upsertDiscovered(
        c,
        accounts.ebay,
        'ebay',
        [
          {
            externalSku: 'OLD-GONE-1',
            externalId: 'OLD-GONE-1',
            title: null,
            fulfilment: null,
            inventoryApi: true,
            quantity: 0,
          },
        ],
        new Date('2026-11-20T03:15:00.000Z'),
      ),
    );
    sent.length = 0;
    const result = await handler().prepare(job(accounts.ebay));
    // The mock serves 2 per page: two Inventory API pages, then three of Trading's active
    // listings (EBAY-7), before the scan concludes.
    expect(result).toEqual({ pages: 5, listings: 9, complete: true, concluded: true });
    expect(governed).toEqual(
      expect.arrayContaining(['ebay:identity.user_token', 'ebay:sell.inventory', 'ebay:trading']),
    );
    const listed = await inA((c) =>
      catalogue.listListings(c, { channelAccountId: accounts.ebay, offset: 0, limit: 50 }, 100),
    );
    const bySku = new Map(listed.items.map((l) => [l.externalSku, l]));
    expect(bySku.get('MOCK-SKU-1')?.masterSku?.sku).toBe('MOCK-SKU-1');
    expect(bySku.get('MOCK-SKU-2')?.masterSku?.sku).toBe('MOCK-SKU-2');
    expect(bySku.get('MOCK-UNMATCHED-1')?.masterSku).toBeNull();
    expect(bySku.get('OLD-GONE-1')?.endedAt).toEqual(NOW);
    // EBAY-7: each listing's own listing ID, and whether the Inventory API manages its stock.
    expect(
      ['MOCK-SKU-1', 'MOCK-LEGACY-1', 'MOCK-VAR-S', 'MOCK-VAR-M'].map((sku) => [
        sku,
        bySku.get(sku)?.externalId,
        bySku.get(sku)?.inventoryApi,
      ]),
    ).toEqual([
      ['MOCK-SKU-1', 'MOCK-L-1', true],
      ['MOCK-LEGACY-1', '110000000201', false],
      ['MOCK-VAR-S', '110000000202', false],
      ['MOCK-VAR-M', '110000000202', false],
    ]);
    expect(sent.map((s) => s.type)).toEqual([
      'catalogue.listing_mapped',
      'catalogue.listing_mapped',
    ]);
    // F-M15-end-04: whether eBay listed the item with <Variations> is kept from discovery.
    const flags = await inA((c) =>
      withTenantTransaction(db.db, c, (trx) =>
        sql<{ external_sku: string; ebay_variation: boolean | null }>`
          SELECT external_sku, ebay_variation FROM app.listings
           WHERE workspace_id = ${c.workspaceId}::uuid
             AND external_sku IN ('MOCK-LEGACY-1', 'MOCK-VAR-S', 'MOCK-VAR-M')
           ORDER BY external_sku`.execute(trx),
      ),
    );
    expect(flags.rows).toEqual([
      { external_sku: 'MOCK-LEGACY-1', ebay_variation: false },
      { external_sku: 'MOCK-VAR-M', ebay_variation: true },
      { external_sku: 'MOCK-VAR-S', ebay_variation: true },
    ]);

    // A second scan changes no mapping and sends nothing (INT-8 upsert by external ID).
    sent.length = 0;
    await handler().prepare(job(accounts.ebay));
    expect(sent).toEqual([]);
    const again = await inA((c) =>
      catalogue.listListings(c, { channelAccountId: accounts.ebay, offset: 0, limit: 50 }, 100),
    );
    expect(again.total).toBe(7);
  });

  it('[CAT-5] a scan that reaches its deadline stops without concluding: nothing is ended', async () => {
    await inA((c) =>
      catalogue.upsertDiscovered(
        c,
        accounts.ebay,
        'ebay',
        [
          {
            externalSku: 'STILL-LIVE-1',
            externalId: 'STILL-LIVE-1',
            title: null,
            fulfilment: null,
            inventoryApi: true,
            quantity: 1,
          },
        ],
        new Date('2026-11-20T03:15:00.000Z'),
      ),
    );
    // No time left: it reads one page (the mock serves two) and stops.
    const result = await handler(0).prepare(job(accounts.ebay));
    expect(result).toMatchObject({ pages: 1, complete: false, concluded: false });
    const listed = await inA((c) =>
      catalogue.listListings(c, { channelAccountId: accounts.ebay, offset: 0, limit: 50 }, 100),
    );
    expect(listed.items.find((l) => l.externalSku === 'STILL-LIVE-1')?.endedAt).toBeNull();
  });

  it('[CAT-6] only a complete scan looks for order lines that missed their mapping event', async () => {
    lateChecks.length = 0;
    await handler(0).prepare(job(accounts.ebay));
    expect(lateChecks).toEqual([]);
    await handler().prepare(job(accounts.ebay));
    expect(lateChecks).toEqual([accounts.ebay]);
  });

  it('[CAT-5][EBAY-7] T-1503: a scan stopped at its deadline resumes on its next run from the next page, keeps its start, and concludes without ending what it read first', async () => {
    // Well after every other scan here, so nothing older is resumed.
    let clock = new Date(NOW.getTime() + 30 * 86_400_000);
    const at = () => clock;
    sent.length = 0;
    // No time left: one page (the mock serves two per page), then it stops and asks for more.
    expect(await handler(0, at).prepare(job(accounts.ebay))).toEqual({
      pages: 1,
      listings: 2,
      complete: false,
      concluded: false,
    });
    expect(sent.filter((s) => s.type === 'listings.discover')).toEqual([
      expect.objectContaining({ account: accounts.ebay }),
    ]);
    // An hour later the next run reads the other four pages only, and concludes.
    clock = new Date(clock.getTime() + 3_600_000);
    expect(await handler(undefined, at).prepare(job(accounts.ebay))).toEqual({
      pages: 4,
      listings: 7,
      complete: true,
      concluded: true,
    });
    const listed = await inA((c) =>
      catalogue.listListings(c, { channelAccountId: accounts.ebay, offset: 0, limit: 50 }, 100),
    );
    const bySku = new Map(listed.items.map((l) => [l.externalSku, l]));
    // The first run's page was seen by the same scan: not ended.
    for (const sku of ['MOCK-SKU-1', 'MOCK-SKU-2', 'MOCK-LEGACY-1', 'MOCK-VAR-S']) {
      expect(bySku.get(sku)?.endedAt).toBeNull();
    }
    // A finished scan leaves nothing to resume: the next one starts again from page one.
    clock = new Date(clock.getTime() + 3_600_000);
    expect(await handler(undefined, at).prepare(job(accounts.ebay))).toMatchObject({ pages: 5 });
  });

  it('[CAT-5][WEB-4] a website account has no listing read: its products come by push (WEB-3)', async () => {
    // M11: the website protocol has no product list; POST /products stores and reconciles them.
    expect(await handler().prepare(job(accounts.website))).toEqual({ skipped: 'disconnected' });
  });

  it('[CAT-5] the daily fan-out sends one discovery per connected sales account, once a day', async () => {
    sent.length = 0;
    const fanOut = listingsDiscoverAccountsHandler({
      connections: new ConnectionRepository(db.db, { environment: 'mock' }),
      queue,
      now: () => NOW,
    });
    await inA((ctx) =>
      fanOut({
        jobId: randomUUID(),
        ctx,
        envelope: {
          workspace_id: A,
          idempotency_key: 'x',
          attempt: 1,
          type: 'listings.discover_accounts',
          payload: {},
        },
        payload: {},
        attempt: 1,
        progress: () => Promise.resolve(),
      }),
    );
    expect(sent).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: 'listings.discover',
          account: accounts.ebay,
          key: `listings.discover:${accounts.ebay}:2026-11-21`,
        }),
      ]),
    );
    // A website sends its products itself (WEB-3): no discovery for it.
    expect(sent).toHaveLength(1);
  });

  it('[CAT-6] the mapped job runs every registered listener with the change', async () => {
    const seen: unknown[] = [];
    const run = listingMappedHandler({
      listeners: [
        {
          name: 'probe',
          onMapped: (_ctx, change) => {
            seen.push(change);
            return Promise.resolve();
          },
        },
      ],
    });
    const listing = randomUUID();
    const sku = randomUUID();
    await inA((ctx) =>
      run({
        jobId: randomUUID(),
        ctx,
        envelope: {
          workspace_id: A,
          idempotency_key: 'y',
          attempt: 1,
          type: 'catalogue.listing_mapped',
          payload: { listing_id: listing, master_sku_id: sku, previous_master_sku_id: null },
        },
        payload: { listing_id: listing, master_sku_id: sku, previous_master_sku_id: null },
        attempt: 1,
        progress: () => Promise.resolve(),
      }),
    );
    expect(seen).toEqual([{ listingId: listing, masterSkuId: sku, previousMasterSkuId: null }]);
  });
});
