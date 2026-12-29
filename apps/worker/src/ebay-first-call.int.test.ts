import { randomUUID } from 'node:crypto';
import { Notifier, type TenantContext } from '@omnibridge/core';
import { generateKekLine, parseKeyring, Secret } from '@omnibridge/crypto';
import {
  AccountCredentials,
  ChannelAccountRepository,
  CompanyRepository,
  ConnectionRepository,
  createMainDb,
  CredentialRepository,
  EbayShopRepository,
  migrateMain,
  NotificationRepository,
  SyncCursorRepository,
  Tenancy,
  WorkspaceRepository,
  type MainDbHandle,
} from '@omnibridge/db';
import { createLogger } from '@omnibridge/logger';
import { createEbayAdapter, ebayOrderStream } from '@omnibridge/provider-ebay';
import {
  AccessTokenCache,
  ProviderHttp,
  ProviderUnavailable,
  runIncrementalSync,
  type ProviderGovernor,
  type SyncPorts,
} from '@omnibridge/provider-kit';
import { buildMockServer, ScenarioStore } from '@omnibridge/provider-mocks';
import {
  GovernorWait,
  type JobDefinition,
  type PreparingJob,
  type SendInput,
} from '@omnibridge/queue';
import { startRoleCluster, TOKEN_MARKER, type RoleCluster } from '@omnibridge/testkit';
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  ebayFirstCallHandler,
  gateEbayAccounts,
  provenEbayCredentials,
} from './ebay-first-call.ts';
import { openEbaySession } from './ebay-session.ts';

const lines: string[] = [];
const logger = createLogger({
  service: 'test',
  version: '0',
  destination: { write: (line: string) => lines.push(line) },
});
const address = { line1: '1 Example Street', city: 'Testville', postcode: 'TE1 1ST' };
const NOW = new Date('2026-12-29T09:15:00.000Z');

/**
 * T-2107 (ADR-123): one eBay shop is one account. After every sign-in the worker asks eBay which
 * shop it was, before anything else of the account is read or written. The mock's shop is the part
 * of the refresh token before `#`, so `shop#1` and `shop#2` are two sign-ins of one shop.
 */
describe('one eBay shop is one account (T-2107)', () => {
  let cluster: RoleCluster;
  let db: MainDbHandle;
  let root: pg.Pool;
  let tenancy: Tenancy;
  let http: ProviderHttp;
  let ports: Omit<SyncPorts, 'cursors'>;
  let connections: ConnectionRepository;
  let credentials: AccountCredentials;
  let shops: EbayShopRepository;
  const scenarios = new ScenarioStore();
  const mock = buildMockServer(
    createLogger({ service: 'mock', version: '0', level: 'silent' }),
    scenarios,
  );
  /** Every eBay request the mock received, but for the token calls. */
  const asked: string[] = [];
  const sent: { type: string; key: string; account: string | undefined; payload: unknown }[] = [];
  const governed: string[] = [];
  let heldUntil: Date | undefined;
  const queue = {
    send: <P>(def: JobDefinition, input: SendInput<P>) => {
      sent.push({
        type: def.type,
        key: input.idempotencyKey,
        account: input.channelAccountId,
        payload: input.payload,
      });
      return Promise.resolve({ id: randomUUID(), created: true });
    },
  };
  const governor: ProviderGovernor = {
    admit: (input) => {
      if (heldUntil !== undefined) return Promise.resolve({ ok: false, retryAt: heldUntil });
      governed.push(input.api);
      return Promise.resolve({ ok: true, usageRecorded: true });
    },
    run: (_input, fn) => fn(),
  };
  const adapter = () =>
    Promise.resolve(
      createEbayAdapter({
        http,
        clientId: new Secret('synthetic-client-id'),
        clientSecret: new Secret('synthetic-client-secret'),
      }),
    );
  /** What every other eBay job uses in main.ts. */
  const gated = () => ({
    ...ports,
    accounts: gateEbayAccounts(connections),
    credentials: provenEbayCredentials(credentials, shops),
  });

  interface Place {
    workspace: string;
    company: string;
  }
  interface Account extends Place {
    id: string;
  }
  const inWs = <T>(p: Place, fn: (ctx: TenantContext) => Promise<T>) =>
    tenancy.runWorkspace({ workspaceId: p.workspace }, fn);
  const place = async (): Promise<Place> => {
    const workspace = randomUUID();
    await tenancy.run({ workspaceId: workspace, companyIds: [] }, (c) =>
      new WorkspaceRepository(db.db).create(c, { name: 'Shop test' }),
    );
    const company = await tenancy.runWorkspace({ workspaceId: workspace }, (c) =>
      new CompanyRepository(db.db).create(c, {
        legalName: 'Shop Ltd',
        tradingName: 'Shop',
        registeredAddress: address,
      }),
    );
    return { workspace, company };
  };
  const account = async (p: Place, name = 'eBay'): Promise<Account> => ({
    ...p,
    id: await inWs(p, (c) =>
      new ChannelAccountRepository(db.db).create(c, {
        companyId: p.company,
        provider: 'ebay',
        displayName: name,
      }),
    ),
  });
  /** What the web app does when the seller comes back from eBay's page. */
  const signIn = (a: Account, token: string) =>
    inWs(a, async (c) => {
      await shops.reopen(c, a.id);
      await credentials.replace(c, a.id, 'ebay', new Secret(token));
      await connections.recordSuccess(c, a.id, NOW, { tokenRefreshed: true });
    });
  const disconnect = (a: Account) =>
    inWs(a, async (c) => {
      await new ChannelAccountRepository(db.db).archive(c, a.id);
      await credentials.removeAll(c, a.id);
    });
  const job = (a: Account): PreparingJob<Record<string, never>> => ({
    jobId: randomUUID(),
    envelope: {
      workspace_id: a.workspace,
      channel_account_id: a.id,
      idempotency_key: randomUUID(),
      attempt: 1,
      type: 'ebay.first_call',
      payload: {},
    },
    payload: {},
    attempt: 1,
    progress: () => Promise.resolve(),
  });
  const firstCall = (a: Account, over: Partial<Parameters<typeof ebayFirstCallHandler>[0]> = {}) =>
    ebayFirstCallHandler({ ports, shops, credentials, adapter, queue, logger, ...over }).prepare(
      job(a),
    );
  const connected = async (p: Place, token: string, name?: string) => {
    const a = await account(p, name);
    await signIn(a, token);
    expect(await firstCall(a)).toEqual({ checked: 'confirmed' });
    return a;
  };
  const view = async (a: Account) => {
    const found = await inWs(a, (c) => connections.get(c, a.id, NOW));
    if (found === undefined) throw new Error('no account');
    return found;
  };
  const stored = async (a: Account) => {
    const { rows } = await root.query<{ shop: string | null; connected: boolean }>(
      `SELECT ebay_user_id AS shop, connected FROM app.ebay_accounts WHERE channel_account_id = $1`,
      [a.id],
    );
    return rows[0];
  };
  const tokens = async (a: Account) =>
    (await root.query('SELECT 1 FROM app.credentials WHERE channel_account_id = $1', [a.id])).rows
      .length;
  const opened = async (a: Account) =>
    (await openEbaySession({ ports: gated(), adapter }, job(a))) !== undefined;
  const newShop = () => `${TOKEN_MARKER}${randomUUID()}`;

  beforeAll(async () => {
    cluster = await startRoleCluster('db-main', 'omnibridge', ['ob_owner', 'ob_worker']);
    await migrateMain(cluster.connection('ob_owner'));
    root = new pg.Pool({ connectionString: cluster.container.getConnectionUri(), max: 2 });
    db = createMainDb({ ...cluster.connection('ob_worker'), max: 6 });
    tenancy = new Tenancy(db.db);
    mock.addHook('onRequest', (request, _reply, done) => {
      if (request.url.startsWith('/ebay/') && !request.url.includes('/oauth2/')) {
        asked.push(request.url);
      }
      done();
    });
    http = new ProviderHttp({
      mode: 'mock',
      mocksUrl: await mock.listen({ host: '127.0.0.1', port: 0 }),
    });
    connections = new ConnectionRepository(db.db, { environment: 'mock' });
    shops = new EbayShopRepository(db.db, { environment: 'mock' });
    credentials = new AccountCredentials(
      db.db,
      new CredentialRepository({
        keyring: parseKeyring('secrets', generateKekLine(1)),
        logger,
        environment: 'mock',
      }),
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
  });

  beforeEach(() => {
    asked.length = 0;
    sent.length = 0;
    governed.length = 0;
    heldUntil = undefined;
    scenarios.clear();
  });

  afterAll(async () => {
    await mock.close();
    await db.destroy();
    await root.end();
    await cluster.container.stop();
  });

  it('[EBAY-1][EBAY-4] eBay’s own ID of the shop is the first thing read; until then nothing else of the account is, and then its first reads start once', async () => {
    const a = await account(await place());
    await signIn(a, `${newShop()}#1`);
    expect((await view(a)).ebaySignIn).toEqual({ state: 'checking', accountId: null });
    // Every other job finds the account closed: no token is asked for, nothing is read.
    expect(await opened(a)).toBe(false);
    expect(
      await runIncrementalSync(
        { ...gated(), cursors: new SyncCursorRepository(db.db) },
        ebayOrderStream(await adapter(), { sink: () => Promise.resolve() }),
        { workspaceId: a.workspace, channelAccountId: a.id },
      ),
    ).toEqual({ skipped: 'disconnected' });
    expect(asked).toEqual([]);

    expect(await firstCall(a)).toEqual({ checked: 'confirmed' });
    expect(asked).toEqual(['/ebay/commerce/identity/v1/user/']);
    // EBAY-8: both calls went through the budget first.
    expect(governed).toEqual(['identity.user_token', 'commerce.identity']);
    const row = await stored(a);
    expect(row?.connected).toBe(true);
    expect(row?.shop).toMatch(/^[A-Za-z0-9_-]{8,}$/);
    expect((await view(a)).ebaySignIn).toBeNull();
    expect(await opened(a)).toBe(true);
    expect(sent.map((s) => [s.type, s.account, s.payload])).toEqual([
      ['listings.discover', a.id, {}],
      ['sync.poll', a.id, { stream: 'ebay.orders' }],
    ]);

    // A second delivery asks nobody and sends the same two jobs under the same keys.
    const keys = sent.map((s) => s.key);
    sent.length = 0;
    asked.length = 0;
    expect(await firstCall(a)).toEqual({ skipped: 'checked' });
    expect(asked).toEqual([]);
    expect(sent.map((s) => s.key)).toEqual(keys);
    // The shop's ID is in no log line.
    expect(lines.join('\n')).not.toContain(row?.shop);
  });

  it('[EBAY-4] the same shop signs in again on its own account, connected or disconnected: it is confirmed and goes on', async () => {
    const shop = newShop();
    const a = await connected(await place(), `${shop}#1`);
    const before = await stored(a);
    await signIn(a, `${shop}#2`);
    expect(await opened(a)).toBe(false);
    expect(await firstCall(a)).toEqual({ checked: 'confirmed' });
    expect(await opened(a)).toBe(true);

    await disconnect(a);
    expect(await stored(a)).toEqual({ ...before, connected: false });
    await signIn(a, `${shop}#3`);
    expect(await firstCall(a)).toEqual({ checked: 'confirmed' });
    expect((await view(a)).status).toBe('active');
    expect(await stored(a)).toEqual(before);
  });

  it.each(['connected', 'disconnected'] as const)(
    '[EBAY-1] the same shop on a second account of the workspace is refused while the first is %s: the sign-in is deleted, and the account says which one it is',
    async (state) => {
      const p = await place();
      const shop = newShop();
      const first = await connected(p, `${shop}#1`, 'eBay main');
      if (state === 'disconnected') await disconnect(first);
      const second = await account(p, 'eBay second');
      await signIn(second, `${shop}#2`);
      sent.length = 0;
      asked.length = 0;
      expect(await firstCall(second)).toEqual({ checked: 'already_connected' });
      expect(asked).toEqual(['/ebay/commerce/identity/v1/user/']);
      expect(sent).toEqual([]);
      expect(await tokens(second)).toBe(0);
      expect(await stored(second)).toEqual({ shop: null, connected: false });
      const seen = await view(second);
      expect(seen.status).toBe('disconnected');
      expect(seen.ebaySignIn).toEqual({ state: 'already_connected', accountId: first.id });
      expect(seen.lastError?.code).toBe('ebay.already_connected');
      expect(await opened(second)).toBe(false);
      // The first account is as it was, and is where the shop is connected again.
      expect(await tokens(first)).toBe(state === 'connected' ? 1 : 0);
      await signIn(first, `${shop}#3`);
      expect(await firstCall(first)).toEqual({ checked: 'confirmed' });
    },
  );

  it('[EBAY-1] the same shop in another workspace is refused while it is connected there, and says nothing of where; once it is disconnected there, it may', async () => {
    const shop = newShop();
    const there = await connected(await place(), `${shop}#1`);
    const here = await account(await place());
    await signIn(here, `${shop}#2`);
    expect(await firstCall(here)).toEqual({ checked: 'connected_elsewhere' });
    expect(await tokens(here)).toBe(0);
    expect(await stored(here)).toEqual({ shop: null, connected: false });
    const seen = await view(here);
    expect(seen.ebaySignIn).toEqual({ state: 'connected_elsewhere', accountId: null });
    expect(seen.lastError?.code).toBe('ebay.connected_elsewhere');
    // Nothing of the other workspace: not in the account, not in a log line of this one.
    expect(JSON.stringify(seen)).not.toContain(there.id);
    const mine = lines.filter((l) => l.includes(here.id)).join('\n');
    expect(mine).not.toContain(there.id);
    expect(mine).not.toContain(there.workspace);

    await disconnect(there);
    await signIn(here, `${shop}#3`);
    expect(await firstCall(here)).toEqual({ checked: 'confirmed' });
    // And now the first workspace is the one that is refused.
    await signIn(there, `${shop}#4`);
    expect(await firstCall(there)).toEqual({ checked: 'connected_elsewhere' });
    expect((await view(there)).ebaySignIn?.state).toBe('connected_elsewhere');
  });

  it.each(['one workspace', 'two workspaces'] as const)(
    '[EBAY-1] two sign-ins of one shop at the same moment in %s: the database lets one pass',
    async (where) => {
      const shop = newShop();
      const p = await place();
      const other = where === 'one workspace' ? p : await place();
      const both = [await account(p), await account(other)];
      await Promise.all(both.map((a, i) => signIn(a, `${shop}#${String(i)}`)));
      // Both have eBay's answer before either stores it.
      let waiting = 0;
      let release: () => void = () => undefined;
      const all = new Promise<void>((resolve) => (release = resolve));
      const together = async () => {
        const real = await adapter();
        return {
          authenticate: (c: Secret) => real.authenticate(c),
          sellerId: async (t: Parameters<typeof real.sellerId>[0]) => {
            const id = await real.sellerId(t);
            waiting += 1;
            if (waiting === both.length) release();
            await all;
            return id;
          },
        };
      };
      const results = await Promise.all(both.map((a) => firstCall(a, { adapter: together })));
      const refused = where === 'one workspace' ? 'already_connected' : 'connected_elsewhere';
      expect(results.map((r) => ('checked' in r ? r.checked : r.skipped)).sort()).toEqual(
        ['confirmed', refused].sort(),
      );
      const { rows } = await root.query(
        `SELECT 1 FROM app.ebay_accounts WHERE channel_account_id = ANY ($1) AND connected`,
        [both.map((a) => a.id)],
      );
      expect(rows).toHaveLength(1);
      expect(await Promise.all(both.map(tokens))).toEqual(
        results.map((r) => ('checked' in r && r.checked === 'confirmed' ? 1 : 0)),
      );
    },
  );

  it('[EBAY-1][EBAY-4] signing in again with another shop is refused: nothing of it is read or written, the account keeps its shop and asks for it', async () => {
    const shop = newShop();
    const a = await connected(await place(), `${shop}#1`);
    const before = await stored(a);
    // The worker still holds an access token of the right shop from before the sign-in: the
    // answer has to be about the new one.
    ports.tokens.invalidate(a.id);
    await ports.tokens.get(a.id, async () =>
      (await adapter()).authenticate(new Secret(`${shop}#1`)),
    );
    await signIn(a, `${newShop()}#1`);
    asked.length = 0;
    sent.length = 0;
    expect(await firstCall(a)).toEqual({ checked: 'other_shop' });
    expect(asked).toEqual(['/ebay/commerce/identity/v1/user/']);
    expect(sent).toEqual([]);
    expect(await tokens(a)).toBe(0);
    expect((await stored(a))?.shop).toBe(before?.shop);
    const seen = await view(a);
    expect(seen.status).toBe('disconnected');
    expect(seen.ebaySignIn).toEqual({ state: 'other_shop', accountId: null });
    expect(seen.needsReauthAt).toEqual(NOW);
    const { rows } = await root.query<{ type: string }>(
      `SELECT DISTINCT type FROM app.notifications WHERE workspace_id = $1 AND resolved_at IS NULL`,
      [a.workspace],
    );
    expect(rows).toEqual([{ type: 'channel.auth_lost' }]);
    // The token the worker held is gone with it.
    expect(
      (
        await ports.tokens.get(a.id, async () =>
          (await adapter()).authenticate(new Secret(`${shop}#9`)),
        )
      ).refreshed,
    ).toBe(true);

    await signIn(a, `${shop}#2`);
    expect(await firstCall(a)).toEqual({ checked: 'confirmed' });
    expect((await view(a)).status).toBe('active');
    expect((await view(a)).ebaySignIn).toBeNull();
  });

  it('[EBAY-4] a newer sign-in is not settled by the answer about the one before it', async () => {
    const shop = newShop();
    const a = await account(await place());
    await signIn(a, `${shop}#1`);
    const late = async () => {
      const real = await adapter();
      return {
        authenticate: (c: Secret) => real.authenticate(c),
        sellerId: async (t: Parameters<typeof real.sellerId>[0]) => {
          const id = await real.sellerId(t);
          await signIn(a, `${newShop()}#1`);
          return id;
        },
      };
    };
    expect(await firstCall(a, { adapter: late })).toEqual({ skipped: 'superseded' });
    expect(await opened(a)).toBe(false);
    expect((await view(a)).ebaySignIn?.state).toBe('checking');
    expect(sent).toEqual([]);
  });

  it('[EBAY-1] an account disconnected while eBay answers is not connected by the answer', async () => {
    const a = await account(await place());
    await signIn(a, `${newShop()}#1`);
    const late = async () => {
      const real = await adapter();
      return {
        authenticate: (c: Secret) => real.authenticate(c),
        sellerId: async (t: Parameters<typeof real.sellerId>[0]) => {
          const id = await real.sellerId(t);
          await inWs(a, (c) => new ChannelAccountRepository(db.db).archive(c, a.id));
          return id;
        },
      };
    };
    expect(await firstCall(a, { adapter: late })).toEqual({ skipped: 'superseded' });
    expect((await stored(a))?.connected ?? false).toBe(false);
  });

  it('[EBAY-4][EBAY-8] an answer that does not come leaves the account closed and the job to try again: a failure, a spent budget, a refused token', async () => {
    const a = await account(await place());
    await signIn(a, `${newShop()}#1`);
    const down = async () => ({
      authenticate: (await adapter()).authenticate,
      sellerId: () => Promise.reject(new ProviderUnavailable('ebay')),
    });
    await expect(firstCall(a, { adapter: down })).rejects.toThrow(ProviderUnavailable);
    expect(await opened(a)).toBe(false);
    heldUntil = new Date(NOW.getTime() + 3_600_000);
    await expect(firstCall(a)).rejects.toThrow(GovernorWait);
    heldUntil = undefined;
    expect(await tokens(a)).toBe(1);
    expect(await firstCall(a)).toEqual({ checked: 'confirmed' });

    const b = await account(await place());
    const token = `${newShop()}#1`;
    await signIn(b, token);
    scenarios.set('ebay', token, 'revoked');
    await expect(firstCall(b)).rejects.toThrow('provider.auth_failed');
    expect((await view(b)).status).toBe('needs_reauth');
    expect(await opened(b)).toBe(false);
  });

  it('[EBAY-1] an account with no sign-in is skipped, and a sign-in with no eBay account behind it is not read', async () => {
    const a = await account(await place());
    expect(await firstCall(a)).toEqual({ skipped: 'disconnected' });
    expect(asked).toEqual([]);
    expect((await view(a)).ebaySignIn).toBeNull();
  });

  it('[EBAY-11] an account whose data was deleted, or that the termination covers, cannot be opened again', async () => {
    const a = await connected(await place(), `${newShop()}#1`);
    await disconnect(a);
    await root.query(
      `INSERT INTO app.account_deletions
         (workspace_id, channel_account_id, company_id, deleted_at, deleted, kept)
       VALUES ($1, $2, $3, now(), '{}', '{}')`,
      [a.workspace, a.id, a.company],
    );
    expect(await inWs(a, (c) => shops.reopen(c, a.id))).toBe(false);
    expect((await view(a)).status).toBe('disconnected');

    const b = await account(await place());
    await root.query(
      `INSERT INTO app.users (id, email, name) VALUES ($1, 'op@example.test', 'Operator')
       ON CONFLICT DO NOTHING`,
      [randomUUID()],
    );
    const { rows } = await root.query<{ id: string }>('SELECT id FROM app.users LIMIT 1');
    await root.query(
      `INSERT INTO app.ebay_terminations (id, started_at, started_by, deadline_at)
       SELECT $1, t, $2, t + interval '10 days' FROM (SELECT now() + interval '1 second' AS t) s`,
      [randomUUID(), rows[0]?.id],
    );
    try {
      expect(await inWs(b, (c) => shops.reopen(c, b.id))).toBe(false);
      expect(await inWs(b, (c) => connections.dataDeleted(c, b.id))).toBe(true);
    } finally {
      await root.query('DELETE FROM app.ebay_terminations');
    }
    expect(await inWs(b, (c) => shops.reopen(c, b.id))).toBe(true);
  });
});
