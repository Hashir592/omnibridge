import { randomUUID } from 'node:crypto';
import { Notifier, type TenantContext } from '@omnibridge/core';
import { generateKekLine, parseKeyring, Secret } from '@omnibridge/crypto';
import {
  AccountCredentials,
  AdsAccountRepository,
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
import { ADS_UK_PROFILE, buildMockServer } from '@omnibridge/provider-mocks';
import { sessionHeaders, startRoleCluster, stubAuth, type RoleCluster } from '@omnibridge/testkit';
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { buildWebApp } from './app.ts';
import { createOAuthFlows } from './oauth-exchange.ts';

const APP = 'https://app.omnibridge.test';
const COOKIE = '__Host-ob_amazon_ads';
const lines: string[] = [];
const logger = createLogger({
  service: 'test',
  version: '0',
  destination: { write: (line: string) => lines.push(line) },
});
const checks = { dbMain: () => Promise.resolve(true), dbPii: () => Promise.resolve(true) };
const address = { line1: '1 Example Street', city: 'Testville', postcode: 'TE1 1ST' };
const T0 = new Date('2026-12-18T12:00:00.000Z');

/**
 * Connecting Amazon Ads (T-1901: ADS-2, AD-5): the same safe round trip as a seller account, with its
 * own state and cookie; then the admin picks the profiles.
 */
describe('connecting Amazon Ads (T-1901)', () => {
  let cluster: RoleCluster;
  let db: MainDbHandle;
  let root: pg.Pool;
  let tenancy: Tenancy;
  let ads: AdsAccountRepository;
  const mock = buildMockServer(createLogger({ service: 'mock', version: '0', level: 'silent' }));
  let mockUrl = '';
  let clock = T0;
  /** What was queued: the kind and the account or profile. */
  const queued: [string, string][] = [];
  let exchanges = 0;
  /** What happens while Amazon answers. */
  let onExchange = () => Promise.resolve();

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
    await root.query(`SELECT app.workspace_set_module($1, 'advertising', true)`, [workspaceId]);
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

  const build = () => {
    const flows = createOAuthFlows({
      mode: 'mock',
      mocksUrl: mockUrl,
      mocksPublicUrl: mockUrl,
      secrets: (name) => Promise.resolve(new Secret(`synthetic-${name}`)),
    });
    return buildWebApp({
      logger,
      version: '0',
      checks,
      tenancy,
      ...stubAuth(),
      modules: new WorkspaceRepository(db.db),
      connections: {
        connections: new ConnectionRepository(db.db, { environment: 'mock' }),
        oauth: {
          flows: {
            consent: (...args) => flows.consent(...args),
            exchange: async (...args) => {
              exchanges += 1;
              await onExchange();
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
        ads: {
          accounts: ads,
          channelAccounts: new ChannelAccountRepository(db.db),
          readProfiles: (_ctx: TenantContext, id: string) => {
            queued.push(['profiles', id]);
            return Promise.resolve();
          },
          readFigures: (_ctx: TenantContext, profile: { id: string }) => {
            queued.push(['figures', profile.id]);
            return Promise.resolve();
          },
        },
        logger,
        now: () => clock,
      },
    });
  };
  let server: ReturnType<typeof build>;

  const send = (
    who: Pick<Shop, 'headers'>,
    method: 'GET' | 'POST' | 'PUT',
    url: string,
    payload?: object,
  ) =>
    server.inject({
      method,
      url: `/api${url}`,
      headers: who.headers,
      ...(payload === undefined ? {} : { payload }),
    });
  const connect = (who: Shop, over: Record<string, unknown> = {}) =>
    send(who, 'POST', '/connections/amazon-ads', {
      company_id: who.companyId,
      display_name: 'Amazon Ads',
      ...over,
    });
  const started = (res: Awaited<ReturnType<typeof connect>>) => {
    expect(res.statusCode, res.body).toBe(200);
    const cookie = String(res.headers['set-cookie']).split(';')[0] ?? '';
    const consent = new URL(res.json<{ redirect_url: string }>().redirect_url);
    return { cookie, consent, state: consent.searchParams.get('state') ?? '' };
  };
  /** The seller agrees; answers the callback Amazon sends them to. */
  const agree = async (consent: URL) => {
    const res = await fetch(consent, { redirect: 'manual' });
    return new URL(res.headers.get('location') ?? '');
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
  const connected = async (who: Shop) => {
    const s = started(await connect(who));
    const where = at(await arrive(await agree(s.consent), s.cookie));
    expect(where).toMatch(/^connected=/);
    return where.slice('connected='.length);
  };
  const accountsOf = async (who: Shop) =>
    (
      await root.query<{ id: string }>(
        'SELECT id FROM app.channel_accounts WHERE workspace_id = $1 ORDER BY created_at',
        [who.workspaceId],
      )
    ).rows.map((r) => r.id);
  /** What the worker does with Amazon's list. */
  const list = (who: Shop, id: string, profiles: string[]) =>
    tenancy.runWorkspace({ workspaceId: who.workspaceId }, (c) =>
      ads.storeProfiles(
        c,
        { channelAccountId: id, companyId: who.companyId },
        profiles.map((profileId) => ({
          profileId,
          name: 'Mock Shop One',
          sellerId: null,
          advertiserAccountId: 'amzn1.ads-account.g.mock',
          canEdit: true,
        })),
        clock,
      ),
    );
  const put = (who: Shop, id: string, profiles: string[], deleteRemoved = false) =>
    send(who, 'PUT', `/connections/${id}/amazon-ads/profiles`, {
      profiles: profiles.map((p) => ({ amazon_profile_id: p, amazon_account_id: null })),
      delete_removed: deleteRemoved,
    });

  beforeAll(async () => {
    cluster = await startRoleCluster('db-main', 'omnibridge', ['ob_owner', 'ob_app']);
    await migrateMain(cluster.connection('ob_owner'));
    root = new pg.Pool({ connectionString: cluster.container.getConnectionUri(), max: 2 });
    db = createMainDb({ ...cluster.connection('ob_app'), max: 4 });
    tenancy = new Tenancy(db.db);
    ads = new AdsAccountRepository(db.db);
    mockUrl = await mock.listen({ host: '127.0.0.1', port: 0 });
    server = build();
  }, 300_000);

  beforeEach(async () => {
    clock = T0;
    queued.length = 0;
    onExchange = () => Promise.resolve();
    await root.query('UPDATE app.ads_profiles SET picked = false, amazon_account_id = NULL');
    [a, b] = [await shop('Alder'), await shop('Birch')];
  });

  afterAll(async () => {
    await server.close();
    await mock.close();
    await db.destroy();
    await root.end();
    await cluster.container.stop();
  });

  it('[ADS-2][INT-3] the consent round trip makes the account, stores the token encrypted and asks for the profiles', async () => {
    const s = started(await connect(a));
    expect(s.consent.searchParams.get('client_id')).toBe('synthetic-ads.client_id');
    expect(s.consent.searchParams.get('redirect_uri')).toBe(`${APP}/connect/amazon-ads/callback`);
    expect(s.consent.searchParams.get('scope')).toBe('advertising::campaign_management');
    expect(s.cookie).toBe(`${COOKIE}=${s.state}`);
    expect(await accountsOf(a)).toEqual([]);

    const back = await agree(s.consent);
    const res = await arrive(back, s.cookie);
    const id = at(res).slice('connected='.length);
    expect(await accountsOf(a)).toEqual([id]);
    expect(String(res.headers['set-cookie'])).toContain(`${COOKIE}=;`);
    expect(queued).toEqual([['profiles', id]]);
    const shown = await send(a, 'GET', `/connections/${id}/amazon-ads`);
    expect(shown.json()).toEqual({
      authorised_at: '2026-12-18T12:00:00.000Z',
      consent_ends_at: '2027-12-18T12:00:00.000Z',
      warn_at: '2027-11-18T12:00:00.000Z',
      deletion: null,
      profiles_state: 'reading',
      profiles: [],
    });
    const code = back.searchParams.get('code') ?? 'x';
    const { rows } = await root.query<{ kind: string; v: Buffer }>(
      'SELECT kind, encrypted_value AS v FROM app.credentials WHERE channel_account_id = $1',
      [id],
    );
    expect(rows.map((r) => r.kind)).toEqual(['ads.refresh_token']);
    expect(rows[0]?.v.includes(Buffer.from(code))).toBe(false);
    expect(lines.join('\n')).not.toContain(code);
    expect(lines.join('\n')).not.toContain(s.state);
  });

  it('[ADS-2] a missing, reused, expired or foreign state is refused: nothing is exchanged or stored', async () => {
    const refused = async (back: URL, cookie: string | undefined, error: string) => {
      const before = exchanges;
      expect(at(await arrive(back, cookie))).toBe(`error=${error}`);
      expect(exchanges).toBe(before);
    };
    const s = started(await connect(a));
    const back = await agree(s.consent);
    // Another browser holds another state, or none.
    await refused(back, undefined, 'state_invalid');
    await refused(back, started(await connect(b)).cookie, 'state_invalid');
    // The return of a seller account never takes an Ads state.
    expect(
      await tenancy.runWorkspace({ workspaceId: a.workspaceId }, (c) =>
        new OAuthStateRepository(db.db).takeNew(c, s.state, clock),
      ),
    ).toBeUndefined();
    const without = new URL(back);
    without.searchParams.delete('code');
    without.searchParams.set('error', 'access_denied');
    await refused(without, s.cookie, 'access_denied');
    // That used the state up.
    await refused(back, s.cookie, 'state_invalid');
    const late = started(await connect(a));
    const lateBack = await agree(late.consent);
    clock = new Date(T0.getTime() + 11 * 60_000);
    await refused(lateBack, late.cookie, 'state_invalid');
    expect(await accountsOf(a)).toEqual([]);
  });

  it('[AD-5][PLAT-2] the return from Amazon is turned away while the Advertising module is off: nothing is exchanged or stored', async () => {
    const module = (on: boolean) =>
      root.query(`SELECT app.workspace_set_module($1, 'advertising', $2)`, [a.workspaceId, on]);
    const id = await connected(a);
    const tokens = async () =>
      (
        await root.query<Record<string, unknown>>(
          'SELECT * FROM app.credentials WHERE workspace_id = $1',
          [a.workspaceId],
        )
      ).rows;
    const before = await tokens();
    // A new account, and a renewal: both were started while it was on.
    for (const start of [() => connect(a), () => send(a, 'POST', `/connections/${id}/authorise`)]) {
      const s = started(await start());
      const back = await agree(s.consent);
      await module(false);
      const made = exchanges;
      expect(at(await arrive(back, s.cookie))).toBe('error=module_off');
      expect(exchanges).toBe(made);
      await module(true);
      // The state is used up, whatever happened.
      expect(at(await arrive(back, s.cookie))).toBe('error=state_invalid');
    }
    // Switched off while Amazon answered: the exchange is made, and nothing of it is kept.
    const s = started(await connect(a));
    const back = await agree(s.consent);
    onExchange = async () => {
      await module(false);
    };
    expect(at(await arrive(back, s.cookie))).toBe('error=module_off');
    expect(await accountsOf(a)).toEqual([id]);
    expect(await tokens()).toEqual(before);
  });

  it('[ADS-2][PERM-4][TEN-1] only an admin connects, only under a company they see; one demoted on the way stores nothing', async () => {
    expect((await connect(a, { company_id: b.companyId })).statusCode).toBe(404);
    const s = started(await connect(a));
    const back = await agree(s.consent);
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
    const id = await connected(b);
    for (const [method, url, body] of [
      ['GET', `/connections/${id}/amazon-ads`, undefined],
      ['POST', `/connections/${id}/amazon-ads/profiles/refresh`, undefined],
    ] as const) {
      expect([url, (await send(a, method, url, body)).statusCode]).not.toEqual([url, 200]);
    }
  });

  it('[ADS-2] the admin picks the profiles: each new one is read at once, one left out needs a yes, one that is taken is refused', async () => {
    const id = await connected(a);
    await list(a, id, [ADS_UK_PROFILE, '77']);
    queued.length = 0;
    const picked = await put(a, id, [ADS_UK_PROFILE]);
    expect(picked.statusCode, picked.body).toBe(200);
    expect(
      picked.json<{ profiles: { amazon_profile_id: string; picked: boolean }[] }>().profiles,
    ).toMatchObject([
      { amazon_profile_id: ADS_UK_PROFILE, picked: true },
      { amazon_profile_id: '77', picked: false, freshness: null },
    ]);
    expect(queued).toMatchObject([['figures', expect.any(String)]]);
    expect((await put(a, id, [ADS_UK_PROFILE])).statusCode).toBe(200);
    expect(queued).toHaveLength(1);
    expect((await put(a, id, ['78'])).statusCode).toBe(404);
    const left = await put(a, id, ['77']);
    expect([left.statusCode, left.json<{ code: string }>().code]).toEqual([
      409,
      'confirmation_required',
    ]);
    const other = await connected(b);
    await list(b, other, [ADS_UK_PROFILE]);
    const taken = await put(b, other, [ADS_UK_PROFILE]);
    expect([taken.statusCode, taken.json<{ code: string }>().code]).toEqual([
      409,
      'already_connected',
    ]);
    // It says nothing about whose it is.
    expect(taken.body).not.toContain('Alder');
    expect((await put(a, id, ['77'], true)).statusCode).toBe(200);
    expect((await put(b, other, [ADS_UK_PROFILE])).statusCode).toBe(200);
  });

  it('[AD-5][DEL-1] authorising again renews the year and stops a lost consent’s clock; a disconnected account is connected anew', async () => {
    const id = await connected(a);
    const inA = <T>(fn: (c: TenantContext) => Promise<T>) =>
      tenancy.runWorkspace({ workspaceId: a.workspaceId }, fn);
    await inA((c) => ads.startDeletion(c, id, 'revoked', clock));
    const deletion = async () =>
      (await send(a, 'GET', `/connections/${id}/amazon-ads`)).json<{ deletion: unknown }>()
        .deletion;
    expect(await deletion()).toEqual({
      cause: 'revoked',
      started_at: '2026-12-18T12:00:00.000Z',
      delete_at: '2026-12-28T12:00:00.000Z',
      deleted_at: null,
    });
    clock = new Date('2026-12-20T09:00:00.000Z');
    const s = started(await send(a, 'POST', `/connections/${id}/authorise`));
    expect(at(await arrive(await agree(s.consent), s.cookie))).toBe(`connected=${id}`);
    expect(await deletion()).toBeNull();
    expect((await send(a, 'GET', `/connections/${id}/amazon-ads`)).json()).toMatchObject({
      authorised_at: '2026-12-20T09:00:00.000Z',
    });
    expect(await accountsOf(a)).toEqual([id]);

    await inA((c) => ads.startDeletion(c, id, 'disconnected', clock));
    const res = await send(a, 'POST', `/connections/${id}/authorise`);
    expect([res.statusCode, res.json<{ code: string }>().code]).toEqual([409, 'conflict']);
    expect(await connected(a)).not.toBe(id);
  });
});
