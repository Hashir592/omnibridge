import { randomUUID } from 'node:crypto';
import { Notifier } from '@omnibridge/core';
import { generateKekLine, parseKeyring, Secret } from '@omnibridge/crypto';
import {
  AccountCredentials,
  AuditLog,
  ChannelAccountRepository,
  CompanyRepository,
  ConnectionRepository,
  createMainDb,
  CredentialRepository,
  EbayShopRepository,
  MembershipRepository,
  migrateMain,
  NotificationRepository,
  OAuthStateRepository,
  Tenancy,
  UserRepository,
  withTenantTransaction,
  WorkspaceRepository,
  type MainDbHandle,
} from '@omnibridge/db';
import { createLogger } from '@omnibridge/logger';
import { buildMockServer } from '@omnibridge/provider-mocks';
import { sessionHeaders, startRoleCluster, stubAuth, type RoleCluster } from '@omnibridge/testkit';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, onTestFinished } from 'vitest';
import { buildWebApp } from './app.ts';
import { createOAuthFlows } from './oauth-exchange.ts';

const lines: string[] = [];
const logger = createLogger({
  service: 'test',
  version: '0',
  destination: { write: (line: string) => lines.push(line) },
});
const checks = { dbMain: () => Promise.resolve(true), dbPii: () => Promise.resolve(true) };
const address = { line1: '1 Example Street', city: 'Testville', postcode: 'TE1 1ST' };
const APP = 'https://app.omnibridge.test';

/**
 * Connections (INT-4) and the OAuth connect flow (INT-2, INT-3): the page's data, and a seller
 * going to the provider's consent page and back, with the token stored encrypted and the state
 * good for one use.
 */
describe('Connections and the OAuth connect flow (T-0701)', () => {
  let cluster: RoleCluster;
  let db: MainDbHandle;
  let root: pg.Pool;
  let tenancy: Tenancy;
  const mock = buildMockServer(createLogger({ service: 'mock', version: '0', level: 'silent' }));
  let mockUrl = '';
  const A = randomUUID();
  const admin = randomUUID();
  const child = randomUUID();
  let ebay = '';
  let evri = '';

  /** One master key for every server of this file: they share the workspace's data key. */
  const keyring = parseKeyring('secrets', generateKekLine(1));
  /** The app keys an operator has saved: all of them unless a test takes one away. */
  let missing: string | undefined;
  /** The first calls web queued for the worker (ADR-123). */
  const firstCalls: string[] = [];
  const app = () =>
    buildWebApp({
      logger,
      version: '0',
      checks,
      tenancy,
      ...stubAuth(),
      connections: {
        connections: new ConnectionRepository(db.db, { environment: 'mock' }),
        oauth: {
          flows: createOAuthFlows({
            mode: 'mock',
            mocksUrl: mockUrl,
            mocksPublicUrl: mockUrl,
            secrets: (name) =>
              Promise.resolve(name === missing ? undefined : new Secret(`synthetic-${name}`)),
          }),
          states: new OAuthStateRepository(db.db),
          credentials: new AccountCredentials(
            db.db,
            new CredentialRepository({
              keyring,
              logger,
            }),
          ),
          tenancy,
          audit: new AuditLog(db.db),
          notifier: new Notifier({ store: new NotificationRepository(db.db) }),
          appOrigin: APP,
          ebay: {
            shops: new EbayShopRepository(db.db, { environment: 'mock' }),
            firstCall: (_ctx, channelAccountId) => {
              firstCalls.push(channelAccountId);
              return Promise.resolve();
            },
          },
        },
        logger,
        now: () => new Date('2026-11-21T12:00:00.000Z'),
      },
    });
  const asAdmin = sessionHeaders({ workspaceId: A, userId: admin, sessionId: 'session-admin' });
  /** What the browser that started Connect sends back with the return. */
  const browser = (res: { headers: Record<string, unknown> }) => ({
    cookie: String(res.headers['set-cookie']).split(';')[0] ?? '',
  });

  beforeAll(async () => {
    cluster = await startRoleCluster('db-main', 'omnibridge', ['ob_owner', 'ob_app']);
    await migrateMain(cluster.connection('ob_owner'));
    root = new pg.Pool({ connectionString: cluster.container.getConnectionUri(), max: 2 });
    db = createMainDb({ ...cluster.connection('ob_app'), max: 4 });
    tenancy = new Tenancy(db.db);
    mockUrl = await mock.listen({ host: '127.0.0.1', port: 0 });
    for (const [user, role] of [
      [admin, 'admin'],
      [child, 'member'],
    ] as const) {
      await tenancy.run({ workspaceId: A, companyIds: [], userId: user }, async (ctx) => {
        if (role === 'admin')
          await new WorkspaceRepository(db.db).create(ctx, { name: 'Connect test' });
        await new UserRepository(db.db).create(ctx, {
          id: user,
          email: `${user}@example.test`,
          name: role,
        });
        await new MembershipRepository(db.db).add(ctx, { userId: user, role });
      });
    }
    const company = await tenancy.runWorkspace({ workspaceId: A }, (ctx) =>
      new CompanyRepository(db.db).create(ctx, {
        legalName: 'Connect Ltd',
        tradingName: 'Connect',
        registeredAddress: address,
      }),
    );
    const accounts = new ChannelAccountRepository(db.db);
    ebay = await tenancy.runWorkspace({ workspaceId: A }, (ctx) =>
      accounts.create(ctx, { companyId: company, provider: 'ebay', displayName: 'eBay main' }),
    );
    evri = await tenancy.runWorkspace({ workspaceId: A }, (ctx) =>
      accounts.create(ctx, { companyId: company, provider: 'evri', displayName: 'Evri' }),
    );
  });

  afterAll(async () => {
    await mock.close();
    await db.destroy();
    await root.end();
    await cluster.container.stop();
  });

  it('[INT-4] the list shows every account with each Connections field; a child without the tab gets 403', async () => {
    const server = app();
    const res = await server.inject({ method: 'GET', url: '/api/connections', headers: asAdmin });
    expect(res.statusCode).toBe(200);
    const body = res.json<{ items: Record<string, unknown>[]; maintenance: unknown }>();
    expect(body.maintenance).toEqual({ on: false, since: null });
    expect(body.items.map((i) => [i.id, i.provider, i.status])).toEqual([
      [ebay, 'ebay', 'disconnected'],
      [evri, 'evri', 'disconnected'],
    ]);
    expect(Object.keys(body.items[0] ?? {}).sort()).toEqual([
      'company_id',
      'consecutive_auth_failures',
      'display_name',
      'ebay_sign_in',
      'id',
      'kill_switch',
      'last_success_at',
      'last_token_refresh_at',
      'provider',
      'status',
      'usage_today',
    ]);
    const childRes = await server.inject({
      method: 'GET',
      url: '/api/connections',
      headers: sessionHeaders({ workspaceId: A, userId: child, sessionId: 'session-child' }),
    });
    expect(childRes.statusCode).toBe(403);
    await server.close();
  });

  it('[SAFE-2][EBAY-10][PERM-3] every signed-in user reads the state of the accounts of their companies, whatever tabs they have', async () => {
    const server = app();
    const at = (hour: number) => new Date(Date.UTC(2026, 10, 18, hour));
    const make = async (name: string) => {
      const company = await tenancy.runWorkspace({ workspaceId: A }, (ctx) =>
        new CompanyRepository(db.db).create(ctx, {
          legalName: `${name} Ltd`,
          tradingName: name,
          registeredAddress: address,
        }),
      );
      const account = await tenancy.runWorkspace({ workspaceId: A }, (ctx) =>
        new ChannelAccountRepository(db.db).create(ctx, {
          companyId: company,
          provider: 'ebay',
          displayName: `eBay ${name}`,
        }),
      );
      return { company, account };
    };
    const mine = await make('Alder');
    const theirs = await make('Birch');
    const viewer = randomUUID();
    await tenancy.run({ workspaceId: A, companyIds: [], userId: viewer }, async (ctx) => {
      await new UserRepository(db.db).create(ctx, {
        id: viewer,
        email: `${viewer}@example.test`,
        name: 'viewer',
      });
      await new MembershipRepository(db.db).add(ctx, { userId: viewer, role: 'member' });
    });
    // A child with one company and no tab at all.
    await root.query(
      `INSERT INTO app.membership_companies (workspace_id, user_id, company_id) VALUES ($1, $2, $3)`,
      [A, viewer, mine.company],
    );
    const connect = (id: string) =>
      tenancy.runWorkspace({ workspaceId: A }, (ctx) =>
        withTenantTransaction(db.db, ctx, (trx) =>
          new CredentialRepository({ keyring, logger }).store(
            trx,
            ctx,
            { kind: 'ebay.refresh_token', channelAccountId: id },
            'current',
            new Secret('synthetic-token'),
          ),
        ),
      );
    await connect(mine.account);
    await connect(theirs.account);
    await root.query(
      `UPDATE app.channel_accounts SET paused_at = $2, needs_reauth_at = $3 WHERE id = $1`,
      [mine.account, at(9), at(10)],
    );
    // Its orders were read at 8; another stream after that says nothing about orders.
    for (const [stream, hour] of [
      ['ebay.orders', 8],
      ['ebay.messages', 11],
    ] as const) {
      await root.query(
        `INSERT INTO app.sync_cursors
           (workspace_id, channel_account_id, stream, last_run_at, last_success_at, updated_at)
         VALUES ($1, $2, $3, $4, $4, $4)`,
        [A, mine.account, stream, at(hour)],
      );
    }
    const read = async (user: string) => {
      const res = await server.inject({
        method: 'GET',
        url: '/api/account-states',
        headers: sessionHeaders({ workspaceId: A, userId: user, sessionId: `s-${user}` }),
      });
      expect(res.statusCode, res.body).toBe(200);
      return res.json<{ items: { id: string }[] }>().items;
    };
    expect(await read(viewer)).toEqual([
      {
        id: mine.account,
        provider: 'ebay',
        display_name: 'eBay Alder',
        company_id: mine.company,
        paused_at: at(9).toISOString(),
        needs_reauth_at: at(10).toISOString(),
        orders_read_at: at(8).toISOString(),
      },
    ]);
    // The admin sees both; an account never connected, or disconnected, is on neither list.
    expect((await read(admin)).map((i) => i.id)).toEqual([mine.account, theirs.account]);
    await root.query('UPDATE app.channel_accounts SET archived_at = now() WHERE id = ANY ($1)', [
      [mine.account, theirs.account],
    ]);
    expect(await read(admin)).toEqual([]);
    await server.close();
  });

  it('[INT-2][INT-3][EBAY-1][EBAY-3] connecting: consent with the app’s one keyset, the RuName accept URL, the code exchange against the mock, the token stored encrypted, the state used once', async () => {
    const server = app();
    const start = await server.inject({
      method: 'POST',
      url: `/api/connections/${ebay}/authorise`,
      headers: { ...asAdmin, origin: APP },
    });
    expect(start.statusCode).toBe(200);
    const consent = new URL(start.json<{ redirect_url: string }>().redirect_url);
    expect(consent.origin).toBe(new URL(mockUrl).origin);
    expect(consent.searchParams.get('redirect_uri')).toBe(`${APP}/connect/ebay/callback`);
    // EBAY-1: the operator's one keyset: the app's own client id, for every company.
    expect(consent.searchParams.get('client_id')).toBe('synthetic-ebay.client_id');

    // The seller agrees on the mock consent page, which sends the browser back with a code.
    const agreed = await fetch(consent, { redirect: 'manual' });
    const back = new URL(agreed.headers.get('location') ?? '');
    expect(back.pathname).toBe('/connect/ebay/callback');
    const callback = `${back.pathname}${back.search}`;

    const done = await server.inject({ method: 'GET', url: callback, headers: browser(start) });
    expect(done.statusCode).toBe(303);
    expect(done.headers.location).toBe(`${APP}/connections?connected=${ebay}`);
    // ADR-123: the worker asks eBay which shop this was, before anything else is read.
    expect(firstCalls).toEqual([ebay]);
    // The round trip is over: the browser forgets it.
    expect(String(done.headers['set-cookie'])).toContain(
      '__Host-ob_oauth_ebay=; Path=/; Max-Age=0',
    );

    const detail = await server.inject({
      method: 'GET',
      url: `/api/connections/${ebay}`,
      headers: asAdmin,
    });
    expect(detail.json()).toMatchObject({
      status: 'active',
      ebay_sign_in: { state: 'checking', account_id: null },
      last_token_refresh_at: '2026-11-21T12:00:00.000Z',
      credentials: [{ kind: 'ebay.refresh_token', slot: 'current' }],
    });
    // The refresh token (the mock code) rests as ciphertext only, and was never logged.
    const code = back.searchParams.get('code') ?? 'x';
    const stored = await root.query<{ v: Buffer }>(
      `SELECT encrypted_value AS v FROM app.credentials WHERE channel_account_id = $1`,
      [ebay],
    );
    expect(stored.rows).toHaveLength(1);
    expect(stored.rows[0]?.v.includes(Buffer.from(code))).toBe(false);
    // EBAY-1: the keyset itself is never stored with a company's account, only its token.
    const kinds = await root.query<{ kind: string }>(
      `SELECT kind FROM app.credentials WHERE channel_account_id = $1`,
      [ebay],
    );
    expect(kinds.rows).toEqual([{ kind: 'ebay.refresh_token' }]);
    expect(lines.join('\n')).not.toContain(code);
    const audit = await root.query<{ action: string }>(
      `SELECT action FROM app.audit_events WHERE workspace_id = $1 AND entity_id = $2`,
      [A, ebay],
    );
    expect(audit.rows).toEqual([{ action: 'connection.reauthorised' }]);

    // The same return again: the state is spent.
    const replay = await server.inject({ method: 'GET', url: callback, headers: browser(start) });
    expect(replay.headers.location).toBe(`${APP}/connections?error=state_invalid`);
    // A made-up state goes nowhere.
    const forged = await server.inject({
      method: 'GET',
      url: `/connect/ebay/callback?state=${A}.${'x'.repeat(43)}&code=abc`,
      headers: { cookie: `__Host-ob_oauth_ebay=${A}.${'x'.repeat(43)}` },
    });
    expect(forged.headers.location).toBe(`${APP}/connections?error=state_invalid`);
    // The seller declines on the provider page: access_denied, and nothing is stored.
    const again = await server.inject({
      method: 'POST',
      url: `/api/connections/${ebay}/authorise`,
      headers: { ...asAdmin, origin: APP },
    });
    const state = new URL(again.json<{ redirect_url: string }>().redirect_url).searchParams.get(
      'state',
    );
    // EBAY-3: eBay sends a "no" to the RuName's decline URL; its state is spent with it.
    const declined = await server.inject({
      method: 'GET',
      url: `/connect/ebay/declined?state=${state ?? ''}`,
      headers: browser(again),
    });
    expect(declined.statusCode).toBe(303);
    expect(declined.headers.location).toBe(`${APP}/connections?error=access_denied`);
    const late = await server.inject({
      method: 'GET',
      url: `/connect/ebay/callback?state=${state ?? ''}&code=abc`,
      headers: browser(again),
    });
    expect(late.headers.location).toBe(`${APP}/connections?error=state_invalid`);
    // The older return path still answers a provider error the same way.
    const viaApi = await server.inject({
      method: 'POST',
      url: `/api/connections/${ebay}/authorise`,
      headers: { ...asAdmin, origin: APP },
    });
    const apiState = new URL(viaApi.json<{ redirect_url: string }>().redirect_url).searchParams.get(
      'state',
    );
    const refused = await server.inject({
      method: 'GET',
      url: `/api/oauth/ebay/callback?state=${apiState ?? ''}&error=access_denied`,
      headers: browser(viaApi),
    });
    expect(refused.headers.location).toBe(`${APP}/connections?error=access_denied`);
    expect(
      (await root.query(`SELECT 1 FROM app.credentials WHERE channel_account_id = $1`, [ebay]))
        .rows,
    ).toHaveLength(1);
    await server.close();
  });

  it.each([
    ['/connect/ebay/callback', 'eBay’s RuName accept URL'],
    ['/api/oauth/ebay/callback', 'the API’s own return path'],
  ])(
    '[INT-2][EBAY-3][SEC-1] %s (%s) needs the cookie of the browser that started; without it nothing is stored and the state stays unused',
    async (path) => {
      const server = app();
      const start = () =>
        server.inject({
          method: 'POST',
          url: `/api/connections/${ebay}/authorise`,
          headers: { ...asAdmin, origin: APP },
        });
      const mine = await start();
      const set = String(mine.headers['set-cookie']);
      expect(set).toMatch(/^__Host-ob_oauth_ebay=/);
      for (const part of ['Path=/', 'Max-Age=600', 'HttpOnly', 'Secure', 'SameSite=Lax']) {
        expect(set).toContain(part);
      }
      const consent = mine.json<{ redirect_url: string }>().redirect_url;
      const agreed = await fetch(consent, { redirect: 'manual' });
      const { search } = new URL(agreed.headers.get('location') ?? '');
      const held = () =>
        root
          .query<{ id: string }>(
            'SELECT id FROM app.credentials WHERE channel_account_id = $1 AND is_active',
            [ebay],
          )
          .then((r) => r.rows);
      const before = await held();
      const arrive = (headers: Record<string, string>) =>
        server.inject({ method: 'GET', url: `${path}${search}`, headers });
      const other = await start();
      for (const headers of [{}, browser(other), { cookie: '__Host-ob_oauth_ebay=x' }]) {
        const refused = await arrive(headers);
        expect(refused.headers.location).toBe(`${APP}/connections?error=state_invalid`);
      }
      expect(await held()).toEqual(before);
      // The state was not used up by those: the browser that started still finishes.
      const done = await arrive(browser(mine));
      expect(done.statusCode, done.body).toBe(303);
      expect(done.headers.location).toBe(`${APP}/connections?connected=${ebay}`);
      expect(await held()).not.toEqual(before);
      await server.close();
    },
  );

  /** The whole round trip to the mock's consent page and back, for one account. */
  const signIn = async (server: ReturnType<typeof app>, id: string) => {
    const start = await server.inject({
      method: 'POST',
      url: `/api/connections/${id}/authorise`,
      headers: { ...asAdmin, origin: APP },
    });
    expect(start.statusCode, start.body).toBe(200);
    const agreed = await fetch(start.json<{ redirect_url: string }>().redirect_url, {
      redirect: 'manual',
    });
    const { pathname, search } = new URL(agreed.headers.get('location') ?? '');
    return () =>
      server.inject({ method: 'GET', url: `${pathname}${search}`, headers: browser(start) });
  };
  const another = async (name: string) => {
    const { rows } = await root.query<{ company_id: string }>(
      'SELECT company_id FROM app.channel_accounts WHERE id = $1',
      [ebay],
    );
    return tenancy.runWorkspace({ workspaceId: A }, (ctx) =>
      new ChannelAccountRepository(db.db).create(ctx, {
        companyId: rows[0]?.company_id ?? '',
        provider: 'ebay',
        displayName: name,
      }),
    );
  };
  const heldTokens = async (id: string) =>
    (await root.query('SELECT 1 FROM app.credentials WHERE channel_account_id = $1', [id])).rows
      .length;

  it('[EBAY-4] a disconnected eBay account is connected again by signing in on it; with no place left in the plan it is not, and nothing is stored', async () => {
    const server = app();
    const id = await another('eBay back again');
    const archived = () =>
      root.query('UPDATE app.channel_accounts SET archived_at = now() WHERE id = $1', [id]);
    await archived();
    firstCalls.length = 0;
    const back = await (await signIn(server, id))();
    expect(back.headers.location).toBe(`${APP}/connections?connected=${id}`);
    expect(firstCalls).toEqual([id]);
    const shown = await server.inject({
      method: 'GET',
      url: `/api/connections/${id}`,
      headers: asAdmin,
    });
    expect(shown.json()).toMatchObject({ status: 'active' });

    // TEN-10: its place was taken meanwhile.
    await archived();
    await root.query('DELETE FROM app.credentials WHERE channel_account_id = $1', [id]);
    await root.query(
      `UPDATE app.workspaces SET max_channel_accounts =
         (SELECT count(*) FROM app.channel_accounts WHERE workspace_id = $1 AND archived_at IS NULL)
        WHERE id = $1`,
      [A],
    );
    try {
      const full = await (await signIn(server, id))();
      expect(full.headers.location).toBe(`${APP}/connections?error=account_limit`);
    } finally {
      await root.query('UPDATE app.workspaces SET max_channel_accounts = NULL WHERE id = $1', [A]);
    }
    expect(await heldTokens(id)).toBe(0);
    expect(firstCalls).toEqual([id]);
    await server.close();
  });

  it('[EBAY-11] an account whose data is deleted while the seller is on eBay’s page is not connected by the return', async () => {
    const server = app();
    const id = await another('eBay deleted meanwhile');
    const finish = await signIn(server, id);
    await root.query('UPDATE app.channel_accounts SET archived_at = now() WHERE id = $1', [id]);
    await root.query(
      `INSERT INTO app.account_deletions
         (workspace_id, channel_account_id, company_id, deleted_at, deleted, kept)
       SELECT workspace_id, id, company_id, now(), '{}', '{}' FROM app.channel_accounts
        WHERE id = $1`,
      [id],
    );
    firstCalls.length = 0;
    expect((await finish()).headers.location).toBe(`${APP}/connections?error=state_invalid`);
    expect(await heldTokens(id)).toBe(0);
    expect(firstCalls).toEqual([]);
    await server.close();
  });

  it('[EBAY-1][INT-4] Connections says which account a refused shop already is, and only to a user who may see that account', async () => {
    const server = app();
    const id = await another('eBay twice');
    await root.query(
      `INSERT INTO app.ebay_accounts (workspace_id, channel_account_id, company_id, refused, refused_account_id)
       SELECT workspace_id, id, company_id, 'already_connected', $2 FROM app.channel_accounts WHERE id = $1`,
      [id, ebay],
    );
    const read = async () => {
      const res = await server.inject({
        method: 'GET',
        url: '/api/connections',
        headers: asAdmin,
      });
      return res
        .json<{ items: { id: string; ebay_sign_in: unknown }[] }>()
        .items.find((i) => i.id === id)?.ebay_sign_in;
    };
    expect(await read()).toEqual({ state: 'already_connected', account_id: ebay });
    // The other account is one of a company the reader has no scope for: the fact, not which one.
    const hidden = await tenancy.runWorkspace({ workspaceId: A }, (ctx) =>
      new CompanyRepository(db.db).create(ctx, {
        legalName: 'Hidden Ltd',
        tradingName: 'Hidden',
        registeredAddress: address,
      }),
    );
    const far = await tenancy.runWorkspace({ workspaceId: A }, (ctx) =>
      new ChannelAccountRepository(db.db).create(ctx, {
        companyId: hidden,
        provider: 'ebay',
        displayName: 'eBay hidden',
      }),
    );
    await root.query(
      'UPDATE app.ebay_accounts SET refused_account_id = $2 WHERE channel_account_id = $1',
      [id, far],
    );
    const { rows } = await root.query<{ company_id: string }>(
      'SELECT company_id FROM app.channel_accounts WHERE id = $1',
      [id],
    );
    const found = await tenancy.run(
      { workspaceId: A, companyIds: [rows[0]?.company_id ?? ''] },
      (ctx) =>
        new ConnectionRepository(db.db, { environment: 'mock' }).get(
          ctx,
          id,
          new Date('2026-11-21T12:00:00.000Z'),
        ),
    );
    expect(found?.ebaySignIn).toEqual({ state: 'already_connected', accountId: null });
    await server.close();
  });

  it('[INT-4] an API-key account is not connected through a provider sign-in', async () => {
    const server = app();
    const res = await server.inject({
      method: 'POST',
      url: `/api/connections/${evri}/authorise`,
      headers: { ...asAdmin, origin: APP },
    });
    expect(res.statusCode).toBe(409);
    await server.close();
  });

  it('[EBAY-11] an eBay account whose data was deleted is not connected again', async () => {
    const server = app();
    await root.query(
      `INSERT INTO app.account_deletions
         (workspace_id, channel_account_id, company_id, deleted_at, deleted, kept)
       SELECT workspace_id, id, company_id, now(), '{}', '{}' FROM app.channel_accounts
        WHERE id = $1`,
      [ebay],
    );
    try {
      const res = await server.inject({
        method: 'POST',
        url: `/api/connections/${ebay}/authorise`,
        headers: { ...asAdmin, origin: APP },
      });
      expect(res.statusCode).toBe(409);
      expect(res.headers['set-cookie']).toBeUndefined();
    } finally {
      await root.query('DELETE FROM app.account_deletions WHERE channel_account_id = $1', [ebay]);
    }
    await server.close();
  });

  it('[EBAY-1] without OmniBridge’s eBay keys, connecting says so before eBay’s page', async () => {
    const server = app();
    const states = 'SELECT count(*)::int AS n FROM app.oauth_states';
    const before = (await root.query(states)).rows;
    onTestFinished(() => {
      missing = undefined;
    });
    for (const key of ['ebay.client_id', 'ebay.client_secret']) {
      missing = key;
      const res = await server.inject({
        method: 'POST',
        url: `/api/connections/${ebay}/authorise`,
        headers: { ...asAdmin, origin: APP },
      });
      expect(res.statusCode, key).toBe(409);
      expect(res.json()).toMatchObject({
        code: 'not_set_up',
        detail: 'eBay is not set up yet. Ask OmniBridge support.',
      });
      expect(res.headers['set-cookie']).toBeUndefined();
    }
    expect((await root.query(states)).rows).toEqual(before);
    await server.close();
  });

  it('[INT-2] a return for an admin who left the workspace meanwhile stores nothing and says so', async () => {
    const server = app();
    const leaver = randomUUID();
    await tenancy.run({ workspaceId: A, companyIds: [], userId: leaver }, async (ctx) => {
      await new UserRepository(db.db).create(ctx, {
        id: leaver,
        email: `${leaver}@example.test`,
        name: 'Leaver',
      });
      await new MembershipRepository(db.db).add(ctx, { userId: leaver, role: 'admin' });
    });
    const start = await server.inject({
      method: 'POST',
      url: `/api/connections/${ebay}/authorise`,
      headers: {
        ...sessionHeaders({ workspaceId: A, userId: leaver, sessionId: 'session-leaver' }),
        origin: APP,
      },
    });
    const consent = start.json<{ redirect_url: string }>().redirect_url;
    const back = new URL(
      (await fetch(consent, { redirect: 'manual' })).headers.get('location') ?? '',
    );
    await root.query('DELETE FROM app.memberships WHERE workspace_id = $1 AND user_id = $2', [
      A,
      leaver,
    ]);
    const count = 'SELECT count(*)::int AS n FROM app.credentials';
    const before = (await root.query(count)).rows;
    const done = await server.inject({
      method: 'GET',
      url: `${back.pathname}${back.search}`,
      headers: browser(start),
    });
    expect(done.statusCode).toBe(303);
    expect(done.headers.location).toBe(`${APP}/connections?error=forbidden`);
    expect((await root.query(count)).rows).toEqual(before);
    await server.close();
  });
});
