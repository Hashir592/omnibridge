import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { TABS } from '@omnibridge/contract';
import { generateKekLine, parseKeyring, Secret } from '@omnibridge/crypto';
import {
  AccessReviewRepository,
  AmazonAppCount,
  AppSecretStore,
  AuditLog,
  AuthStore,
  ChannelAccountRepository,
  CompanyRepository,
  createMainDb,
  CredentialRepository,
  InviteRepository,
  issuePasswordReset,
  MemberAccessRepository,
  MembershipRepository,
  migrateMain,
  PlatformConsole,
  Tenancy,
  UserRepository,
  withTenantTransaction,
  WorkspaceRepository,
  type MainDbHandle,
} from '@omnibridge/db';
import { createLogger } from '@omnibridge/logger';
import { scanTextForMarkers, startRoleCluster, type RoleCluster } from '@omnibridge/testkit';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildWebApp } from './app.ts';
import { parseIpAllowlist } from './auth/ip-allowlist.ts';
import { HashGate, Passwords } from './auth/passwords.ts';
import { PlatformKeys, totpAad } from './auth/platform-keys.ts';
import { AuthService, type AuthNotifier, type AuthServiceOptions } from './auth/service.ts';
import { newTotpSecret, recoveryCodeHmac, totpCode, totpStep } from './auth/totp.ts';

const logger = createLogger({ service: 'test', version: '0', destination: { write: () => 0 } });
const checks = { dbMain: () => Promise.resolve(true), dbPii: () => Promise.resolve(true) };
const ORIGIN = 'https://app.omnibridge.test';
const TERMS = '2026-11-15';
const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const address = { line1: '1 Example Street', city: 'Testville', postcode: 'TE1 1ST' };
const PASSWORD = 'tangerine harbour lantern 47';
const CONSOLE_NETWORK = '192.0.2.0/24';

type Server = ReturnType<typeof buildWebApp>;

/** A browser: keeps cookies, sends the Origin and echoes the CSRF cookie (what the SPA does). */
class Browser {
  readonly cookies = new Map<string, string>();
  readonly server: Server;
  readonly ip: string;

  constructor(server: Server, ip = '192.0.2.10') {
    this.server = server;
    this.ip = ip;
  }

  async send(
    method: 'GET' | 'POST' | 'PUT' | 'DELETE',
    url: string,
    payload?: object,
    opts: { csrf?: string | null; origin?: string | null; headers?: Record<string, string> } = {},
  ) {
    const csrf = opts.csrf === undefined ? this.cookies.get('__Host-ob_csrf') : opts.csrf;
    const origin = opts.origin === undefined ? ORIGIN : opts.origin;
    const res = await this.server.inject({
      method,
      url,
      remoteAddress: this.ip,
      headers: {
        ...(this.cookies.size === 0
          ? {}
          : { cookie: [...this.cookies].map(([k, v]) => `${k}=${v}`).join('; ') }),
        ...(origin === null ? {} : { origin }),
        ...(csrf == null ? {} : { 'x-csrf-token': csrf }),
        ...(payload === undefined ? {} : { 'content-type': 'application/json' }),
        ...opts.headers,
      },
      ...(payload === undefined ? {} : { payload: JSON.stringify(payload) }),
    });
    const set = res.headers['set-cookie'];
    for (const line of Array.isArray(set) ? set : set === undefined ? [] : [set]) {
      const [pair = ''] = line.split(';');
      const at = pair.indexOf('=');
      const name = pair.slice(0, at);
      const value = pair.slice(at + 1);
      if (/Max-Age=0/i.test(line) || value === '') this.cookies.delete(name);
      else this.cookies.set(name, value);
    }
    return res;
  }

  async start() {
    await this.send('GET', '/api/auth/csrf');
    return this;
  }

  signIn(email: string, password: string) {
    return this.send('POST', '/api/auth/sign-in', { email, password });
  }
}

describe('passwords, MFA, lockout and sessions (USR-2 to USR-7, SEC-1, AT-3)', () => {
  let cluster: RoleCluster;
  let main: MainDbHandle;
  let owner: pg.Pool;
  let store: AuthStore;
  let tenancy: Tenancy;
  let passwords: Passwords;
  let platformKeys: PlatformKeys;
  let clock = new Date('2026-10-21T09:00:00.000Z');
  const hmacKey = Buffer.alloc(32, 9);
  const keyring = parseKeyring('secrets', generateKekLine(1));
  const notified = {
    locked: [] as Parameters<AuthNotifier['locked']>[0][],
    reset: [] as Parameters<AuthNotifier['passwordReset']>[0][],
  };
  const A = randomUUID();
  const B = randomUUID();
  const companyA = { id: '' };

  const later = (ms: number) => {
    clock = new Date(clock.getTime() + ms);
  };

  const serviceOptions = (gate?: HashGate): AuthServiceOptions => ({
    store,
    passwords: gate === undefined ? passwords : new Passwords(gate),
    platformKeys,
    tenancy,
    companies: new CompanyRepository(main.db),
    accounts: new ChannelAccountRepository(main.db),
    audit: new AuditLog(main.db),
    notifier: {
      locked: (input) => {
        notified.locked.push(input);
        return Promise.resolve();
      },
      passwordReset: (input) => {
        notified.reset.push(input);
        return Promise.resolve();
      },
      invite: () => Promise.resolve(),
    },
    logger,
    hmacKey,
    origins: [ORIGIN],
    termsVersion: TERMS,
    now: () => clock,
    // PLAT-1: the test browsers sign in from 192.0.2.0/24; anything else is outside.
    platformAllowlist: parseIpAllowlist(CONSOLE_NETWORK),
    incidentBanner: () => new PlatformConsole(main.db).incidentBanner(),
  });
  const service = (gate?: HashGate) => new AuthService(serviceOptions(gate));
  /** Jobs the console queued (the archive's workspace.close). */
  const consoleJobs: { type: string; workspaceId: string; key: string }[] = [];

  const app = (auth = service(), trustedProxies?: string, log = logger) =>
    buildWebApp({
      ...(trustedProxies === undefined ? {} : { trustedProxies }),
      logger: log,
      version: '0',
      checks,
      tenancy,
      directory: {
        workspaces: new WorkspaceRepository(main.db),
        companies: new CompanyRepository(main.db),
      },
      audit: new AuditLog(main.db),
      auth,
      people: {
        members: new MemberAccessRepository(main.db),
        invites: new InviteRepository(main.db),
        reviews: new AccessReviewRepository(main.db),
        console: new PlatformConsole(main.db),
        workspaces: new WorkspaceRepository(main.db),
        store,
        notifier: { invite: () => Promise.resolve() },
        audit: new AuditLog(main.db),
        notices: { resolve: () => Promise.resolve(false) },
        tenancy,
      },
      platform: {
        console: new PlatformConsole(main.db),
        secrets: new AppSecretStore(main.db, platformKeys),
        amazonApp: {
          count: new AmazonAppCount(main.db),
          secrets: new AppSecretStore(main.db, platformKeys),
        },
        queue: {
          send: (def, input) => {
            consoleJobs.push({
              type: def.type,
              workspaceId: input.ctx.workspaceId,
              key: input.idempotencyKey,
            });
            return Promise.resolve({ id: randomUUID(), created: true });
          },
        },
        audit: new AuditLog(main.db),
        tenancy,
        checks,
        version: '0',
        logger: log,
        now: () => clock,
      },
    });

  /** An invite to workspace A with a token the test holds, as the worker would mail it. */
  async function inviteLink(email: string, role: 'admin' | 'member' = 'member') {
    const raw = randomBytes(32).toString('base64url');
    await tenancy.runWorkspace({ workspaceId: A }, async (ctx) => {
      const repo = new InviteRepository(main.db);
      const created = await repo.create(ctx, { email, role, tabs: [], companyIds: [] }, clock);
      await repo.setToken(ctx, created.id, createHash('sha256').update(raw).digest());
    });
    return raw;
  }

  /** The user-level auth events of a user (ADR-052), read as the owner. */
  const authEvents = async (userId: string) =>
    (
      await owner.query<{ action: string; ip: string }>(
        'SELECT action, host(ip) AS ip FROM app.auth_events WHERE user_id = $1 ORDER BY id',
        [userId],
      )
    ).rows;

  /** As the container's superuser: what platform tooling does (forced RLS binds ob_owner). */
  async function asRoot(text: string, values: unknown[]): Promise<number> {
    const root = new pg.Client({ connectionString: cluster.container.getConnectionUri() });
    await root.connect();
    try {
      return (await root.query(text, values)).rowCount ?? 0;
    } finally {
      await root.end();
    }
  }

  /** Rows read as the container's superuser (owner-only platform tables). */
  async function asRootRows<T>(text: string, values: unknown[]): Promise<T[]> {
    const root = new pg.Client({ connectionString: cluster.container.getConnectionUri() });
    await root.connect();
    try {
      return (await root.query(text, values)).rows as T[];
    } finally {
      await root.end();
    }
  }

  /** Switches a workspace module as platform tooling would (the seed, the console). */
  const setModule = async (workspaceId: string, on: boolean) => {
    const n = await asRoot(
      `UPDATE app.workspaces
          SET modules = modules || jsonb_build_object('website_connector', $2::boolean)
        WHERE id = $1`,
      [workspaceId, on],
    );
    expect(n).toBe(1);
  };

  /** A user with a password and, unless `mfa` is false, a confirmed TOTP secret. */
  async function makeUser(
    opts: {
      workspaces?: readonly string[];
      mfa?: boolean;
      name?: string;
      passwordAgeMs?: number;
      /** False: the current terms are not accepted yet (WWW-7). */
      terms?: boolean;
    } = {},
  ) {
    const id = randomUUID();
    const email = `u${id.slice(0, 8)}@example.test`;
    const name = opts.name ?? 'Robin Tester';
    const workspaces = opts.workspaces ?? [A];
    for (const [i, ws] of workspaces.entries()) {
      await tenancy.run({ workspaceId: ws, companyIds: [], userId: id }, async (ctx) => {
        if (i === 0) await new UserRepository(main.db).create(ctx, { id, email, name });
        await new MembershipRepository(main.db).add(ctx, { userId: id, role: 'admin' });
      });
    }
    const setAt = new Date(clock.getTime() - (opts.passwordAgeMs ?? 2 * DAY));
    await store.setPassword(id, await passwords.hash(PASSWORD), setAt);
    const secret = newTotpSecret();
    const recovery = ['AAAA-BBBB-CCCC-DDDD'];
    if (opts.mfa !== false) {
      const key = await platformKeys.current();
      await store.setPendingTotp(id, key.encrypt(secret, totpAad(id)), key.version);
      const hmacs = Array.from({ length: 10 }, (_, k) =>
        recoveryCodeHmac(
          hmacKey,
          id,
          k === 0 ? (recovery[0] ?? '') : `ZZZZ-ZZZZ-ZZZZ-ZZ${'ABCDEFGHIJ'.charAt(k)}A`,
        ),
      );
      await store.confirmTotp(id, totpStep(clock) - 10, hmacs, clock);
    }
    if (opts.terms !== false) await store.acceptTerms(id, TERMS, clock, '192.0.2.1');
    return { id, email, name, secret, recovery: recovery[0] ?? '' };
  }

  const code = (secret: Buffer) => totpCode(secret, totpStep(clock));

  /** Password and TOTP: a full sign-in. */
  async function signedIn(server: Server, user: { email: string; secret: Buffer }) {
    const b = await new Browser(server).start();
    expect((await b.signIn(user.email, PASSWORD)).statusCode).toBe(200);
    later(30_000); // a fresh TOTP step every time
    const v = await b.send('POST', '/api/auth/mfa/verify', { code: code(user.secret) });
    expect(v.statusCode).toBe(200);
    return { b, next: v.json<{ next: string }>().next };
  }

  beforeAll(async () => {
    cluster = await startRoleCluster('db-main', 'omnibridge', ['ob_owner', 'ob_app']);
    await migrateMain(cluster.connection('ob_owner'));
    main = createMainDb({ ...cluster.connection('ob_app'), max: 8 });
    owner = new pg.Pool({ ...cluster.connection('ob_owner'), max: 2 });
    store = new AuthStore(main.db);
    tenancy = new Tenancy(main.db);
    passwords = new Passwords();
    platformKeys = new PlatformKeys(store, keyring);
    for (const [ws, name] of [
      [A, 'Workspace A'],
      [B, 'Workspace B'],
    ] as const) {
      await tenancy.run({ workspaceId: ws, companyIds: [] }, (ctx) =>
        new WorkspaceRepository(main.db).create(ctx, { name }),
      );
    }
    companyA.id = await tenancy.runWorkspace({ workspaceId: A }, (ctx) =>
      new CompanyRepository(main.db).create(ctx, {
        legalName: 'A Ltd',
        tradingName: 'A',
        registeredAddress: address,
      }),
    );
  });

  afterAll(async () => {
    await owner.end();
    await main.destroy();
    await cluster.container.stop();
  });

  it('[USR-4][AT-3] no workspace route is reachable before MFA is set up and verified', async () => {
    const server = app();
    // MFA set up: the password alone opens nothing but the MFA routes.
    const user = await makeUser();
    const b = await new Browser(server).start();
    const first = await b.signIn(user.email, PASSWORD);
    expect(first.json()).toEqual({ next: 'mfa_code' });
    expect(first.headers['cache-control']).toBe('no-store');
    for (const url of ['/api/companies', '/api/auth/workspaces', '/api/audit-events']) {
      expect({ url, status: (await b.send('GET', url)).statusCode }).toEqual({ url, status: 401 });
    }
    later(30_000);
    const wrong = await b.send('POST', '/api/auth/mfa/verify', { code: '000000' });
    expect(wrong.statusCode).toBe(401);
    const ok = await b.send('POST', '/api/auth/mfa/verify', { code: code(user.secret) });
    expect(ok.json()).toEqual({ next: 'app' });
    expect((await b.send('GET', '/api/companies')).statusCode).toBe(200);
    // The same code cannot be used twice (no replay).
    const again = await new Browser(server).start();
    await again.signIn(user.email, PASSWORD);
    expect(
      (await again.send('POST', '/api/auth/mfa/verify', { code: code(user.secret) })).statusCode,
    ).toBe(401);

    // MFA not set up: sign-in leads to enrolment, and still nothing else opens.
    const fresh = await makeUser({ mfa: false });
    const c = await new Browser(server).start();
    expect((await c.signIn(fresh.email, PASSWORD)).json()).toEqual({ next: 'mfa_setup' });
    expect((await c.send('GET', '/api/companies')).statusCode).toBe(401);
    expect((await c.send('POST', '/api/auth/mfa/verify', { code: '123456' })).statusCode).toBe(403);
    const enrol = await c.send('POST', '/api/auth/mfa/enrolment');
    expect(enrol.statusCode).toBe(200);
    expect(enrol.headers['cache-control']).toBe('no-store');
    const view = enrol.json<{ secret: string; label: string; qr: string[] }>();
    expect(view.label).toMatch(/^OmniBridge \(u\*\*\*@example\.test\)$/);
    expect(view.qr.length).toBeGreaterThan(20);
    const secret = Buffer.from(base32Decode(view.secret.replaceAll(' ', '')));
    later(30_000);
    const confirm = await c.send('POST', '/api/auth/mfa/enrolment/confirm', { code: code(secret) });
    expect(confirm.statusCode).toBe(200);
    const { recoveryCodes } = confirm.json<{ recoveryCodes: string[] }>();
    expect(recoveryCodes).toHaveLength(10);
    for (const r of recoveryCodes) expect(r).toMatch(/^[A-Z2-7]{4}(-[A-Z2-7]{4}){3}$/);
    expect((await c.send('GET', '/api/companies')).statusCode).toBe(200);
    // Enrolment cannot be restarted once confirmed.
    const d = await new Browser(server).start();
    await d.signIn(fresh.email, PASSWORD);
    expect((await d.send('POST', '/api/auth/mfa/enrolment')).statusCode).toBe(403);
    await server.close();
  });

  it('[USR-4] a recovery code signs in once and says how many are left', async () => {
    const server = app();
    const user = await makeUser();
    const b = await new Browser(server).start();
    await b.signIn(user.email, PASSWORD);
    const used = await b.send('POST', '/api/auth/mfa/recovery', {
      code: user.recovery.toLowerCase(),
    });
    expect(used.json()).toEqual({ next: 'app', recoveryCodesLeft: 9 });
    const c = await new Browser(server).start();
    await c.signIn(user.email, PASSWORD);
    expect(
      (await c.send('POST', '/api/auth/mfa/recovery', { code: user.recovery })).statusCode,
    ).toBe(401);
    await server.close();
  });

  it('[USR-5][AT-3] 10 failures lock for 15 minutes and notify', async () => {
    const server = app();
    const user = await makeUser();
    const b = await new Browser(server, '192.0.2.21').start();
    const before = notified.locked.length;
    for (let i = 1; i <= 9; i += 1) {
      later(31_000); // past the per-address delay, well inside 15 minutes
      expect((await b.signIn(user.email, `wrong password ${String(i)}`)).statusCode).toBe(401);
    }
    later(31_000);
    const tenth = await b.signIn(user.email, 'wrong password 10');
    expect(tenth.statusCode).toBe(429);
    expect(tenth.json()).toMatchObject({ code: 'rate_limited' });
    expect(Number(tenth.headers['retry-after'])).toBe(15 * 60);
    // The right password does not open it during the lock.
    later(14 * MIN);
    expect((await b.signIn(user.email, PASSWORD)).statusCode).toBe(429);
    // The user and the workspace admins are told, once (the worker sends the mail).
    const told = notified.locked.slice(before);
    expect(told.map((n) => ({ userId: n.userId, workspaceIds: n.workspaceIds }))).toEqual([
      { userId: user.id, workspaceIds: [A] },
    ]);
    expect(told[0]?.lockedUntil.getTime()).toBe(clock.getTime() + MIN);
    // Failures are kept per person, never in a workspace's audit log (ADR-052).
    const events = await authEvents(user.id);
    expect(events.map((e) => e.action)).toContain('auth.locked');
    expect(events.filter((e) => e.action === 'auth.login_failed')).toHaveLength(10);
    const inWorkspace = await tenancy.run({ workspaceId: A, companyIds: [] }, (ctx) =>
      new AuditLog(main.db).list(ctx, { userId: user.id }, { limit: 50 }),
    );
    expect(inWorkspace.items.map((e) => e.action)).not.toContain('auth.login_failed');
    // 15 minutes after the 10th failure it opens again.
    later(MIN);
    expect((await b.signIn(user.email, PASSWORD)).statusCode).toBe(200);
    await server.close();
  });

  it('[USR-5] an unknown email locks exactly like a real one and its plaintext is never stored', async () => {
    const server = app();
    const real = await makeUser();
    const unknown = `nobody-${randomUUID().slice(0, 8)}@example.test`;
    const answers: { status: number; body: unknown; retry: unknown }[][] = [[], []];
    const before = notified.locked.length;
    for (const [k, email] of [real.email, unknown].entries()) {
      const b = await new Browser(server, `192.0.2.${String(30 + k)}`).start();
      for (let i = 1; i <= 10; i += 1) {
        later(31_000);
        const res = await b.signIn(email, 'not the password');
        answers[k]?.push({
          status: res.statusCode,
          body: { ...res.json<object>(), request_id: undefined },
          retry: res.headers['retry-after'],
        });
      }
    }
    // Same statuses, same bodies, same Retry-After: the lock says nothing about the email.
    expect(answers[1]).toEqual(answers[0]);
    expect(answers[1]?.at(-1)).toMatchObject({ status: 429, retry: String(15 * 60) });
    // Only the real account's lock is reported.
    expect(notified.locked.slice(before).map((n) => n.userId)).toEqual([real.id]);
    // The unknown email is in no auth table and no queued job, in any form.
    for (const table of ['login_counters', 'ip_counters', 'sessions', 'password_resets']) {
      const { rows } = await owner.query<{ n: string }>(
        `SELECT count(*) AS n FROM app.${table} t WHERE t::text ILIKE $1 OR t::text ILIKE $2`,
        [`%${unknown}%`, `%${Buffer.from(unknown).toString('hex')}%`],
      );
      expect({ table, n: rows[0]?.n }).toEqual({ table, n: '0' });
    }
    const { rows: jobs } = await owner.query<{ n: string }>(
      `SELECT count(*) AS n FROM pgboss.job WHERE data::text ILIKE $1`,
      [`%${unknown}%`],
    );
    expect(jobs[0]?.n).toBe('0');
    await server.close();
  });

  it('[USR-5] a lock set by attempts running at the same time beats a right password', async () => {
    const user = await makeUser();
    const key = service().emailKey(user.email);
    // While this sign-in hashes, ten other attempts fail and lock the email.
    class RacingPasswords extends Passwords {
      override async check(stored: string | undefined, password: string): Promise<boolean> {
        for (let i = 0; i < 10; i += 1) await store.recordFailure(key, '198.51.100.250', clock);
        return super.check(stored, password);
      }
    }
    const racing = new AuthService({
      store,
      passwords: new RacingPasswords(),
      platformKeys,
      tenancy,
      companies: new CompanyRepository(main.db),
      accounts: new ChannelAccountRepository(main.db),
      audit: new AuditLog(main.db),
      notifier: {
        locked: () => Promise.resolve(),
        passwordReset: () => Promise.resolve(),
        invite: () => Promise.resolve(),
      },
      logger,
      hmacKey,
      origins: [ORIGIN],
      termsVersion: TERMS,
      now: () => clock,
    });
    const server = app(racing);
    const b = await new Browser(server, '192.0.2.60').start();
    const res = await b.signIn(user.email, PASSWORD);
    expect(res.statusCode).toBe(429);
    expect(b.cookies.has('__Host-ob_session')).toBe(false);
    await server.close();
  });

  it('[USR-5] the client address comes through the private-network edge, never from a public peer', async () => {
    const server = app(service(), 'uniquelocal');
    const user = await makeUser();
    const viaEdge = await new Browser(server, '172.18.0.4').start();
    later(31_000);
    await viaEdge.send(
      'POST',
      '/api/auth/sign-in',
      { email: user.email, password: 'wrong one' },
      { headers: { 'x-forwarded-for': '203.0.113.99' } },
    );
    const direct = await new Browser(server, '198.51.100.77').start();
    later(31_000);
    await direct.send(
      'POST',
      '/api/auth/sign-in',
      { email: user.email, password: 'wrong two' },
      { headers: { 'x-forwarded-for': '203.0.113.98' } },
    );
    const events = (await authEvents(user.id)).filter((e) => e.action === 'auth.login_failed');
    expect(events.map((e) => e.ip).sort()).toEqual(['198.51.100.77', '203.0.113.99']);
    await server.close();
  });

  it('[USR-5] one address that keeps failing waits, with Retry-After', async () => {
    const server = app();
    const b = await new Browser(server, '192.0.2.40').start();
    for (let i = 0; i < 4; i += 1) {
      expect((await b.signIn(`x${String(i)}@example.test`, 'nope nope nope')).statusCode).toBe(401);
    }
    const slowed = await b.signIn('another@example.test', 'nope nope nope');
    expect(slowed.statusCode).toBe(429);
    expect(Number(slowed.headers['retry-after'])).toBeGreaterThanOrEqual(1);
    later(31_000);
    expect((await b.signIn('another@example.test', 'nope nope nope')).statusCode).toBe(401);
    await server.close();
  });

  it('[USR-3] rejects breached, short, name-containing and reused passwords', async () => {
    const server = app();
    const user = await makeUser({ name: 'Morgan Quayle' });
    const { b } = await signedIn(server, user);
    const change = (password: string, currentPassword = PASSWORD) =>
      b.send('POST', '/api/auth/password/change', { currentPassword, password });
    const rules = async (password: string) => {
      const res = await change(password);
      expect(res.statusCode).toBe(422);
      return res
        .json<{ code: string; errors: { path: string; message: string }[] }>()
        .errors.map((e) => `${e.path}:${e.message}`);
    };
    expect(await rules('short')).toContain('password:length');
    expect(await rules('Password123!')).toEqual(['password:breached']);
    expect(await rules('iloveyou2026!')).toEqual(['password:breached']);
    expect(await rules('quayle forever and ever')).toEqual(['password:personal']);
    expect(await rules(`${user.email.split('@')[0] ?? ''} is my login`)).toEqual([
      'password:personal',
    ]);
    expect(await rules(PASSWORD)).toEqual(['password:history']);
    expect((await change('a much better passphrase', 'wrong current')).json()).toMatchObject({
      errors: [{ path: 'currentPassword' }],
    });
    // A good one is accepted; every session then ends.
    expect((await change('copper meadow violin 83')).statusCode).toBe(204);
    expect((await b.send('GET', '/api/companies')).statusCode).toBe(401);
    // Minimum age: not again within a day.
    const again = await signedIn(server, { email: user.email, secret: user.secret }).catch(
      () => undefined,
    );
    expect(again).toBeUndefined(); // the old password no longer works
    const c = await new Browser(server).start();
    expect((await c.signIn(user.email, 'copper meadow violin 83')).statusCode).toBe(200);
    later(30_000);
    await c.send('POST', '/api/auth/mfa/verify', { code: code(user.secret) });
    const tooSoon = await c.send('POST', '/api/auth/password/change', {
      currentPassword: 'copper meadow violin 83',
      password: 'another fine passphrase 11',
    });
    expect(tooSoon.json<{ errors: { message: string }[] }>().errors.map((e) => e.message)).toEqual([
      'min_age',
    ]);
    await server.close();
  });

  it('[USR-5][USR-3] a wrong current password counts toward the same lock as sign-in', async () => {
    const server = app();
    const signIn = async (user: { email: string; secret: Buffer }, ip: string) => {
      const b = await new Browser(server, ip).start();
      expect((await b.signIn(user.email, PASSWORD)).statusCode).toBe(200);
      later(30_000);
      expect(
        (await b.send('POST', '/api/auth/mfa/verify', { code: code(user.secret) })).statusCode,
      ).toBe(200);
      return b;
    };
    const change = (b: Browser, currentPassword: string) =>
      b.send('POST', '/api/auth/password/change', {
        currentPassword,
        password: 'harbour lantern quartz 52',
      });

    // 10 wrong current passwords lock the email; the 10th answers 429 with Retry-After.
    const one = await makeUser();
    const b1 = await signIn(one, '192.0.2.61');
    for (let i = 1; i <= 9; i += 1) {
      later(31_000); // past the per-address delay
      expect((await change(b1, `wrong current ${String(i)}`)).statusCode).toBe(422);
    }
    later(31_000);
    const tenth = await change(b1, 'wrong current 10');
    expect(tenth.statusCode).toBe(429);
    expect(Number(tenth.headers['retry-after'])).toBe(15 * 60);
    // The right current password is refused while the lock lasts, and so is sign-in.
    later(31_000);
    expect((await change(b1, PASSWORD)).statusCode).toBe(429);
    expect(
      (await (await new Browser(server, '192.0.2.62').start()).signIn(one.email, PASSWORD))
        .statusCode,
    ).toBe(429);

    // A lock started by sign-in failures blocks the change too.
    const two = await makeUser();
    const b2 = await signIn(two, '192.0.2.63');
    const attacker = await new Browser(server, '192.0.2.64').start();
    for (let i = 1; i <= 10; i += 1) {
      later(31_000);
      await attacker.signIn(two.email, `guess ${String(i)}`);
    }
    expect((await change(b2, PASSWORD)).statusCode).toBe(429);
    await server.close();
  });

  it('[USR-3] a password older than 365 days must be changed before anything else', async () => {
    const server = app();
    const user = await makeUser({ passwordAgeMs: 366 * DAY });
    const { b, next } = await signedIn(server, user);
    expect(next).toBe('password_change');
    expect((await b.send('GET', '/api/auth/workspaces')).statusCode).toBe(403);
    expect((await b.send('GET', '/api/companies')).statusCode).toBe(401);
    const res = await b.send('POST', '/api/auth/password/change', {
      currentPassword: PASSWORD,
      password: 'saffron glacier pebble 64',
    });
    expect(res.statusCode).toBe(204);
    await server.close();
  });

  it('[USR-6] idle 30 min and absolute 12 h expiry', async () => {
    const server = app();
    const user = await makeUser();
    const { b } = await signedIn(server, user);
    later(29 * MIN);
    expect((await b.send('GET', '/api/companies')).statusCode).toBe(200);
    later(29 * MIN);
    expect((await b.send('GET', '/api/companies')).statusCode).toBe(200);
    later(30 * MIN);
    expect((await b.send('GET', '/api/companies')).statusCode).toBe(401);

    // Active all the time, it still ends 12 hours after sign-in.
    const { b: busy } = await signedIn(server, user);
    for (let elapsed = 0; elapsed < 12 * HOUR - 25 * MIN; elapsed += 25 * MIN) {
      later(25 * MIN);
      expect((await busy.send('GET', '/api/companies')).statusCode).toBe(200);
    }
    later(25 * MIN);
    expect((await busy.send('GET', '/api/companies')).statusCode).toBe(401);
    await server.close();
  });

  it('[USR-6] sign out on all devices ends every session of the user', async () => {
    const server = app();
    const user = await makeUser();
    const { b: laptop } = await signedIn(server, user);
    const { b: phone } = await signedIn(server, user);
    expect((await laptop.send('POST', '/api/auth/sign-out-all')).statusCode).toBe(204);
    expect((await phone.send('GET', '/api/companies')).statusCode).toBe(401);
    expect((await laptop.send('GET', '/api/companies')).statusCode).toBe(401);
    // Plain sign-out ends only this browser's session.
    const { b: one } = await signedIn(server, user);
    const { b: two } = await signedIn(server, user);
    expect((await one.send('POST', '/api/auth/sign-out')).statusCode).toBe(204);
    expect((await one.send('GET', '/api/companies')).statusCode).toBe(401);
    expect((await two.send('GET', '/api/companies')).statusCode).toBe(200);
    await server.close();
  });

  it('[USR-7] reset link expires after 30 minutes and reset does not bypass MFA', async () => {
    const auth = service();
    const server = app(auth);
    const user = await makeUser();
    const anon = await new Browser(server).start();
    const before = notified.reset.length;
    expect(
      (await anon.send('POST', '/api/auth/password/forgot', { email: user.email })).statusCode,
    ).toBe(202);
    expect(
      (await anon.send('POST', '/api/auth/password/forgot', { email: 'nobody@example.test' }))
        .statusCode,
    ).toBe(202);
    await auth.idle();
    // One mail job, for the real account only; the worker makes the link.
    expect(notified.reset.slice(before)).toEqual([{ userId: user.id, workspaceId: A }]);

    const stale = await issuePasswordReset(store, user.id, clock);
    const info = await anon.send('GET', `/api/auth/password/reset/${stale.token}`);
    expect(info.json()).toEqual({
      emailMasked: `u***@example.test`,
      expiresAt: stale.expiresAt.toISOString(),
    });
    later(30 * MIN);
    expect((await anon.send('GET', `/api/auth/password/reset/${stale.token}`)).statusCode).toBe(
      404,
    );
    expect(
      (await anon.send('POST', '/api/auth/password/reset', { token: stale.token, password: 'x' }))
        .statusCode,
    ).toBe(404);

    const { b: oldSession } = await signedIn(server, user);
    const link = await issuePasswordReset(store, user.id, clock);
    const weak = await anon.send('POST', '/api/auth/password/reset', {
      token: link.token,
      password: 'password',
    });
    expect(weak.statusCode).toBe(422);
    const done = await anon.send('POST', '/api/auth/password/reset', {
      token: link.token,
      password: 'lavender canyon whistle 29',
    });
    expect(done.statusCode).toBe(204);
    expect(
      (
        await anon.send('POST', '/api/auth/password/reset', {
          token: link.token,
          password: 'another one entirely 55',
        })
      ).statusCode,
    ).toBe(404);
    // Every session ended, and signing in again still needs MFA.
    expect((await oldSession.send('GET', '/api/companies')).statusCode).toBe(401);
    const b = await new Browser(server).start();
    expect((await b.signIn(user.email, 'lavender canyon whistle 29')).json()).toEqual({
      next: 'mfa_code',
    });
    expect((await b.send('GET', '/api/companies')).statusCode).toBe(401);
    await server.close();
  });

  it('[SEC-5][USR-7] the reset token in the link lookup path never reaches the request log', async () => {
    const lines: string[] = [];
    const captured = createLogger({
      service: 'test',
      version: '0',
      destination: { write: (line: string) => lines.push(line) },
    });
    const web = await app(service(), undefined, captured);
    const marker = `TOKENMARK${randomUUID().replaceAll('-', '')}`;
    const res = await web.inject({ method: 'GET', url: `/api/auth/password/reset/${marker}` });
    expect(res.statusCode).toBe(404);
    const text = lines.join('');
    expect(text).toContain('/api/auth/password/reset/[REDACTED]');
    expect(text).not.toContain(marker);
    await web.close();
  });

  it('[USR-7] forgot-password answers before any lookup, so a real email takes no longer', async () => {
    // A store whose reset bookkeeping never finishes: the 202 must not wait for it (F-M02h-04).
    const hung = new Proxy(store, {
      get: (target, prop, receiver) =>
        prop === 'allowReset'
          ? () => new Promise<boolean>(() => undefined)
          : (Reflect.get(target, prop, receiver) as unknown),
    });
    const auth = new AuthService({ ...serviceOptions(), store: hung });
    const server = app(auth);
    const user = await makeUser();
    const anon = await new Browser(server).start();
    const res = await anon.send('POST', '/api/auth/password/forgot', { email: user.email });
    expect(res.statusCode).toBe(202);
    await server.close();
  });

  it('[USR-7][SEC-1] reset mail is capped at 3 an hour per address; over the cap it still answers 202', async () => {
    const auth = service();
    const server = app(auth);
    const user = await makeUser();
    const anon = await new Browser(server, '192.0.2.71').start();
    const before = notified.reset.length;
    for (let i = 0; i < 5; i += 1) {
      later(61_000); // past the one-a-minute job key, so only the cap can stop a mail
      const res = await anon.send('POST', '/api/auth/password/forgot', { email: user.email });
      expect(res.statusCode).toBe(202);
      await auth.idle();
    }
    expect(notified.reset.slice(before)).toHaveLength(3);
    // An hour after the first, one more is allowed.
    later(60 * MIN);
    await anon.send('POST', '/api/auth/password/forgot', { email: user.email });
    await auth.idle();
    expect(notified.reset.slice(before)).toHaveLength(4);
    await server.close();
  });

  it('[WWW-7] a new version forces re-acceptance; acceptance is audited', async () => {
    const one = await makeUser({ terms: false });
    // Not accepted yet: MFA passes, but nothing opens until the terms are accepted.
    const server = app();
    const first = await signedIn(server, one);
    expect(first.next).toBe('terms');
    expect((await first.b.send('GET', '/api/companies')).statusCode).toBe(401);
    expect((await first.b.send('POST', '/api/auth/workspace', { workspaceId: A })).statusCode).toBe(
      403,
    );
    const terms = await first.b.send('GET', '/api/auth/terms');
    expect(terms.json()).toMatchObject({ version: TERMS });
    expect(
      (await first.b.send('POST', '/api/auth/terms', { version: '2025-01-01' })).statusCode,
    ).toBe(422);
    const accepted = await first.b.send('POST', '/api/auth/terms', { version: TERMS });
    expect(accepted.json()).toEqual({ next: 'app' });
    expect((await first.b.send('GET', '/api/companies')).statusCode).toBe(200);
    // Next sign-in: accepted, straight in.
    expect((await signedIn(server, one)).next).toBe('app');

    // A new version: asked again at the next sign-in.
    const NEW = '2027-01-01';
    const v2 = app(new AuthService({ ...serviceOptions(), termsVersion: NEW }));
    const again = await signedIn(v2, one);
    expect(again.next).toBe('terms');
    expect((await again.b.send('POST', '/api/auth/terms', { version: NEW })).statusCode).toBe(200);

    // The log: each version with its time and address, and it cannot be changed.
    const rows = await owner.query<{ version: string; ip: string }>(
      'SELECT version, host(ip) AS ip FROM app.terms_acceptances WHERE user_id = $1 ORDER BY id',
      [one.id],
    );
    expect(rows.rows.map((r) => r.version)).toEqual([TERMS, NEW]);
    await server.close();
    await v2.close();
    await expect(
      owner.query('DELETE FROM app.terms_acceptances WHERE user_id = $1', [one.id]),
    ).rejects.toThrow(/append-only/);
  });

  it('[USR-1][USR-4] accepting an invite sets the first password and still needs MFA; the link works once', async () => {
    const server = app();
    const email = `new-${randomUUID().slice(0, 8)}@example.test`;
    const token = await inviteLink(email);
    const anon = await new Browser(server).start();
    const info = await anon.send('GET', `/api/auth/invites/${token}`);
    expect(info.statusCode).toBe(200);
    expect(info.json()).toMatchObject({ email: 'n***@example.test', existingUser: false });
    // USR-3 rules apply to the first password.
    const weak = await anon.send('POST', '/api/auth/invites/accept', {
      token,
      name: 'Nova Newcomer',
      password: 'password123',
    });
    expect(weak.statusCode).toBe(422);
    const ok = await anon.send('POST', '/api/auth/invites/accept', {
      token,
      name: 'Nova Newcomer',
      password: 'lantern orchard copper 17',
    });
    expect(ok.statusCode).toBe(200);
    expect(ok.json()).toEqual({ next: 'mfa_setup' });
    // The new session is pre-MFA: no workspace route yet (USR-4).
    expect((await anon.send('GET', '/api/companies')).statusCode).toBe(401);
    // Used once.
    expect((await anon.send('GET', `/api/auth/invites/${token}`)).statusCode).toBe(404);
    expect(
      (
        await anon.send('POST', '/api/auth/invites/accept', {
          token,
          name: 'Nova Newcomer',
          password: 'lantern orchard copper 17',
        })
      ).statusCode,
    ).toBe(404);
    // And the new person can sign in with the password they chose.
    const again = await new Browser(server).start();
    expect((await again.signIn(email, 'lantern orchard copper 17')).json()).toEqual({
      next: 'mfa_setup',
    });
    await server.close();
  });

  it('[USR-1][PLAT-2] a new person must give a name to accept an invite', async () => {
    const server = app();
    const token = await inviteLink(`new-${randomUUID().slice(0, 8)}@example.test`);
    const b = await new Browser(server, '192.0.2.82').start();
    const res = await b.send('POST', '/api/auth/invites/accept', {
      token,
      password: 'granite willow orbit 73',
    });
    expect(res.statusCode).toBe(422);
    expect(res.json()).toMatchObject({ code: 'validation_failed' });
    // The link still works with a name.
    const ok = await b.send('POST', '/api/auth/invites/accept', {
      token,
      name: 'Jordan New',
      password: 'granite willow orbit 73',
    });
    expect(ok.json()).toEqual({ next: 'mfa_setup' });
    await server.close();
  });

  it('[USR-1][USR-5] someone who already has a sign-in confirms the invite with their password', async () => {
    const server = app();
    const user = await makeUser({ workspaces: [B] });
    const token = await inviteLink(user.email);
    const b = await new Browser(server, '192.0.2.81').start();
    expect((await b.send('GET', `/api/auth/invites/${token}`)).json()).toMatchObject({
      existingUser: true,
    });
    const wrong = await b.send('POST', '/api/auth/invites/accept', {
      token,
      name: 'Anything',
      password: 'not their password',
    });
    expect(wrong.statusCode).toBe(401);
    expect((await authEvents(user.id)).map((e) => e.action)).toContain('auth.login_failed');
    // No name: an existing sign-in keeps its own (PS-024).
    const right = await b.send('POST', '/api/auth/invites/accept', { token, password: PASSWORD });
    expect(right.json()).toEqual({ next: 'mfa_code' });
    expect((await store.user(user.id))?.name).toBe(user.name);
    expect((await store.userWorkspaces(user.id)).map((w) => w.id).sort()).toEqual([A, B].sort());
    await server.close();
  });

  it('[SEC-1] state-changing request without CSRF token is rejected', async () => {
    const server = app();
    const user = await makeUser();
    const b = await new Browser(server).start();
    const noToken = await b.send(
      'POST',
      '/api/auth/sign-in',
      { email: user.email, password: PASSWORD },
      { csrf: null },
    );
    expect(noToken.statusCode).toBe(403);
    const wrongToken = await b.send(
      'POST',
      '/api/auth/sign-in',
      { email: user.email, password: PASSWORD },
      { csrf: 'not-the-cookie' },
    );
    expect(wrongToken.statusCode).toBe(403);
    const otherSite = await b.send(
      'POST',
      '/api/auth/sign-in',
      { email: user.email, password: PASSWORD },
      { origin: 'https://evil.example' },
    );
    expect(otherSite.statusCode).toBe(403);
    const noOrigin = await b.send(
      'POST',
      '/api/auth/sign-in',
      { email: user.email, password: PASSWORD },
      { origin: null },
    );
    expect(noOrigin.statusCode).toBe(403);

    // Signed in: the token must also be this session's own, not any double-submitted value.
    const { b: inside } = await signedIn(server, user);
    const forged = 'forged-token-value';
    inside.cookies.set('__Host-ob_csrf', forged);
    expect((await inside.send('POST', '/api/auth/sign-out-all')).statusCode).toBe(403);
    // Reads need no token.
    expect((await inside.send('GET', '/api/companies', undefined, { csrf: null })).statusCode).toBe(
      200,
    );
    // The cookies are Secure, SameSite=Strict, and the session one HttpOnly.
    const c = await new Browser(server).start();
    const res = await c.signIn(user.email, PASSWORD);
    const cookies = ([] as string[]).concat(res.headers['set-cookie'] ?? []);
    const session = cookies.find((x) => x.startsWith('__Host-ob_session='));
    expect(session).toMatch(/HttpOnly/);
    expect(session).toMatch(/Secure/);
    expect(session).toMatch(/SameSite=Strict/);
    // __Host-: Secure, Path=/ and no Domain, so a sibling host cannot plant one (hardening 1).
    for (const cookie of cookies) {
      expect(cookie).toMatch(/^__Host-/);
      expect(cookie).toMatch(/; Path=\/(;|$)/);
      expect(cookie).toMatch(/Secure/);
      expect(cookie).not.toMatch(/Domain=/i);
    }
    expect(cookies.find((x) => x.startsWith('__Host-ob_csrf='))).not.toMatch(/HttpOnly/);
    await server.close();
  });

  it('[USR-2] a user of two workspaces picks one after MFA', async () => {
    const server = app();
    const user = await makeUser({ workspaces: [A, B] });
    const { b, next } = await signedIn(server, user);
    expect(next).toBe('workspace_picker');
    expect((await b.send('GET', '/api/companies')).statusCode).toBe(401);
    const list = await b.send('GET', '/api/auth/workspaces');
    expect(list.json<{ workspaces: unknown[] }>().workspaces).toEqual([
      {
        id: A,
        name: 'Workspace A',
        role: 'admin',
        companies: 1,
        modules: { website_connector: false, advertising: false },
      },
      {
        id: B,
        name: 'Workspace B',
        role: 'admin',
        companies: 0,
        modules: { website_connector: false, advertising: false },
      },
    ]);
    expect(
      (await b.send('POST', '/api/auth/workspace', { workspaceId: randomUUID() })).statusCode,
    ).toBe(403);
    expect((await b.send('POST', '/api/auth/workspace', { workspaceId: A })).statusCode).toBe(204);
    const companies = await b.send('GET', '/api/companies');
    expect(companies.json()).toEqual({ items: [expect.objectContaining({ id: companyA.id })] });
    // Switch: the picker stays open while in a workspace.
    expect((await b.send('POST', '/api/auth/workspace', { workspaceId: B })).statusCode).toBe(204);
    expect((await b.send('GET', '/api/companies')).json()).toEqual({ items: [] });
    await server.close();
  });

  it('[USR-4] a platform operator reaches the console only after MFA', async () => {
    const server = app();
    const operator = await makeUser({ workspaces: [A] });
    // Operators are made by platform tooling (M05); here the container's superuser sets the flag.
    const root = new pg.Client({ connectionString: cluster.container.getConnectionUri() });
    await root.connect();
    const made = await root.query('UPDATE app.users SET platform_admin = true WHERE id = $1', [
      operator.id,
    ]);
    await root.end();
    expect(made.rowCount).toBe(1);
    const member = await makeUser();
    const { b } = await signedIn(server, operator);
    expect((await b.send('POST', '/api/auth/platform')).statusCode).toBe(204);
    const created = await b.send('POST', '/api/platform/workspaces', {
      name: 'Made by the console',
    });
    expect(created.statusCode).toBe(201);
    const { b: notOperator } = await signedIn(server, member);
    expect((await notOperator.send('POST', '/api/auth/platform')).statusCode).toBe(403);
    const pre = await new Browser(server).start();
    await pre.signIn(operator.email, PASSWORD);
    expect((await pre.send('POST', '/api/auth/platform')).statusCode).toBe(401);
    await server.close();
  });

  it('[TEN-7] the platform creates a workspace and invites its first admin, who accepts (F-M04h-01)', async () => {
    const server = app();
    const operator = await makeUser({ workspaces: [A] });
    expect(
      await asRoot('UPDATE app.users SET platform_admin = true WHERE id = $1', [operator.id]),
    ).toBe(1);
    const { b } = await signedIn(server, operator);
    expect((await b.send('POST', '/api/auth/platform')).statusCode).toBe(204);
    const created = await b.send('POST', '/api/platform/workspaces', { name: 'First admin test' });
    expect(created.statusCode).toBe(201);
    const workspaceId = created.json<{ id: string }>().id;
    const email = `first-${randomUUID().slice(0, 8)}@example.test`;
    const invite = await b.send('POST', `/api/platform/workspaces/${workspaceId}/invites`, {
      email,
    });
    expect(invite.statusCode).toBe(201);
    const inviteId = invite.json<{ id: string }>().id;
    // The worker mails the link: it stores the token's hash, the person holds the token.
    const raw = randomBytes(32).toString('base64url');
    await tenancy.runWorkspace({ workspaceId }, (ctx) =>
      new InviteRepository(main.db).setToken(
        ctx,
        inviteId,
        createHash('sha256').update(raw).digest(),
      ),
    );
    const anon = await new Browser(server).start();
    const ok = await anon.send('POST', '/api/auth/invites/accept', {
      token: raw,
      name: 'Faye First',
      password: 'lantern orchard copper 17',
    });
    expect(ok.statusCode).toBe(200);
    expect(
      await asRoot(
        `SELECT 1 FROM app.memberships m JOIN app.users u ON u.id = m.user_id
          WHERE m.workspace_id = $1 AND u.email = $2 AND m.role = 'admin'`,
        [workspaceId, email],
      ),
    ).toBe(1);
    // PLAT-3: once the workspace has an admin, the operator cannot invite another (or themselves).
    const again = await b.send('POST', `/api/platform/workspaces/${workspaceId}/invites`, {
      email: operator.email,
    });
    expect(again.statusCode).toBe(409);
    await server.close();
  });

  // ---- Open sign-up (T-0205: TEN-8) ----

  const FIRST_PASSWORD = 'lantern orchard copper 17';
  const signupEmail = () => `new-${randomUUID().slice(0, 8)}@example.test`;
  const signupFlag = (on: boolean) =>
    asRoot(
      `INSERT INTO app.platform_settings (key, value, updated_at, updated_by)
         SELECT 'public_signup', $1::jsonb, $2, u.id FROM app.users u LIMIT 1
         ON CONFLICT (key) DO UPDATE SET value = excluded.value`,
      [JSON.stringify(on), clock],
    );
  /** The emails that wait for the worker's mail. */
  const signupsWaiting = async (email: string) =>
    (
      await asRootRows<{ mail_due: boolean }>('SELECT mail_due FROM app.signups WHERE email = $1', [
        email,
      ])
    ).length;
  const countOf = async (table: 'users' | 'workspaces' | 'signups' | 'signup_attempts') =>
    Number(
      (await asRootRows<{ n: string }>(`SELECT count(*) AS n FROM app.${table}`, []))[0]?.n ?? -1,
    );
  /** What the worker does for an email that waits: stores the link's hash and mails the link. */
  async function signupLink(email: string): Promise<string> {
    const raw = randomBytes(32).toString('base64url');
    const [row] = await asRootRows<{ ok: boolean }>('SELECT app.signup_link($1, $2, $3) AS ok', [
      email,
      createHash('sha256').update(raw).digest(),
      clock,
    ]);
    expect(row?.ok).toBe(true);
    return raw;
  }
  /** Asks for a link and gives the one the worker would mail. */
  async function askedAndMailed(auth: AuthService, b: Browser, email: string): Promise<string> {
    expect((await b.send('POST', '/api/auth/signup', { email })).statusCode).toBe(202);
    await auth.idle();
    return signupLink(email.toLowerCase());
  }
  /** One address per test, so that no test uses up another one's hour. */
  const signupBrowser = (server: Server, last: number) =>
    new Browser(server, `203.0.113.${String(last)}`).start();

  it('[TEN-8] with the flag off nobody signs up: the first route says so, every other answers 404 and nothing is stored', async () => {
    const auth = service();
    const server = app(auth);
    const b = await signupBrowser(server, 1);
    const email = signupEmail();
    await makeUser();
    // A link from before the flag was turned off is worth nothing either.
    await signupFlag(true);
    const raw = await askedAndMailed(auth, b, email);
    await signupFlag(false);
    const before = await Promise.all(
      (['users', 'workspaces', 'signups', 'signup_attempts'] as const).map(countOf),
    );
    // The sign-in page asks on every visit, so "off" is an answer and no error (F-M03-T0337-01).
    const state = await b.send('GET', '/api/auth/signup');
    expect([state.statusCode, state.json()]).toEqual([200, { open: false }]);
    const answers = [
      await b.send('POST', '/api/auth/signup', { email: signupEmail() }),
      await b.send('GET', `/api/auth/signup/${raw}`),
      await b.send('POST', '/api/auth/signup/complete', {
        token: raw,
        workspaceName: 'Not made',
        name: 'Nia New',
        password: FIRST_PASSWORD,
      }),
    ];
    await auth.idle();
    expect(answers.map((r) => r.statusCode)).toEqual([404, 404, 404]);
    expect(
      await Promise.all(
        (['users', 'workspaces', 'signups', 'signup_attempts'] as const).map(countOf),
      ),
    ).toEqual(before);
    await server.close();
  });

  it('[TEN-8][USR-4][WWW-7] a new person: verified email, then the workspace, then MFA and the terms', async () => {
    await signupFlag(true);
    const auth = service();
    const server = app(auth);
    const b = await signupBrowser(server, 2);
    expect((await b.send('GET', '/api/auth/signup')).json()).toEqual({ open: true });
    const email = signupEmail();
    const made = [await countOf('users'), await countOf('workspaces')];
    // Typed with capitals: it is the same address.
    const raw = await askedAndMailed(auth, b, email.toUpperCase());
    // Before the link is used there is an email and nothing else.
    expect([await countOf('users'), await countOf('workspaces')]).toEqual(made);
    const info = await b.send('GET', `/api/auth/signup/${raw}`);
    expect(info.statusCode).toBe(200);
    expect(info.json()).toEqual({
      email,
      expiresAt: new Date(clock.getTime() + DAY).toISOString(),
      existingUser: false,
    });

    const input = { token: raw, workspaceName: 'Signed up', name: 'Nia New' };
    const weak = await b.send('POST', '/api/auth/signup/complete', { ...input, password: 'short' });
    expect(weak.statusCode).toBe(422);
    const nameless = await b.send('POST', '/api/auth/signup/complete', {
      token: raw,
      workspaceName: 'Signed up',
      password: FIRST_PASSWORD,
    });
    expect(nameless.statusCode).toBe(422);
    expect([await countOf('users'), await countOf('workspaces')]).toEqual(made);

    const done = await b.send('POST', '/api/auth/signup/complete', {
      ...input,
      password: FIRST_PASSWORD,
    });
    expect(done.statusCode).toBe(200);
    expect(done.json()).toEqual({ next: 'mfa_setup' });
    const [row] = await asRootRows<{ workspace_id: string; name: string }>(
      `SELECT w.id AS workspace_id, w.name
         FROM app.memberships m JOIN app.users u ON u.id = m.user_id
         JOIN app.workspaces w ON w.id = m.workspace_id
        WHERE u.email = $1 AND m.role = 'admin'`,
      [email],
    );
    expect(row?.name).toBe('Signed up');
    const audit = await asRootRows<{ action: string }>(
      'SELECT action FROM app.audit_events WHERE workspace_id = $1 ORDER BY action',
      [row?.workspace_id],
    );
    expect(audit.map((a) => a.action)).toEqual(['user.joined', 'workspace.signed_up']);

    // Nobody is in the workspace before MFA, and then not before the terms.
    expect((await b.send('GET', '/api/companies')).statusCode).toBe(401);
    const enrol = await b.send('POST', '/api/auth/mfa/enrolment');
    expect(enrol.statusCode).toBe(200);
    const secret = Buffer.from(
      base32Decode(enrol.json<{ secret: string }>().secret.replaceAll(' ', '')),
    );
    later(30_000);
    const mfa = await b.send('POST', '/api/auth/mfa/enrolment/confirm', { code: code(secret) });
    expect(mfa.statusCode).toBe(200);
    expect((await b.send('GET', '/api/companies')).statusCode).toBe(401);
    const terms = await b.send('POST', '/api/auth/terms', { version: TERMS });
    expect(terms.json()).toEqual({ next: 'app' });
    expect((await b.send('GET', '/api/companies')).json()).toEqual({ items: [] });
    expect((await b.send('GET', '/api/workspace/setup')).json()).toMatchObject({
      finished: false,
    });
    // The link was for once.
    expect((await b.send('GET', `/api/auth/signup/${raw}`)).statusCode).toBe(404);
    const again = await b.send('POST', '/api/auth/signup/complete', {
      ...input,
      password: FIRST_PASSWORD,
    });
    expect(again.statusCode).toBe(404);
    expect(await countOf('workspaces')).toBe((made[1] ?? 0) + 1);
    await server.close();
  });

  it('[TEN-8][USR-5] someone with a sign-in confirms with its password, under the sign-in lock', async () => {
    await signupFlag(true);
    const auth = service();
    const server = app(auth);
    const user = await makeUser();
    const b = await signupBrowser(server, 3);
    const raw = await askedAndMailed(auth, b, user.email);
    expect((await b.send('GET', `/api/auth/signup/${raw}`)).json()).toMatchObject({
      existingUser: true,
    });
    const workspaces = await countOf('workspaces');
    const input = { token: raw, workspaceName: 'A second one' };
    const wrong = await b.send('POST', '/api/auth/signup/complete', {
      ...input,
      name: 'Somebody Else',
      password: 'not the password at all',
    });
    expect(wrong.statusCode).toBe(401);
    expect(await countOf('workspaces')).toBe(workspaces);
    const done = await b.send('POST', '/api/auth/signup/complete', {
      ...input,
      password: PASSWORD,
    });
    expect(done.json()).toEqual({ next: 'mfa_code' });
    expect(await countOf('workspaces')).toBe(workspaces + 1);
    // Their name and password stay as they were, and the second factor is still asked for.
    expect(
      await asRoot('SELECT 1 FROM app.users WHERE id = $1 AND name = $2', [user.id, user.name]),
    ).toBe(1);
    expect((await b.send('GET', '/api/auth/workspaces')).statusCode).toBe(401);
    later(30_000);
    const mfa = await b.send('POST', '/api/auth/mfa/verify', { code: code(user.secret) });
    expect(mfa.json()).toEqual({ next: 'workspace_picker' });

    // Ten wrong passwords lock the email here as at sign-in: the link does not get around it.
    const locked = await makeUser();
    const other = await signupBrowser(server, 4);
    const link = await askedAndMailed(auth, other, locked.email);
    for (let i = 0; i < 10; i++) {
      await store.recordFailure(auth.emailKey(locked.email), `198.51.100.${String(i + 1)}`, clock, {
        userId: locked.id,
        failure: 'password',
      });
    }
    const refused = await other.send('POST', '/api/auth/signup/complete', {
      token: link,
      workspaceName: 'Locked out',
      password: PASSWORD,
    });
    expect(refused.statusCode).toBe(429);
    expect(await countOf('workspaces')).toBe(workspaces + 1);
    await server.close();
  });

  it('[TEN-8] a link runs out after 24 hours, and a newer one ends the one before', async () => {
    await signupFlag(true);
    const auth = service();
    const server = app(auth);
    const b = await signupBrowser(server, 5);
    const email = signupEmail();
    const first = await askedAndMailed(auth, b, email);
    const second = await askedAndMailed(auth, b, email);
    expect((await b.send('GET', `/api/auth/signup/${first}`)).statusCode).toBe(404);
    expect((await b.send('GET', `/api/auth/signup/${second}`)).statusCode).toBe(200);
    const workspaces = await countOf('workspaces');
    later(DAY);
    expect((await b.send('GET', `/api/auth/signup/${second}`)).statusCode).toBe(404);
    const late = await b.send('POST', '/api/auth/signup/complete', {
      token: second,
      workspaceName: 'Too late',
      name: 'Nia New',
      password: FIRST_PASSWORD,
    });
    expect(late.statusCode).toBe(404);
    expect(await countOf('workspaces')).toBe(workspaces);
    await server.close();
  });

  it('[TEN-8] two uses of one link at the same moment make one workspace', async () => {
    await signupFlag(true);
    const auth = service();
    const server = app(auth);
    const b = await signupBrowser(server, 6);
    const raw = await askedAndMailed(auth, b, signupEmail());
    const workspaces = await countOf('workspaces');
    const both = await Promise.all(
      ['One', 'Two'].map((workspaceName) =>
        b.send('POST', '/api/auth/signup/complete', {
          token: raw,
          workspaceName,
          name: 'Nia New',
          password: FIRST_PASSWORD,
        }),
      ),
    );
    expect(both.map((r) => r.statusCode).sort()).toEqual([200, 404]);
    expect(await countOf('workspaces')).toBe(workspaces + 1);
    await server.close();
  });

  it('[TEN-8][USR-7] the answer never says whether an email has an account, nor that a cap was hit', async () => {
    await signupFlag(true);
    const auth = service();
    const server = app(auth);
    const user = await makeUser();
    const unknown = signupEmail();
    const b = await signupBrowser(server, 7);
    const known = await b.send('POST', '/api/auth/signup', { email: user.email });
    const fresh = await b.send('POST', '/api/auth/signup', { email: unknown });
    expect([known.statusCode, known.body]).toEqual([202, fresh.body]);
    expect(fresh.statusCode).toBe(202);
    await auth.idle();
    expect([await signupsWaiting(user.email), await signupsWaiting(unknown)]).toEqual([1, 1]);
    expect((await b.send('POST', '/api/auth/signup', { email: 'no address' })).statusCode).toBe(
      422,
    );

    // Three an hour for one email, whatever the address: the fourth is counted, not stored.
    const email = signupEmail();
    const asked = () =>
      asRootRows<{ requested_at: Date }>('SELECT requested_at FROM app.signups WHERE email = $1', [
        email,
      ]);
    for (let i = 0; i < 3; i++) {
      const from = await signupBrowser(server, 20 + i);
      expect((await from.send('POST', '/api/auth/signup', { email })).statusCode).toBe(202);
      await auth.idle();
    }
    const [third] = await asked();
    later(60_000);
    const fourth = await (
      await signupBrowser(server, 24)
    ).send('POST', '/api/auth/signup', { email });
    expect(fourth.statusCode).toBe(202);
    await auth.idle();
    expect(await asked()).toEqual([third]);

    // Ten an hour from one address.
    const flood = await signupBrowser(server, 25);
    const many = Array.from({ length: 11 }, signupEmail);
    for (const e of many) {
      expect((await flood.send('POST', '/api/auth/signup', { email: e })).statusCode).toBe(202);
      await auth.idle();
    }
    expect(await signupsWaiting(many[9] ?? '')).toBe(1);
    expect(await signupsWaiting(many[10] ?? '')).toBe(0);
    await server.close();
  });

  it('[TEN-8][USR-7][CAP-3] S5-20261226-03: a flood of sign-ups drops no password reset', async () => {
    const user = await makeUser();
    await signupFlag(true);
    let go = () => {};
    const held = new Promise<void>((resolve) => {
      go = resolve;
    });
    let started = 0;
    // Sign-ups that wait for the database.
    const slow = new Proxy(store, {
      get: (target, name) => {
        if (name === 'requestSignup') {
          return () => {
            started += 1;
            return held.then(() => 'capped' as const);
          };
        }
        const value: unknown = Reflect.get(target, name, target);
        return typeof value === 'function' ? (value.bind(target) as unknown) : value;
      },
    });
    const auth = new AuthService({ ...serviceOptions(), store: slow });
    for (let i = 0; i < 70; i += 1) await auth.startSignup(signupEmail(), '203.0.113.60');
    expect(started).toBe(64);
    notified.reset.length = 0;
    auth.forgotPassword(user.email, '203.0.113.61');
    go();
    await auth.idle();
    expect(notified.reset).toHaveLength(1);
  });

  it('[TEN-8] guessing links from one address stops at 30 an hour', async () => {
    await signupFlag(true);
    const server = app();
    const b = await signupBrowser(server, 8);
    const guess = () =>
      b.send('POST', '/api/auth/signup/complete', {
        token: randomBytes(32).toString('base64url'),
        workspaceName: 'Guessed',
        name: 'Nia New',
        password: FIRST_PASSWORD,
      });
    for (let i = 0; i < 30; i++) expect((await guess()).statusCode).toBe(404);
    const stopped = await guess();
    expect(stopped.statusCode).toBe(429);
    expect(Number(stopped.headers['retry-after'])).toBeGreaterThan(0);
    await server.close();
  });

  it('[TEN-8][PLAT-1] a platform operator makes no workspace of their own by signing up', async () => {
    await signupFlag(true);
    const auth = service();
    const server = app(auth);
    const operator = await makeUser();
    expect(
      await asRoot('UPDATE app.users SET platform_admin = true WHERE id = $1', [operator.id]),
    ).toBe(1);
    const b = await signupBrowser(server, 9);
    const raw = await askedAndMailed(auth, b, operator.email);
    const workspaces = await countOf('workspaces');
    const res = await b.send('POST', '/api/auth/signup/complete', {
      token: raw,
      workspaceName: 'For the operator',
      password: PASSWORD,
    });
    expect(res.statusCode).toBe(403);
    expect(await countOf('workspaces')).toBe(workspaces);
    await signupFlag(false);
    await server.close();
  });

  it('[USR-5] a flood of sign-ins runs at most 4 hashes at once and keeps web under its memory limit', async () => {
    const gate = new HashGate(4, 16);
    const server = app(service(gate));
    const rssBefore = process.memoryUsage().rss;
    const results = await Promise.all(
      Array.from({ length: 60 }, async (_, i) => {
        const b = await new Browser(server, `198.51.100.${String(i + 1)}`).start();
        return (await b.signIn(`flood${String(i)}@example.test`, 'not the password')).statusCode;
      }),
    );
    expect(gate.peak).toBeLessThanOrEqual(4);
    expect(results.filter((s) => s === 429).length).toBeGreaterThan(0);
    expect(results.filter((s) => s !== 401 && s !== 429)).toEqual([]);
    // 4 hashes of 19 MiB each; the web container allows 384 MB in all.
    expect(process.memoryUsage().rss - rssBefore).toBeLessThan(150 * 1024 * 1024);
    await server.close();
  });
  it('[USR-7] 100 unknown-email reset requests leave a real reset mail sendable (S5-20261117-01)', async () => {
    const auth = service();
    const user = await makeUser();
    const before = notified.reset.length;
    // 100 junk requests from 10 addresses, inside the per-address cap of 10 an hour.
    for (let i = 0; i < 100; i += 1) {
      later(1000);
      auth.forgotPassword(
        `junk-${randomUUID().slice(0, 8)}@example.test`,
        `198.51.100.${String(150 + (i % 10))}`,
      );
      if (i % 10 === 9) await auth.idle();
    }
    await auth.idle();
    expect(notified.reset.length).toBe(before);
    later(1000);
    auth.forgotPassword(user.email, '203.0.113.150');
    await auth.idle();
    expect(notified.reset.slice(before)).toEqual([{ userId: user.id, workspaceId: A }]);
  });

  it('[USR-5][USR-7] a hit platform-wide cap is logged at warn, for reset mail and lock notices', async () => {
    const lines: string[] = [];
    const captured = createLogger({
      service: 'test',
      version: '0',
      destination: { write: (line: string) => lines.push(line) },
    });
    const capped = new Proxy(store, {
      get: (target, prop, receiver) => {
        if (prop === 'allowReset') return () => Promise.resolve('global_capped');
        if (prop === 'recordFailure') {
          return () =>
            Promise.resolve({
              lockedUntil: new Date(clock.getTime() + 15 * MIN),
              newlyLocked: true,
              ipBlockedUntil: null,
              notice: 'platform_capped',
            });
        }
        const value = Reflect.get(target, prop, receiver) as unknown;
        // Private fields need the real store as `this`.
        return typeof value === 'function' ? (value as () => unknown).bind(target) : value;
      },
    });
    const auth = new AuthService({ ...serviceOptions(), store: capped, logger: captured });
    const user = await makeUser();
    const beforeReset = notified.reset.length;
    const beforeLocked = notified.locked.length;
    auth.forgotPassword(user.email, '203.0.113.151');
    await auth.idle();
    const server = app(auth);
    const b = await new Browser(server, '203.0.113.152').start();
    expect((await b.signIn(user.email, 'wrong password')).statusCode).toBe(429);
    await server.close();
    expect(notified.reset.length).toBe(beforeReset);
    expect(notified.locked.length).toBe(beforeLocked);
    const warns = lines
      .map((l) => JSON.parse(l) as { level: string | number; event?: string })
      .filter((l) => l.level === 'warn' || l.level === 40)
      .map((l) => l.event);
    expect(warns).toEqual(
      expect.arrayContaining(['auth.reset_capped', 'auth.lock_notices_capped']),
    );
  });

  it('[USR-5] a failed sign-in makes the same database calls for a real and an unknown email (S5-20261117-02)', async () => {
    const calls: string[] = [];
    const counting = new Proxy(store, {
      get: (target, prop, receiver) => {
        const value = Reflect.get(target, prop, receiver) as unknown;
        if (typeof value !== 'function') return value;
        return (...args: unknown[]) => {
          calls.push(String(prop));
          return (value as (...a: unknown[]) => unknown).apply(target, args);
        };
      },
    });
    const server = app(new AuthService({ ...serviceOptions(), store: counting }));
    const real = await makeUser();
    const unknown = `nobody-${randomUUID().slice(0, 8)}@example.test`;
    const seen: string[][] = [];
    for (const [k, email] of [real.email, unknown].entries()) {
      const b = await new Browser(server, `192.0.2.${String(160 + k)}`).start();
      later(31_000);
      calls.length = 0;
      expect((await b.signIn(email, 'not the password')).statusCode).toBe(401);
      seen.push([...calls]);
    }
    expect(seen[0]).toEqual(['lockState', 'loginLookup', 'recordFailure']);
    expect(seen[1]).toEqual(seen[0]);
    // The real account's failure is still audited, per person (ADR-052).
    expect((await authEvents(real.id)).map((e) => e.action)).toEqual(['auth.login_failed']);
    await server.close();
  });

  it('[USR-5] repeated locks within a day send one notice (S5-20261117-03)', async () => {
    const server = app();
    const user = await makeUser();
    const before = notified.locked.length;
    for (let round = 0; round < 3; round += 1) {
      const b = await new Browser(server, `192.0.2.${String(170 + round)}`).start();
      for (let i = 1; i <= 10; i += 1) {
        later(31_000);
        await b.signIn(user.email, `wrong ${String(round)}-${String(i)}`);
      }
      later(16 * MIN); // the lock runs out; the next round locks again
    }
    expect(notified.locked.slice(before).map((n) => n.userId)).toEqual([user.id]);
    const locks = (await authEvents(user.id)).filter((e) => e.action === 'auth.locked');
    expect(locks).toHaveLength(3);
    await server.close();
  });

  // ADR-061
  it('[USR-3] a reset by email link is not held back by the 1-day minimum age', async () => {
    const server = app();
    const user = await makeUser({ passwordAgeMs: HOUR });
    const anon = await new Browser(server).start();
    // A change in the app still waits a day.
    const { b } = await signedIn(server, user);
    const change = await b.send('POST', '/api/auth/password/change', {
      currentPassword: PASSWORD,
      password: 'meadow copper falcon 31',
    });
    expect(change.statusCode).toBe(422);
    expect(JSON.stringify(change.json())).toContain('min_age');
    // The emailed link does not.
    const link = await issuePasswordReset(store, user.id, clock);
    const reset = await anon.send('POST', '/api/auth/password/reset', {
      token: link.token,
      password: 'meadow copper falcon 31',
    });
    expect(reset.statusCode).toBe(204);
    await server.close();
  });

  it('[USR-7][USR-3] changing the password marks open reset links used', async () => {
    const server = app();
    const user = await makeUser();
    const anon = await new Browser(server).start();
    const link = await issuePasswordReset(store, user.id, clock);
    expect((await anon.send('GET', `/api/auth/password/reset/${link.token}`)).statusCode).toBe(200);
    const { b } = await signedIn(server, user);
    const change = await b.send('POST', '/api/auth/password/change', {
      currentPassword: PASSWORD,
      password: 'orchid basalt meadow 18',
    });
    expect(change.statusCode).toBe(204);
    expect((await anon.send('GET', `/api/auth/password/reset/${link.token}`)).statusCode).toBe(404);
    await server.close();
  });
  // ADR-103: the shell's menu, company switcher and channel filters.
  it('[PERM-3][PERM-4][TEN-5] GET /auth/session gives a child only its ticked tabs, its companies and their accounts', async () => {
    const server = app();
    const W = randomUUID();
    const ids = { one: '', two: '' };
    const accounts = new ChannelAccountRepository(main.db);
    await tenancy.run({ workspaceId: W, companyIds: [] }, (ctx) =>
      new WorkspaceRepository(main.db).create(ctx, { name: 'Workspace W' }),
    );
    for (const key of ['one', 'two'] as const) {
      ids[key] = await tenancy.runWorkspace({ workspaceId: W }, (ctx) =>
        new CompanyRepository(main.db).create(ctx, {
          legalName: `Company ${key} Ltd`,
          tradingName: `Company ${key}`,
          registeredAddress: address,
          badgeColour: '#0F6B66',
        }),
      );
    }
    // One transaction each: rows of one share created_at, and the list is in that order.
    const account = (company: 'one' | 'two', provider: 'ebay' | 'website', displayName: string) =>
      tenancy.runWorkspace({ workspaceId: W }, (ctx) =>
        accounts.create(ctx, { companyId: ids[company], provider, displayName }),
      );
    const made = {
      one: await account('one', 'ebay', 'Shop one'),
      two: await account('two', 'ebay', 'Shop two'),
      gone: await account('one', 'website', 'Old site'),
    };
    await asRoot('UPDATE app.channel_accounts SET archived_at = now() WHERE id = $1', [made.gone]);

    const admin = await makeUser({ workspaces: [W] });
    const child = await makeUser({ workspaces: [W] });
    await tenancy.runWorkspace({ workspaceId: W }, (ctx) =>
      new MemberAccessRepository(main.db).set(ctx, child.id, {
        role: 'member',
        tabs: ['stock-catalogue', 'orders'],
        companyIds: [ids.one],
      }),
    );
    const read = async (user: typeof admin) => {
      const { b } = await signedIn(server, user);
      const res = await b.send('GET', '/api/auth/session');
      expect(res.statusCode).toBe(200);
      return res.json<Record<string, unknown>>();
    };

    const one = { id: ids.one, trading_name: 'Company one', badge_colour: '#0F6B66' };
    const two = { id: ids.two, trading_name: 'Company two', badge_colour: '#0F6B66' };
    const shop = { id: made.one, provider: 'ebay', display_name: 'Shop one', company_id: ids.one };
    // A disconnected account is left out for everyone.
    expect(await read(admin)).toMatchObject({
      tabs: TABS.filter((t) => t !== 'none'),
      companies: [one, two],
      channel_accounts: [
        shop,
        { id: made.two, provider: 'ebay', display_name: 'Shop two', company_id: ids.two },
      ],
    });
    const seen = await read(child);
    expect(seen).toMatchObject({ tabs: ['orders', 'stock-catalogue'] });
    expect(seen.companies).toEqual([one]);
    expect(seen.channel_accounts).toEqual([shop]);
    expect(JSON.stringify(seen)).not.toContain(ids.two);
    await server.close();
  });

  // ADR-062
  it('[USR-2][PLAT-2] GET /auth/session says where the session is at every stage', async () => {
    const server = app();
    const anon = await new Browser(server).start();
    expect((await anon.send('GET', '/api/auth/session')).statusCode).toBe(401);
    const session = async (b: Browser) => {
      const res = await b.send('GET', '/api/auth/session');
      expect(res.statusCode).toBe(200);
      expect(res.headers['cache-control']).toBe('no-store');
      return res.json<Record<string, unknown>>();
    };

    // Pre-MFA: the step, no workspace, everything off.
    const user = await makeUser({ workspaces: [A, B] });
    const b = await new Browser(server).start();
    expect((await b.signIn(user.email, PASSWORD)).statusCode).toBe(200);
    expect(await session(b)).toEqual({
      user: { id: user.id, name: user.name, email: user.email },
      next: 'mfa_code',
      platform: false,
      workspace: null,
      modules: { website_connector: false, advertising: false },
      tabs: [],
      companies: [],
      channel_accounts: [],
      incident: null,
    });
    // Signed in, two workspaces: the picker.
    later(30_000);
    await b.send('POST', '/api/auth/mfa/verify', { code: code(user.secret) });
    expect(await session(b)).toMatchObject({ next: 'workspace_picker', workspace: null });
    // In A, with its module on; then switched to B, with it off.
    await setModule(A, true);
    await b.send('POST', '/api/auth/workspace', { workspaceId: A });
    expect(await session(b)).toMatchObject({
      next: null,
      workspace: { id: A, name: 'Workspace A', role: 'admin' },
      modules: { website_connector: true, advertising: false },
    });
    await b.send('POST', '/api/auth/workspace', { workspaceId: B });
    expect(await session(b)).toMatchObject({
      next: null,
      workspace: { id: B, name: 'Workspace B', role: 'admin' },
      modules: { website_connector: false, advertising: false },
    });
    await setModule(A, false);

    // No MFA yet: the set-up step.
    const fresh = await makeUser({ mfa: false });
    const f = await new Browser(server).start();
    await f.signIn(fresh.email, PASSWORD);
    expect(await session(f)).toMatchObject({ next: 'mfa_setup' });

    // A platform operator in the console.
    const operator = await makeUser({ workspaces: [A, B] });
    expect(
      await asRoot('UPDATE app.users SET platform_admin = true WHERE id = $1', [operator.id]),
    ).toBe(1);
    const { b: op } = await signedIn(server, operator);
    expect((await op.send('POST', '/api/auth/platform')).statusCode).toBe(204);
    expect(await session(op)).toMatchObject({ next: null, platform: true, workspace: null });

    // Signed out: 401 again.
    await op.send('POST', '/api/auth/sign-out');
    expect((await op.send('GET', '/api/auth/session')).statusCode).toBe(401);
    await server.close();
  });
  // ---- T-0504: the platform console gate (PLAT-1) and workspace status (PLAT-2) ----

  /** A platform operator signed in with MFA (not yet in the console), from `ip`. */
  async function operatorSignedIn(server: Server, ip = '192.0.2.10') {
    const operator = await makeUser({ workspaces: [A] });
    expect(
      await asRoot('UPDATE app.users SET platform_admin = true WHERE id = $1', [operator.id]),
    ).toBe(1);
    const b = await new Browser(server, ip).start();
    expect((await b.signIn(operator.email, PASSWORD)).statusCode).toBe(200);
    later(30_000);
    await b.send('POST', '/api/auth/mfa/verify', { code: code(operator.secret) });
    return { operator, b };
  }

  /** The same session cookies, sent from another address. */
  function sameSessionFrom(b: Browser, server: Server, ip: string): Browser {
    const moved = new Browser(server, ip);
    for (const [k, v] of b.cookies) moved.cookies.set(k, v);
    return moved;
  }

  it('[PLAT-1] the console answers only a platform admin who entered it after MFA', async () => {
    const server = app();
    // Anonymous: 401.
    const anon = await new Browser(server).start();
    expect((await anon.send('GET', '/api/platform/workspaces')).statusCode).toBe(401);
    // A workspace member who is not a platform admin: 403, and cannot enter the console.
    const member = await makeUser();
    const { b: m } = await signedIn(server, member);
    expect((await m.send('GET', '/api/platform/workspaces')).statusCode).toBe(403);
    expect((await m.send('POST', '/api/auth/platform')).statusCode).toBe(403);
    // A platform admin before MFA: 403 on the console.
    const operator = await makeUser({ workspaces: [A] });
    await asRoot('UPDATE app.users SET platform_admin = true WHERE id = $1', [operator.id]);
    const pre = await new Browser(server).start();
    await pre.signIn(operator.email, PASSWORD);
    expect((await pre.send('GET', '/api/platform/workspaces')).statusCode).toBe(403);
    // After MFA but not yet in the console: 403 until they open it.
    const { b } = await signedIn(server, operator);
    expect((await b.send('GET', '/api/platform/workspaces')).statusCode).toBe(403);
    expect((await b.send('POST', '/api/auth/platform')).statusCode).toBe(204);
    expect((await b.send('GET', '/api/platform/workspaces')).statusCode).toBe(200);
    await server.close();
  });

  it('[PLAT-1] outside the allowlist the console is refused, and an empty list refuses everyone', async () => {
    const server = app();
    const { b: outside } = await operatorSignedIn(server, '198.51.100.7');
    expect((await outside.send('POST', '/api/auth/platform')).statusCode).toBe(403);
    const { b: inside } = await operatorSignedIn(server);
    expect((await inside.send('POST', '/api/auth/platform')).statusCode).toBe(204);
    // The same console session from outside the list: refused on every request.
    const moved = sameSessionFrom(inside, server, '198.51.100.7');
    expect((await moved.send('GET', '/api/platform/workspaces')).statusCode).toBe(403);
    expect((await inside.send('GET', '/api/platform/workspaces')).statusCode).toBe(200);
    await server.close();

    // PLATFORM_IP_ALLOWLIST unset: nobody, from anywhere.
    const withoutList: AuthServiceOptions = { ...serviceOptions() };
    delete withoutList.platformAllowlist;
    const closed = app(new AuthService(withoutList));
    const { b: c } = await operatorSignedIn(closed);
    expect((await c.send('POST', '/api/auth/platform')).statusCode).toBe(403);
    await closed.close();
  });

  it('[PLAT-2][PLAT-1] the platform audit answers only where every console route does', async () => {
    const server = app();
    const anon = await new Browser(server).start();
    const member = await makeUser();
    const { b: admin } = await signedIn(server, member);
    const { b: notEntered } = await operatorSignedIn(server);
    const { b: inside } = await operatorSignedIn(server);
    expect((await inside.send('POST', '/api/auth/platform')).statusCode).toBe(204);
    const outside = sameSessionFrom(inside, server, '198.51.100.7');
    for (const [who, b, status] of [
      ['nobody signed in', anon, 401],
      ['a workspace admin', admin, 403],
      ['an operator not in the console', notEntered, 403],
      ['an operator outside the allowlist', outside, 403],
      ['an operator in the console', inside, 200],
    ] as const) {
      const res = await b.send('GET', '/api/platform/audit');
      const neighbour = await b.send('GET', '/api/platform/workspaces');
      expect({ who, audit: res.statusCode, neighbour: neighbour.statusCode }).toEqual({
        who,
        audit: status,
        neighbour: status,
      });
      expect(Object.hasOwn(res.json<object>(), 'items')).toBe(status === 200);
    }
    // The database checks again: a caller who is no platform admin reads nothing.
    const reads = new PlatformConsole(main.db);
    await expect(reads.auditEvents(member.id, {}, { offset: 0, limit: 20 })).rejects.toThrow(
      /platform admin with MFA required/,
    );
    await expect(reads.countAuditEvents(member.id, {}, 10)).rejects.toThrow(
      /platform admin with MFA required/,
    );
    await server.close();
  });

  it('[PLAT-1] a spoofed X-Forwarded-For from outside the list gets 403; a trusted edge is believed', async () => {
    // Only 10.0.0.0/8 (the edge) may name the client; the browser itself is outside the list.
    const server = app(service(), '10.0.0.0/8');
    const { b } = await operatorSignedIn(server, '198.51.100.7');
    const spoofed = await b.send('POST', '/api/auth/platform', undefined, {
      headers: { 'x-forwarded-for': '192.0.2.10' },
    });
    expect(spoofed.statusCode).toBe(403);
    // Behind the trusted edge, which names the real, allowlisted client address.
    const viaEdge = sameSessionFrom(b, server, '10.0.0.5');
    const edge = await viaEdge.send('POST', '/api/auth/platform', undefined, {
      headers: { 'x-forwarded-for': '192.0.2.10' },
    });
    expect(edge.statusCode).toBe(204);
    const spoofedRead = await sameSessionFrom(viaEdge, server, '198.51.100.7').send(
      'GET',
      '/api/platform/flags',
      undefined,
      { headers: { 'x-forwarded-for': '192.0.2.10' } },
    );
    expect(spoofedRead.statusCode).toBe(403);
    await server.close();
  });

  it('[PLAT-1] a demoted platform admin is refused on the next request (ADR-061)', async () => {
    const server = app();
    const { operator, b } = await operatorSignedIn(server);
    expect((await b.send('POST', '/api/auth/platform')).statusCode).toBe(204);
    expect((await b.send('GET', '/api/platform/flags')).statusCode).toBe(200);
    await asRoot('UPDATE app.users SET platform_admin = false WHERE id = $1', [operator.id]);
    expect((await b.send('GET', '/api/platform/flags')).statusCode).toBe(403);
    await server.close();
  });

  it('[PLAT-1] GET /auth/workspaces says platform_admin only for a platform admin, read fresh (PS-034)', async () => {
    const server = app();
    const member = await makeUser({ workspaces: [A, B] });
    const { b: m } = await signedIn(server, member);
    expect((await m.send('GET', '/api/auth/workspaces')).json()).toMatchObject({
      platform_admin: false,
    });
    const { operator, b } = await operatorSignedIn(server);
    const list = await b.send('GET', '/api/auth/workspaces');
    expect(list.json()).toMatchObject({ platform_admin: true, workspaces: [{ id: A }] });
    // Demoted: the next answer says so, with no new sign-in.
    await asRoot('UPDATE app.users SET platform_admin = false WHERE id = $1', [operator.id]);
    expect((await b.send('GET', '/api/auth/workspaces')).json()).toMatchObject({
      platform_admin: false,
    });
    await server.close();
  });

  // ---- T-0507: console sign-ins are logged (S5-20261121-01, ADR-076) ----

  it('[SEC-12][PLAT-1] entering the console writes platform.console_entered with the address', async () => {
    const server = app();
    const { operator, b } = await operatorSignedIn(server, '192.0.2.44');
    const before = clock;
    expect((await b.send('POST', '/api/auth/platform')).statusCode).toBe(204);
    const rows = await asRootRows<{ action: string; ip: string; at: Date; ws: string | null }>(
      `SELECT action, host(ip) AS ip, occurred_at AS at, target_workspace_id AS ws
         FROM app.platform_audit_events WHERE user_id = $1 ORDER BY occurred_at`,
      [operator.id],
    );
    expect(rows).toEqual([
      { action: 'platform.console_entered', ip: '192.0.2.44', at: before, ws: null },
    ]);
    // A refused entry (outside the list) writes nothing.
    const { operator: outsider, b: out } = await operatorSignedIn(server, '198.51.100.9');
    expect((await out.send('POST', '/api/auth/platform')).statusCode).toBe(403);
    expect(
      await asRootRows('SELECT 1 FROM app.platform_audit_events WHERE user_id = $1', [outsider.id]),
    ).toEqual([]);
    await server.close();
  });

  it('[SEC-12] a sign-in that ends at the picker records auth.login per person', async () => {
    const server = app();
    const user = await makeUser({ workspaces: [A, B] });
    const { next } = await signedIn(server, user);
    expect(next).toBe('workspace_picker');
    expect((await authEvents(user.id)).filter((e) => e.action === 'auth.login')).toHaveLength(1);
    // One workspace: the sign-in is recorded in that workspace instead, not per person.
    const single = await makeUser({ workspaces: [A] });
    expect((await signedIn(server, single)).next).toBe('app');
    expect((await authEvents(single.id)).filter((e) => e.action === 'auth.login')).toEqual([]);
    await server.close();
  });

  it('[PLAT-1] a console session idle for 30 minutes is ended (ADR-076)', async () => {
    const server = app();
    const { b } = await operatorSignedIn(server);
    expect((await b.send('POST', '/api/auth/platform')).statusCode).toBe(204);
    later(29 * 60_000);
    expect((await b.send('GET', '/api/platform/flags')).statusCode).toBe(200);
    later(30 * 60_000);
    expect((await b.send('GET', '/api/platform/flags')).statusCode).toBe(401);
    await server.close();
  });

  it('[PLAT-2] suspend stops sign-in to that workspace at once; reactivate lets it back', async () => {
    const server = app();
    const { b: op } = await operatorSignedIn(server);
    expect((await op.send('POST', '/api/auth/platform')).statusCode).toBe(204);
    const created = await op.send('POST', '/api/platform/workspaces', { name: 'Suspend me' });
    const ws = created.json<{ id: string }>().id;
    const user = await makeUser({ workspaces: [ws, B] });
    const { b } = await signedIn(server, user);
    expect((await b.send('POST', '/api/auth/workspace', { workspaceId: ws })).statusCode).toBe(204);
    expect((await b.send('GET', '/api/companies')).statusCode).toBe(200);

    const suspended = await op.send('POST', `/api/platform/workspaces/${ws}/suspend`);
    expect(suspended.statusCode).toBe(202);
    expect(suspended.json()).toEqual({ id: ws, status: 'suspended' });
    // The live session has ended, and a new sign-in cannot pick that workspace.
    expect((await b.send('GET', '/api/companies')).statusCode).toBe(401);
    const { b: again } = await signedIn(server, user);
    const picker = await again.send('GET', '/api/auth/workspaces');
    expect(picker.json<{ workspaces: { id: string }[] }>().workspaces.map((w) => w.id)).toEqual([
      B,
    ]);
    expect((await again.send('POST', '/api/auth/workspace', { workspaceId: ws })).statusCode).toBe(
      403,
    );
    // Suspending twice is a conflict; reactivating lets the user in again.
    expect((await op.send('POST', `/api/platform/workspaces/${ws}/suspend`)).statusCode).toBe(409);
    expect((await op.send('POST', `/api/platform/workspaces/${ws}/reactivate`)).statusCode).toBe(
      202,
    );
    expect((await again.send('POST', '/api/auth/workspace', { workspaceId: ws })).statusCode).toBe(
      204,
    );
    // Both moves are in the workspace's own audit log, by the platform actor.
    const audit = await asRootRows<{ actor_kind: string; after: { status: string } }>(
      `SELECT actor_kind, after FROM app.audit_events
        WHERE workspace_id = $1 AND action = 'workspace.status_changed' ORDER BY occurred_at`,
      [ws],
    );
    expect(audit.map((r) => [r.actor_kind, r.after.status])).toEqual([
      ['platform', 'suspended'],
      ['platform', 'active'],
    ]);
    await server.close();
  });

  it('[PLAT-2] archive is final: it queues the closure once; reactivate, suspend and invites answer 409', async () => {
    const server = app();
    const { b: op } = await operatorSignedIn(server);
    expect((await op.send('POST', '/api/auth/platform')).statusCode).toBe(204);
    const created = await op.send('POST', '/api/platform/workspaces', { name: 'Archive me' });
    const ws = created.json<{ id: string }>().id;
    const pending = await op.send('POST', `/api/platform/workspaces/${ws}/invites`, {
      email: 'pending@example.test',
    });
    expect(pending.statusCode).toBe(201);
    expect((await op.send('POST', `/api/platform/workspaces/${ws}/suspend`)).statusCode).toBe(202);
    expect((await op.send('POST', `/api/platform/workspaces/${ws}/archive`)).statusCode).toBe(202);
    // Its open invite ended with it: nobody can join after the closure.
    const invites = await asRootRows<{ revoked: boolean }>(
      'SELECT revoked_at IS NOT NULL AS revoked FROM app.invites WHERE id = $1',
      [pending.json<{ id: string }>().id],
    );
    expect(invites).toEqual([{ revoked: true }]);
    expect(consoleJobs.filter((j) => j.workspaceId === ws)).toEqual([
      { type: 'workspace.close', workspaceId: ws, key: `closure:${ws}` },
    ]);
    for (const action of ['reactivate', 'suspend', 'archive']) {
      const res = await op.send('POST', `/api/platform/workspaces/${ws}/${action}`);
      expect({ action, status: res.statusCode }).toEqual({ action, status: 409 });
    }
    const modules = await op.send('PUT', `/api/platform/workspaces/${ws}/modules`, {
      website_connector: true,
    });
    expect(modules.statusCode).toBe(409);
    const invite = await op.send('POST', `/api/platform/workspaces/${ws}/invites`, {
      email: 'late@example.test',
    });
    expect(invite.statusCode).toBe(409);
    const company = await op.send('POST', `/api/platform/workspaces/${ws}/companies`, {
      legal_name: 'Late Ltd',
      trading_name: 'Late',
      registered_address: address,
    });
    expect(company.statusCode).toBe(409);
    const missing = await op.send('POST', `/api/platform/workspaces/${randomUUID()}/archive`);
    expect(missing.statusCode).toBe(404);
    await server.close();
  });

  it('[PLAT-2] the incident banner reaches every session; flags and modules are audited', async () => {
    const server = app();
    const { operator, b: op } = await operatorSignedIn(server);
    expect((await op.send('POST', '/api/auth/platform')).statusCode).toBe(204);
    const set = await op.send('PUT', '/api/platform/incident-banner', {
      message: 'Amazon order sync is delayed',
      severity: 'warning',
    });
    expect(set.statusCode).toBe(200);
    const withAddress = await op.send('PUT', '/api/platform/incident-banner', {
      message: 'Mail ops@example.test',
      severity: 'info',
    });
    expect(withAddress.statusCode).toBe(400);
    const user = await makeUser();
    const { b } = await signedIn(server, user);
    expect((await b.send('GET', '/api/auth/session')).json()).toMatchObject({
      incident: { message: 'Amazon order sync is delayed', severity: 'warning' },
    });
    expect((await op.send('DELETE', '/api/platform/incident-banner')).statusCode).toBe(204);
    expect((await b.send('GET', '/api/auth/session')).json()).toMatchObject({ incident: null });

    const flags = await op.send('PUT', '/api/platform/flags', { public_signup: true });
    expect(flags.json()).toMatchObject({ public_signup: true });
    await op.send('PUT', '/api/platform/flags', { public_signup: false });
    const toggled = await op.send('PUT', `/api/platform/workspaces/${B}/modules`, {
      website_connector: true,
    });
    expect(toggled.statusCode).toBe(200);
    expect(toggled.json()).toEqual({ website_connector: true, advertising: false });
    // ADS-1: only the module named changes, and naming none is refused.
    const ads = await op.send('PUT', `/api/platform/workspaces/${B}/modules`, {
      advertising: true,
    });
    expect(ads.json()).toEqual({ website_connector: true, advertising: true });
    const none = await op.send('PUT', `/api/platform/workspaces/${B}/modules`, {});
    expect(none.statusCode).toBe(400);
    await op.send('PUT', `/api/platform/workspaces/${B}/modules`, { advertising: false });
    await setModule(B, false);
    const rows = await asRootRows<{ action: string; params: Record<string, unknown> }>(
      `SELECT action, params FROM app.platform_audit_events
        WHERE user_id = $1 ORDER BY occurred_at, id`,
      [operator.id],
    );
    expect(rows.map((r) => r.action).sort()).toEqual(
      [
        // Entering the console is on record too (T-0507, ADR-076).
        'platform.console_entered',
        'platform.incident_set',
        'platform.incident_cleared',
        'platform.flag_changed',
        'platform.flag_changed',
        'workspace.module_changed',
        'workspace.module_changed',
        'workspace.module_changed',
      ].sort(),
    );
    expect(rows.find((r) => r.action === 'platform.incident_set')?.params).toEqual({
      severity: 'warning',
      length: 28,
    });
    // The clock stands still here, so these three have no order of their own.
    const modules = rows.filter((r) => r.action === 'workspace.module_changed');
    expect(
      modules.map((r) => `${String(r.params.module)}:${String(r.params.enabled)}`).sort(),
    ).toEqual(['advertising:false', 'advertising:true', 'website_connector:true']);
    // AUD-1: the workspace's own log says what it was before.
    const own = await asRootRows<{ before: unknown; after: unknown }>(
      `SELECT before, after FROM app.audit_events
        WHERE workspace_id = $1 AND action = 'workspace.module_changed'
          AND after ->> 'module' = 'advertising' ORDER BY after ->> 'enabled'`,
      [B],
    );
    expect(own).toEqual([
      { before: { enabled: true }, after: { module: 'advertising', enabled: false } },
      { before: { enabled: false }, after: { module: 'advertising', enabled: true } },
    ]);
    await server.close();
  });

  it('[PLAT-2] the credential-expiry calendar lists what expires within the window, never a value', async () => {
    const server = app();
    const { b: op } = await operatorSignedIn(server);
    expect((await op.send('POST', '/api/auth/platform')).statusCode).toBe(204);
    const value = `${randomUUID()}-SECRET-VALUE`;
    await tenancy.runWorkspace({ workspaceId: A }, (ctx) =>
      withTenantTransaction(main.db, ctx, (trx) =>
        new CredentialRepository({ keyring, logger }).store(
          trx,
          ctx,
          { kind: 'evri.api_key' },
          'current',
          new Secret(value),
          { expiresAt: new Date(clock.getTime() + 10 * DAY) },
        ),
      ),
    );
    const within = await op.send('GET', '/api/platform/credential-expiry?within_days=30');
    expect(within.json()).toEqual({
      items: [
        {
          workspace_id: A,
          channel_account_id: null,
          kind: 'evri.api_key',
          slot: 'current',
          expires_at: new Date(clock.getTime() + 10 * DAY).toISOString(),
        },
      ],
    });
    expect(within.body).not.toContain(value);
    const sooner = await op.send('GET', '/api/platform/credential-expiry?within_days=5');
    expect(sooner.json()).toEqual({ items: [] });
    await server.close();
  });

  it('[PLAT-2][AMZ-2][AMZ-10] the console shows Amazon authorisations out of 25 and the LWA secret dates, never a value', async () => {
    const server = app(service());
    const { b: m } = await signedIn(server, await makeUser());
    expect((await m.send('GET', '/api/platform/amazon-app')).statusCode).toBe(403);
    const { b: op } = await operatorSignedIn(server);
    expect((await op.send('POST', '/api/auth/platform')).statusCode).toBe(204);
    const value = `SECRETMARK-${randomUUID()}`;
    expect(
      (
        await op.send('PUT', '/api/platform/app-secrets/amazon.lwa_client_secret/current', {
          value,
        })
      ).statusCode,
    ).toBe(204);
    const res = await op.send('GET', '/api/platform/amazon-app');
    expect(res.statusCode).toBe(200);
    expect(res.body).not.toContain(value);
    const day = (n: number) => new Date(clock.getTime() + n * 86_400_000).toISOString();
    expect(res.json()).toEqual({
      authorisations: { used: expect.any(Number) as number, limit: 25, warn_at: 20 },
      lwa_secret: {
        current: {
          set_at: clock.toISOString(),
          expires_at: day(180),
          reminders_at: [day(150), day(165), day(173)],
        },
        next: null,
      },
    });
    await server.close();
  });

  it('[PLAT-4] app secrets are write-only: no route, log or audit row ever holds a value', async () => {
    const lines: string[] = [];
    const captured = createLogger({
      service: 'test',
      version: '0',
      destination: { write: (line: string) => lines.push(line) },
    });
    const server = app(service(), undefined, captured);
    const member = await makeUser();
    const { b: m } = await signedIn(server, member);
    const value = `SECRETMARK-${randomUUID()}`;
    expect(
      (await m.send('PUT', '/api/platform/app-secrets/amazon.lwa_client_secret/current', { value }))
        .statusCode,
    ).toBe(403);
    expect((await m.send('GET', '/api/platform/app-secrets')).statusCode).toBe(403);

    const { operator, b: op } = await operatorSignedIn(server);
    expect((await op.send('POST', '/api/auth/platform')).statusCode).toBe(204);
    const answers: string[] = [];
    const call = async (method: 'GET' | 'POST' | 'PUT', url: string, body?: object) => {
      const res = await op.send(method, url, body);
      answers.push(res.body, JSON.stringify(res.headers));
      return res;
    };
    expect(
      (await call('PUT', '/api/platform/app-secrets/amazon.lwa_client_secret/current', { value }))
        .statusCode,
    ).toBe(204);
    expect(
      (
        await call('PUT', '/api/platform/app-secrets/amazon.lwa_client_secret/next', {
          value: `${value}-next`,
        })
      ).statusCode,
    ).toBe(204);
    // An unknown name, a bad slot and an oversized value: refused, and nothing is echoed.
    expect(
      (await call('PUT', '/api/platform/app-secrets/amazon.unknown/current', { value })).statusCode,
    ).toBe(400);
    expect(
      (await call('PUT', '/api/platform/app-secrets/ads.client_id/later', { value })).statusCode,
    ).toBe(400);
    expect(
      (
        await call('PUT', '/api/platform/app-secrets/ads.client_id/current', {
          value: value.repeat(200),
        })
      ).statusCode,
    ).toBe(400);
    const list = await call('GET', '/api/platform/app-secrets');
    expect(
      list
        .json<{ items: { name: string }[] }>()
        .items.find((s) => s.name === 'amazon.lwa_client_secret'),
    ).toEqual({
      name: 'amazon.lwa_client_secret',
      current: { set_at: clock.toISOString() },
      next: { set_at: clock.toISOString() },
    });
    // The LWA client secret's 180-day expiry is on the credential calendar (AMZ-10, PLAT-2).
    const expiry = await call('GET', '/api/platform/credential-expiry?within_days=365');
    expect(
      expiry.json<{ items: { kind: string; workspace_id: string | null }[] }>().items,
    ).toContainEqual(
      expect.objectContaining({
        kind: 'amazon.lwa_client_secret',
        workspace_id: null,
        slot: 'current',
      }),
    );
    expect(
      (await call('POST', '/api/platform/app-secrets/amazon.lwa_client_secret/promote')).statusCode,
    ).toBe(204);
    expect(
      (await call('POST', '/api/platform/app-secrets/amazon.lwa_client_secret/promote')).statusCode,
    ).toBe(409);
    expect(
      (await new AppSecretStore(main.db, platformKeys).get('amazon.lwa_client_secret'))?.reveal(),
    ).toBe(`${value}-next`);

    // The marker scan: no answer, log line or audit row holds the value.
    const audit = await asRootRows<{ params: unknown }>(
      'SELECT params FROM app.platform_audit_events WHERE user_id = $1',
      [operator.id],
    );
    expect(audit).toContainEqual({ params: { name: 'amazon.lwa_client_secret', slot: 'current' } });
    expect(
      scanTextForMarkers([...answers, ...lines, JSON.stringify(audit)], 'SECRETMARK-'),
    ).toEqual([]);
    expect(lines.some((l) => l.includes('app_secret.set'))).toBe(true);
    await server.close();
  });
});

/** RFC 4648 base32 (the enrolment's typed secret) back to bytes. */
function base32Decode(text: string): Uint8Array {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  let bits = 0;
  let value = 0;
  const out: number[] = [];
  for (const ch of text) {
    value = (value << 5) | alphabet.indexOf(ch);
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 255);
      bits -= 8;
    }
  }
  return Uint8Array.from(out);
}
