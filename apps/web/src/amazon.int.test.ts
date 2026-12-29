import { randomUUID } from 'node:crypto';
import { Notifier, type TenantContext } from '@omnibridge/core';
import { generateKekLine, parseKeyring, Secret } from '@omnibridge/crypto';
import {
  AccountCredentials,
  AmazonAccountRepository,
  AuditLog,
  ChannelAccountRepository,
  CompanyRepository,
  ConnectionRepository,
  createMainDb,
  CredentialRepository,
  MembershipRepository,
  migrateMain,
  NotificationRepository,
  OAuthStateRepository,
  Tenancy,
  UserRepository,
  WorkspaceRepository,
  type MainDbHandle,
} from '@omnibridge/db';
import { createLogger } from '@omnibridge/logger';
import { buildMockServer } from '@omnibridge/provider-mocks';
import { sessionHeaders, startRoleCluster, stubAuth, type RoleCluster } from '@omnibridge/testkit';
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it, onTestFinished } from 'vitest';
import { buildWebApp } from './app.ts';
import { createOAuthFlows } from './oauth-exchange.ts';

const APP = 'https://app.omnibridge.test';
const COOKIE = '__Host-ob_amazon';
const lines: string[] = [];
const logger = createLogger({
  service: 'test',
  version: '0',
  destination: { write: (line: string) => lines.push(line) },
});
const checks = { dbMain: () => Promise.resolve(true), dbPii: () => Promise.resolve(true) };
const address = { line1: '1 Example Street', city: 'Testville', postcode: 'TE1 1ST' };
/** A synthetic seller ID, a new one each time. */
const seller = () => `A1TEST${randomUUID().replaceAll('-', '').slice(0, 10).toUpperCase()}`;

/**
 * Connecting an Amazon seller (T-1801: AMZ-5 to AMZ-8, AMZ-2): the consent round trip is tied to the
 * browser that started it, the account is made only when the seller comes back, and one seller
 * belongs to one workspace.
 */
describe('connecting an Amazon seller (T-1801)', () => {
  let cluster: RoleCluster;
  let db: MainDbHandle;
  let root: pg.Pool;
  let tenancy: Tenancy;
  const mock = buildMockServer(createLogger({ service: 'mock', version: '0', level: 'silent' }));
  let mockUrl = '';
  let clock = new Date('2026-12-18T12:00:00.000Z');
  const firstCalls: string[] = [];
  let exchanges = 0;

  interface Shop {
    workspaceId: string;
    companyId: string;
    admin: string;
    headers: Record<string, string>;
  }
  let a: Shop;
  let b: Shop;

  const shop = async (name: string): Promise<Shop> => {
    const workspaceId = randomUUID();
    const admin = randomUUID();
    await tenancy.run({ workspaceId, companyIds: [], userId: admin }, async (ctx) => {
      await new WorkspaceRepository(db.db).create(ctx, { name });
      await new UserRepository(db.db).create(ctx, {
        id: admin,
        email: `${admin}@example.test`,
        name: 'Admin',
      });
      await new MembershipRepository(db.db).add(ctx, { userId: admin, role: 'admin' });
    });
    const companyId = await tenancy.runWorkspace({ workspaceId }, (ctx) =>
      new CompanyRepository(db.db).create(ctx, {
        legalName: `${name} Ltd`,
        tradingName: name,
        registeredAddress: address,
      }),
    );
    return {
      workspaceId,
      companyId,
      admin,
      headers: {
        ...sessionHeaders({ workspaceId, userId: admin, sessionId: `s-${admin}` }),
        origin: APP,
      },
    };
  };

  /** An app key no operator has saved yet. */
  let missing: string | undefined;
  const build = () => {
    const flows = createOAuthFlows({
      mode: 'mock',
      mocksUrl: mockUrl,
      mocksPublicUrl: mockUrl,
      secrets: (name) =>
        Promise.resolve(name === missing ? undefined : new Secret(`synthetic-${name}`)),
    });
    return buildWebApp({
      logger,
      version: '0',
      checks,
      tenancy,
      ...stubAuth(),
      connections: {
        connections: new ConnectionRepository(db.db, { environment: 'mock' }),
        oauth: {
          flows: {
            consent: (...args) => flows.consent(...args),
            exchange: (...args) => {
              exchanges += 1;
              return flows.exchange(...args);
            },
          },
          states: new OAuthStateRepository(db.db),
          credentials: new AccountCredentials(
            db.db,
            new CredentialRepository({
              keyring: parseKeyring('secrets', generateKekLine(1)),
              logger,
            }),
          ),
          tenancy,
          audit: new AuditLog(db.db),
          notifier: new Notifier({ store: new NotificationRepository(db.db) }),
          appOrigin: APP,
          ebay: {
            shops: { reopen: () => Promise.resolve(true) },
            firstCall: () => Promise.resolve(),
          },
        },
        amazon: {
          accounts: new AmazonAccountRepository(db.db),
          channelAccounts: new ChannelAccountRepository(db.db),
          firstCall: (_ctx: TenantContext, id: string) => {
            firstCalls.push(id);
            return Promise.resolve();
          },
        },
        logger,
        now: () => clock,
      },
    });
  };
  let server: ReturnType<typeof build>;

  const connect = (who: Shop, over: Record<string, unknown> = {}) =>
    server.inject({
      method: 'POST',
      url: '/api/connections/amazon',
      headers: who.headers,
      payload: { company_id: who.companyId, display_name: 'Amazon UK', ...over },
    });
  /** What the browser holds and where it is after Connect or Re-authorise. */
  const started = (res: Awaited<ReturnType<typeof connect>>) => {
    expect(res.statusCode, res.body).toBe(200);
    const set = String(res.headers['set-cookie']);
    const cookie = set.split(';')[0] ?? '';
    const consent = new URL(res.json<{ redirect_url: string }>().redirect_url);
    return { set, cookie, consent, state: consent.searchParams.get('state') ?? '' };
  };
  /** The seller agrees on the consent page as `id`; answers the callback Amazon sends them to. */
  const agree = async (consent: URL, id: string) => {
    const res = await fetch(consent, { redirect: 'manual' });
    const back = new URL(res.headers.get('location') ?? '');
    back.searchParams.set('selling_partner_id', id);
    return back;
  };
  const arrive = (back: URL, cookie?: string) =>
    server.inject({
      method: 'GET',
      url: `${back.pathname}${back.search}`,
      headers: cookie === undefined ? {} : { cookie },
    });
  const at = (res: Awaited<ReturnType<typeof arrive>>) => {
    expect(res.statusCode, res.body).toBe(303);
    return String(res.headers.location).replace(`${APP}/connections?`, '');
  };
  /** The whole round trip; answers the account ID. */
  const connected = async (who: Shop, id = seller()) => {
    const s = started(await connect(who));
    const where = at(await arrive(await agree(s.consent, id), s.cookie));
    expect(where).toMatch(/^connected=/);
    return where.slice('connected='.length);
  };
  const accountsOf = async (who: Shop) =>
    (
      await root.query<{ id: string }>(
        `SELECT id FROM app.channel_accounts WHERE workspace_id = $1 ORDER BY created_at`,
        [who.workspaceId],
      )
    ).rows.map((r) => r.id);
  const details = (who: Shop, id: string) =>
    server.inject({ method: 'GET', url: `/api/connections/${id}/amazon`, headers: who.headers });

  beforeAll(async () => {
    cluster = await startRoleCluster('db-main', 'omnibridge', ['ob_owner', 'ob_app']);
    await migrateMain(cluster.connection('ob_owner'));
    root = new pg.Pool({ connectionString: cluster.container.getConnectionUri(), max: 2 });
    db = createMainDb({ ...cluster.connection('ob_app'), max: 4 });
    tenancy = new Tenancy(db.db);
    mockUrl = await mock.listen({ host: '127.0.0.1', port: 0 });
    server = build();
  }, 300_000);

  beforeEach(async () => {
    clock = new Date('2026-12-18T12:00:00.000Z');
    [a, b] = [await shop('Alder'), await shop('Birch')];
  });

  afterAll(async () => {
    await server.close();
    await mock.close();
    await db.destroy();
    await root.end();
    await cluster.container.stop();
  });

  it('[AMZ-5][AMZ-6][INT-3] the consent round trip makes the account, stores the token encrypted and asks for the first call', async () => {
    const s = started(await connect(a));
    expect(s.consent.searchParams.get('version')).toBe('beta');
    // The app's own ID on the consent page, never the login client's.
    expect(s.consent.searchParams.get('application_id')).toBe('mock-amazon-application');
    expect(s.consent.searchParams.get('redirect_uri')).toBe(`${APP}/connect/amazon/callback`);
    // 256 random bits, tied to this browser for 10 minutes.
    expect(s.state.split('.')[1]).toHaveLength(43);
    expect(s.cookie).toBe(`${COOKIE}=${s.state}`);
    expect(s.set.split('; ').slice(1).sort()).toEqual([
      'HttpOnly',
      'Max-Age=600',
      'Path=/',
      'SameSite=Lax',
      'Secure',
    ]);
    // Giving up here leaves nothing behind.
    expect(await accountsOf(a)).toEqual([]);

    const id = seller();
    const back = await agree(s.consent, id);
    const res = await arrive(back, s.cookie);
    const accountId = at(res).slice('connected='.length);
    expect(await accountsOf(a)).toEqual([accountId]);
    expect(res.headers['referrer-policy']).toBe('no-referrer');
    expect(String(res.headers['set-cookie'])).toContain(`${COOKIE}=;`);
    expect(String(res.headers['set-cookie'])).toContain('Max-Age=0');
    expect(firstCalls).toContain(accountId);

    const list = await server.inject({
      method: 'GET',
      url: '/api/connections',
      headers: a.headers,
    });
    expect(list.json<{ items: unknown[] }>().items).toMatchObject([
      {
        id: accountId,
        provider: 'amazon',
        display_name: 'Amazon UK',
        company_id: a.companyId,
        status: 'active',
      },
    ]);
    const shown = await details(a, accountId);
    expect(shown.statusCode).toBe(200);
    expect(shown.json()).toEqual({
      selling_partner_id: id,
      authorised_at: '2026-12-18T12:00:00.000Z',
      reauthorise_by: '2027-11-13T12:00:00.000Z',
      previous_token_until: null,
      uk_confirmed_at: null,
      deletion: null,
    });
    const code = back.searchParams.get('spapi_oauth_code') ?? 'x';
    const { rows } = await root.query<{ kind: string; v: Buffer }>(
      `SELECT kind, encrypted_value AS v FROM app.credentials WHERE channel_account_id = $1`,
      [accountId],
    );
    expect(rows.map((r) => r.kind)).toEqual(['amazon.refresh_token']);
    expect(rows[0]?.v.includes(Buffer.from(code))).toBe(false);
    expect(lines.join('\n')).not.toContain(code);
    expect(lines.join('\n')).not.toContain(s.state);
    const audit = await root.query<{ action: string }>(
      `SELECT action FROM app.audit_events WHERE workspace_id = $1 AND entity_id = $2`,
      [a.workspaceId, accountId],
    );
    expect(audit.rows).toEqual([{ action: 'connection.added' }]);
    // FA-16: no stock write goes out before the account's first clean comparison.
    const held = await root.query<{ held: boolean }>(
      `SELECT stock_push_held_since IS NOT NULL AS held FROM app.channel_accounts WHERE id = $1`,
      [accountId],
    );
    expect(held.rows).toEqual([{ held: true }]);
  });

  it('[AMZ-2] without OmniBridge’s Amazon keys, connecting says so before Amazon’s page and takes no place', async () => {
    const states = 'SELECT count(*)::int AS n FROM app.amazon_connect_states';
    const before = (await root.query(states)).rows;
    onTestFinished(() => {
      missing = undefined;
    });
    for (const key of ['amazon.lwa_client_id', 'amazon.lwa_client_secret']) {
      missing = key;
      const res = await connect(a);
      expect(res.statusCode, key).toBe(409);
      expect(res.json()).toMatchObject({
        code: 'not_set_up',
        detail: 'Amazon is not set up yet. Ask OmniBridge support.',
      });
      expect(res.headers['set-cookie']).toBeUndefined();
    }
    expect((await root.query(states)).rows).toEqual(before);
  });

  it('[AMZ-6] a missing, reused, expired or foreign state is refused: nothing is exchanged or stored', async () => {
    const refused = async (back: URL, cookie: string | undefined, error: string) => {
      const before = exchanges;
      expect(at(await arrive(back, cookie))).toBe(`error=${error}`);
      expect(exchanges).toBe(before);
    };
    const s = started(await connect(a));
    const back = await agree(s.consent, seller());
    // Missing: Amazon's side sent them, or the state was cut off.
    const without = new URL(back);
    without.searchParams.delete('state');
    await refused(without, s.cookie, 'state_invalid');
    await refused(without, undefined, 'start_in_app');
    // Foreign: another browser, which never started this, and one that started its own.
    await refused(back, undefined, 'state_invalid');
    const other = started(await connect(b));
    await refused(back, other.cookie, 'state_invalid');
    const forged = `${a.workspaceId}.${'x'.repeat(43)}`;
    const made = new URL(back);
    made.searchParams.set('state', forged);
    await refused(made, `${COOKIE}=${forged}`, 'state_invalid');
    // Another workspace's ID on our own random part.
    const swapped = s.state.replace(a.workspaceId, b.workspaceId);
    made.searchParams.set('state', swapped);
    await refused(made, `${COOKIE}=${swapped}`, 'state_invalid');
    // Expired after 10 minutes.
    clock = new Date(clock.getTime() + 10 * 60_000 + 1);
    await refused(back, s.cookie, 'state_invalid');
    clock = new Date('2026-12-18T12:00:00.000Z');
    expect([...(await accountsOf(a)), ...(await accountsOf(b))]).toEqual([]);
    // Reused: it works once.
    expect(at(await arrive(back, s.cookie))).toMatch(/^connected=/);
    await refused(back, s.cookie, 'state_invalid');
    expect(await accountsOf(a)).toHaveLength(1);
  });

  it('[AMZ-6] the shared OAuth return and the other providers never take an Amazon state', async () => {
    const s = started(await connect(a));
    for (const url of [
      `/api/oauth/amazon/callback?state=${s.state}&spapi_oauth_code=abc`,
      `/connect/ebay/callback?state=${s.state}&code=abc`,
    ]) {
      const res = await server.inject({ method: 'GET', url, headers: { cookie: s.cookie } });
      expect(at(res), url).toBe('error=state_invalid');
    }
    // It is still good where it belongs.
    expect(at(await arrive(await agree(s.consent, seller()), s.cookie))).toMatch(/^connected=/);
  });

  it('[AMZ-6] a return with no code, or with no usable seller ID, stores nothing and spends the state', async () => {
    for (const [param, value] of [
      ['spapi_oauth_code', null],
      ['selling_partner_id', null],
      ['selling_partner_id', "A1' OR 1=1"],
    ] as const) {
      const s = started(await connect(a));
      const back = await agree(s.consent, seller());
      if (value === null) back.searchParams.delete(param);
      else back.searchParams.set(param, value);
      expect(at(await arrive(back, s.cookie))).toBe('error=access_denied');
      expect(at(await arrive(back, s.cookie))).toBe('error=state_invalid');
    }
    expect(await accountsOf(a)).toEqual([]);
  });

  it('[AMZ-7][TEN-1] a seller connected in one workspace is refused in another, which learns nothing about the first', async () => {
    const id = seller();
    const first = await connected(a, id);
    const s = started(await connect(b));
    const res = await arrive(await agree(s.consent, id), s.cookie);
    expect(at(res)).toBe('error=already_connected');
    expect(JSON.stringify(res.headers) + res.body).not.toContain(a.workspaceId);
    expect(JSON.stringify(res.headers) + res.body).not.toContain(first);
    // The whole return is undone: no account, no token, no audit entry, no first call.
    expect(await accountsOf(b)).toEqual([]);
    const left = await root.query(
      `SELECT 1 FROM app.credentials WHERE workspace_id = $1
       UNION ALL SELECT 1 FROM app.audit_events WHERE workspace_id = $1 AND action LIKE 'connection.%'`,
      [b.workspaceId],
    );
    expect(left.rows).toEqual([]);
    expect((await details(b, first)).statusCode).toBe(404);
    // The same answer inside the workspace that has it: Re-authorise is the way there.
    const again = started(await connect(a));
    expect(at(await arrive(await agree(again.consent, id), again.cookie))).toBe(
      'error=already_connected',
    );
    expect(await accountsOf(a)).toEqual([first]);
  });

  it('[AMZ-8][AMZ-13] re-authorising keeps the old token inactive for 7 days and stops a running deletion; another seller is refused', async () => {
    const id = seller();
    const account = await connected(a, id);
    await root.query(
      `UPDATE app.amazon_accounts SET deletion_cause = 'revoked', deletion_started_at = $2,
              checked_at = $2 WHERE channel_account_id = $1`,
      [account, clock],
    );
    // The watch told platform admins too (AMZ-12); the return clears it with the rest.
    await new Notifier({ store: new NotificationRepository(db.db) }).raisePlatform(null, {
      type: 'platform.amazon_reauth_needed',
      record: { kind: 'channel_account', id: account },
    });
    const platformNotice = async () =>
      (
        await root.query<{ open: boolean }>(
          `SELECT resolved_at IS NULL AS open FROM app.platform_notifications
            WHERE type = 'platform.amazon_reauth_needed' AND record_id = $1`,
          [account],
        )
      ).rows;
    expect(await platformNotice()).toEqual([{ open: true }]);
    const running = await details(a, account);
    expect(running.json()).toMatchObject({
      deletion: {
        cause: 'revoked',
        started_at: '2026-12-18T12:00:00.000Z',
        delete_at: '2026-12-28T12:00:00.000Z',
        deleted_at: null,
      },
    });
    const again = async () =>
      started(
        await server.inject({
          method: 'POST',
          url: `/api/connections/${account}/authorise`,
          headers: a.headers,
        }),
      );
    const token = async () =>
      (
        await root.query<{ active: string; kept: string }>(
          `SELECT count(*) FILTER (WHERE is_active) AS active,
                  count(*) FILTER (WHERE NOT is_active) AS kept
             FROM app.credentials WHERE channel_account_id = $1`,
          [account],
        )
      ).rows[0];
    const wrong = await again();
    expect(at(await arrive(await agree(wrong.consent, seller()), wrong.cookie))).toBe(
      'error=account_mismatch',
    );
    expect(await token()).toEqual({ active: '1', kept: '0' });
    expect((await details(a, account)).json()).toMatchObject({ deletion: { cause: 'revoked' } });

    const s = await again();
    expect(at(await arrive(await agree(s.consent, id), s.cookie))).toBe(`connected=${account}`);
    expect(await platformNotice()).toEqual([{ open: false }]);
    expect(await token()).toEqual({ active: '1', kept: '1' });
    const shown = (await details(a, account)).json<{
      deletion: unknown;
      previous_token_until: string;
    }>();
    expect(shown.deletion).toBeNull();
    const days = (Date.parse(shown.previous_token_until) - Date.now()) / 86_400_000;
    expect(days).toBeGreaterThan(6.9);
    expect(days).toBeLessThan(7.1);
    // The new token has to prove itself before anything syncs again.
    const { rows } = await root.query<{ checked_at: Date | null }>(
      `SELECT checked_at FROM app.amazon_accounts WHERE channel_account_id = $1`,
      [account],
    );
    expect(rows).toEqual([{ checked_at: null }]);
    expect(firstCalls.filter((c) => c === account)).toHaveLength(2);
    expect(await accountsOf(a)).toEqual([account]);
  });

  it('[AMZ-13] reconnecting a disconnected account brings it back; one whose data is gone starts new', async () => {
    const id = seller();
    const account = await connected(a, id);
    await root.query(`UPDATE app.channel_accounts SET archived_at = now() WHERE id = $1`, [
      account,
    ]);
    const authorise = () =>
      server.inject({
        method: 'POST',
        url: `/api/connections/${account}/authorise`,
        headers: a.headers,
      });
    const s = started(await authorise());
    expect(at(await arrive(await agree(s.consent, id), s.cookie))).toBe(`connected=${account}`);
    const back = await server.inject({
      method: 'GET',
      url: `/api/connections/${account}`,
      headers: a.headers,
    });
    expect(back.json()).toMatchObject({ status: 'active' });
    await root.query(
      `UPDATE app.amazon_accounts SET deletion_cause = 'disconnected', deletion_started_at = $2,
              deleted_at = $2, selling_partner_id = NULL WHERE channel_account_id = $1`,
      [account, clock],
    );
    expect((await authorise()).statusCode).toBe(409);
    // The seller ID is free again, for this workspace or any other.
    expect(await connected(b, id)).not.toBe(account);
  });

  it('[AMZ-5][AMZ-6] the login page goes back to Amazon with our state, only to Amazon, and only in the browser that started', async () => {
    const s = started(await connect(a));
    const login = (uri: string, cookie?: string) =>
      server.inject({
        method: 'GET',
        url: `/connect/amazon/login?${new URLSearchParams({
          amazon_callback_uri: uri,
          amazon_state: 'amazon-own-state',
          selling_partner_id: 'A1TESTSELLER01',
          version: 'beta',
        }).toString()}`,
        headers: cookie === undefined ? {} : { cookie },
      });
    const amazon = 'https://sellercentral.amazon.co.uk/apps/authorize/confirm/amzn1.sp.solution.x';
    const res = await login(amazon, s.cookie);
    expect(res.statusCode).toBe(303);
    expect(res.headers['referrer-policy']).toBe('no-referrer');
    const to = new URL(String(res.headers.location));
    expect(`${to.origin}${to.pathname}`).toBe(amazon);
    expect(Object.fromEntries(to.searchParams)).toEqual({
      amazon_state: 'amazon-own-state',
      state: s.state,
      redirect_uri: `${APP}/connect/amazon/callback`,
      version: 'beta',
    });
    expect(at(await login(amazon))).toBe('error=start_in_app');
    for (const bad of [
      'https://evil.example/apps/authorize/confirm/x',
      'https://sellercentral.amazon.co.uk.evil.example/apps/authorize/confirm/x',
      'https://sellercentral.amazon.co.uk@evil.example/apps/authorize/confirm/x',
      'http://sellercentral.amazon.co.uk/apps/authorize/confirm/x',
      'https://sellercentral.amazon.co.uk/other',
      'https://sellercentral.amazon.co.uk:8443/apps/authorize/confirm/x',
    ]) {
      expect(at(await login(bad, s.cookie)), bad).toBe('error=start_in_app');
    }
    // A page that answers an error sends no referrer either.
    const broken = await server.inject({ method: 'GET', url: '/connect/amazon/login' });
    expect(broken.headers['referrer-policy']).toBe('no-referrer');
  });

  it('[AMZ-6][PERM-4] only an admin connects, only under a company they see, and one demoted on the way stores nothing', async () => {
    expect((await connect(a, { company_id: b.companyId })).statusCode).toBe(404);
    const s = started(await connect(a));
    const back = await agree(s.consent, seller());
    // Another admin has to stay (PERM-7).
    const other = randomUUID();
    await tenancy.run(
      { workspaceId: a.workspaceId, companyIds: [], userId: other },
      async (ctx) => {
        await new UserRepository(db.db).create(ctx, {
          id: other,
          email: `${other}@example.test`,
          name: 'Second',
        });
        await new MembershipRepository(db.db).add(ctx, { userId: other, role: 'admin' });
      },
    );
    await root.query(`UPDATE app.memberships SET role = 'member' WHERE user_id = $1`, [a.admin]);
    expect(at(await arrive(back, s.cookie))).toBe('error=forbidden');
    expect(await accountsOf(a)).toEqual([]);
  });

  it('[TEN-10] a workspace at its account limit is told so on the way back, and stores nothing', async () => {
    const first = await connected(a);
    const s = started(await connect(a));
    await root.query(`UPDATE app.workspaces SET max_channel_accounts = 1 WHERE id = $1`, [
      a.workspaceId,
    ]);
    expect(at(await arrive(await agree(s.consent, seller()), s.cookie))).toBe(
      'error=account_limit',
    );
    expect(await accountsOf(a)).toEqual([first]);
  });

  it('[AMZ-2] a Connect under way takes one of the 25 places until it comes back or expires; starting again replaces the user’s own', async () => {
    const used = await tenancy.runWorkspace({ workspaceId: b.workspaceId }, (ctx) =>
      new AmazonAccountRepository(db.db).authorisationsUsed(ctx),
    );
    // Every other start of this file is long over; one place is left.
    await root.query(`UPDATE app.amazon_connect_states SET expires_at = created_at`);
    const states = new OAuthStateRepository(db.db);
    const start = (who: Shop, limit: number) =>
      tenancy.runWorkspace({ workspaceId: who.workspaceId }, (ctx) =>
        states.createForNew(
          ctx,
          { companyId: who.companyId, displayName: 'Amazon UK', userId: who.admin },
          clock,
          limit,
        ),
      );
    // Two sellers start at once on the last place: exactly one may go on.
    const both = await Promise.all([start(a, used + 1), start(b, used + 1)]);
    expect(both.filter((s) => s !== undefined)).toHaveLength(1);
    const [winner, loser] = both[0] === undefined ? [b, a] : [a, b];
    // The one under way may start again (its earlier start goes); the other still may not.
    const again = await start(winner, used + 1);
    expect(again).toBeDefined();
    expect(await start(loser, used + 1)).toBeUndefined();
    const first = both.find((s) => s !== undefined) ?? '';
    const take = (state: string) =>
      tenancy.runWorkspace({ workspaceId: winner.workspaceId }, (ctx) =>
        states.takeNew(ctx, state, clock),
      );
    expect(await take(first)).toBeUndefined();
    // Come back without an account made (the seller said no): the place is free again.
    expect(await take(again ?? '')).toBeDefined();
    expect(await start(loser, used + 1)).toBeDefined();
    // Or never come back: free once the 10 minutes are over.
    clock = new Date(clock.getTime() + 10 * 60_000);
    expect(await start(winner, used + 1)).toBeDefined();
  });

  it('[AMZ-2] with all 25 authorisations used, in any workspace, a new seller is refused before the consent page, and so is an account that gave its place up', async () => {
    const [holds, gaveUp] = [await connected(b), await connected(b)];
    await root.query(
      `UPDATE app.amazon_accounts SET selling_partner_id = NULL WHERE channel_account_id = $1`,
      [gaveUp],
    );
    const authorise = (account: string) =>
      server.inject({
        method: 'POST',
        url: `/api/connections/${account}/authorise`,
        headers: b.headers,
      });
    const used = async () =>
      tenancy.runWorkspace({ workspaceId: b.workspaceId }, (ctx) =>
        new AmazonAccountRepository(db.db).authorisationsUsed(ctx),
      );
    const missing = 25 - (await used());
    await root.query(
      `WITH made AS (
         INSERT INTO app.channel_accounts (id, workspace_id, company_id, provider, display_name)
         SELECT gen_random_uuid(), $1, $2, 'amazon', 'Filler ' || n FROM generate_series(1, $3) n
         RETURNING id)
       INSERT INTO app.amazon_accounts (workspace_id, channel_account_id, company_id,
                                        selling_partner_id, authorised_at, created_at)
       SELECT $1, id, $2, 'A1FILLER' || row_number() OVER (), now(), now() FROM made`,
      [a.workspaceId, a.companyId, missing],
    );
    expect(await used()).toBe(25);
    const res = await connect(b);
    expect(res.statusCode).toBe(409);
    expect(res.json()).toMatchObject({ code: 'amazon_auth_limit' });
    expect(res.headers['set-cookie']).toBeUndefined();
    const refused = await authorise(gaveUp);
    expect(refused.statusCode).toBe(409);
    expect(refused.json()).toMatchObject({ code: 'amazon_auth_limit' });
    // One that still has its place takes no new one.
    expect((await authorise(holds)).statusCode).toBe(200);
    await root.query(
      `UPDATE app.amazon_accounts SET selling_partner_id = NULL WHERE selling_partner_id LIKE 'A1FILLER%'`,
    );
    expect((await authorise(gaveUp)).statusCode).toBe(200);
  });
});
