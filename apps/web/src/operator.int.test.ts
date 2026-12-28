import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { generateKekLine, parseKeyring } from '@omnibridge/crypto';
import {
  AccessReviewRepository,
  AmazonAppCount,
  AppSecretStore,
  AuditLog,
  AuthStore,
  ChannelAccountRepository,
  CompanyRepository,
  createMainDb,
  endAllAds,
  InviteRepository,
  MemberAccessRepository,
  MembershipRepository,
  migrateMain,
  OperatorAccounts,
  PlatformConsole,
  Tenancy,
  UserRepository,
  WorkspaceRepository,
  type MainDbHandle,
} from '@omnibridge/db';
import { createLogger } from '@omnibridge/logger';
import { startRoleCluster, type RoleCluster } from '@omnibridge/testkit';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildWebApp } from './app.ts';
import { DEV_ONLY_DEMO_OPERATOR, seedDemoOperator } from './auth/dev-seed.ts';
import { parseIpAllowlist } from './auth/ip-allowlist.ts';
import { Passwords } from './auth/passwords.ts';
import { PlatformKeys } from './auth/platform-keys.ts';
import { AuthService } from './auth/service.ts';
import { totpCode, totpStep } from './auth/totp.ts';
import { operatorCommand } from './operator-command.ts';

const ORIGIN = 'https://app.omnibridge.test';
const TERMS = '2026-11-15';
const IP = '192.0.2.10';
const PASSWORD = 'tangerine harbour lantern 47';
const HOUR = 3_600_000;

/**
 * T-2203 (ADR-107): the first operator. The database starts with no user and no workspace at all,
 * as the live one will, and nothing here sets a flag by hand: the command does it all.
 */
describe('the operator command, from an empty database (PLAT-1, USR-7)', () => {
  let cluster: RoleCluster;
  let web: MainDbHandle;
  let ownerDb: MainDbHandle;
  let root: pg.Client;
  let store: AuthStore;
  let tenancy: Tenancy;
  let server: ReturnType<typeof buildWebApp>;
  let platformKeys: PlatformKeys;
  let clock = new Date('2026-12-22T09:00:00.000Z');
  const logged: string[] = [];
  const mailed: unknown[] = [];
  const keyring = parseKeyring('secrets', generateKekLine(1));
  const hmacKey = Buffer.alloc(32, 9);
  const later = (ms: number) => {
    clock = new Date(clock.getTime() + ms);
  };

  /** Runs the command as its container does, but in this process: logged in as ob_owner. */
  async function operator(...argv: string[]) {
    const out: string[] = [];
    const code = await operatorCommand(argv, {
      accounts: new OperatorAccounts(ownerDb.db),
      endAllAds: (at) => endAllAds(ownerDb.db, at),
      appOrigin: ORIGIN,
      now: () => clock,
      print: (line) => out.push(line),
    });
    const text = out.join('\n');
    const token = /https:\/\/\S+\/reset-password\?token=([\w-]+)/.exec(text)?.[1] ?? '';
    return { code, text, token };
  }

  const rows = async <T>(text: string, values: unknown[] = []) =>
    (await root.query(text, values)).rows as T[];

  const flag = async (email: string) =>
    (
      await rows<{ platform_admin: boolean }>(
        'SELECT platform_admin FROM app.users WHERE email = $1',
        [email],
      )
    )[0]?.platform_admin;

  /** A browser: cookies, Origin and the echoed CSRF cookie. */
  function browser() {
    const cookies = new Map<string, string>();
    const send = async (method: 'GET' | 'POST', url: string, payload?: object) => {
      const csrf = cookies.get('__Host-ob_csrf');
      const res = await server.inject({
        method,
        url: `/api${url}`,
        remoteAddress: IP,
        headers: {
          origin: ORIGIN,
          cookie: [...cookies].map(([k, v]) => `${k}=${v}`).join('; '),
          ...(csrf === undefined ? {} : { 'x-csrf-token': csrf }),
          ...(payload === undefined ? {} : { 'content-type': 'application/json' }),
        },
        ...(payload === undefined ? {} : { payload: JSON.stringify(payload) }),
      });
      for (const line of [res.headers['set-cookie'] ?? []].flat()) {
        const [pair = ''] = line.split(';');
        const at = pair.indexOf('=');
        if (/Max-Age=0/i.test(line)) cookies.delete(pair.slice(0, at));
        else cookies.set(pair.slice(0, at), pair.slice(at + 1));
      }
      return res;
    };
    return { send };
  }
  type Page = ReturnType<typeof browser>;

  async function setPassword(token: string, password = PASSWORD) {
    const b = browser();
    await b.send('GET', '/auth/csrf');
    return b.send('POST', '/auth/password/reset', { token, password });
  }

  /** Password, then a first two-step set-up, the terms, and the console. */
  async function firstSignIn(email: string): Promise<{ b: Page; secret: Buffer }> {
    const b = browser();
    await b.send('GET', '/auth/csrf');
    const first = await b.send('POST', '/auth/sign-in', { email, password: PASSWORD });
    expect(first.json()).toEqual({ next: 'mfa_setup' });
    const enrol = await b.send('POST', '/auth/mfa/enrolment');
    const secret = base32Decode(enrol.json<{ secret: string }>().secret.replaceAll(' ', ''));
    later(30_000);
    const confirm = await b.send('POST', '/auth/mfa/enrolment/confirm', {
      code: totpCode(secret, totpStep(clock)),
    });
    expect(confirm.json<{ recoveryCodes: string[] }>().recoveryCodes).toHaveLength(10);
    expect((await b.send('POST', '/auth/terms', { version: TERMS })).statusCode).toBeLessThan(300);
    return { b, secret };
  }

  async function newOperator(name: string) {
    const email = `${name}@example.test`;
    const added = await operator('add', '--email', email, '--name', 'Olive Operator');
    expect({ code: added.code, text: added.text }).toMatchObject({ code: 0 });
    expect((await setPassword(added.token)).statusCode).toBe(204);
    const { b, secret } = await firstSignIn(email);
    expect((await b.send('POST', '/auth/platform')).statusCode).toBe(204);
    return { email, b, secret };
  }

  /** A workspace made in the console, with an open invite whose token the test holds. */
  async function invitedWorkspace(b: Page) {
    const created = await b.send('POST', '/platform/workspaces', { name: 'Example client' });
    expect(created.statusCode).toBe(201);
    const workspaceId = created.json<{ id: string }>().id;
    const invite = async (email: string) => {
      const res = await b.send('POST', `/platform/workspaces/${workspaceId}/invites`, { email });
      expect(res.statusCode).toBe(201);
      const token = randomBytes(32).toString('base64url');
      // What the worker does as it mails the link.
      await tenancy.runWorkspace({ workspaceId }, (ctx) =>
        new InviteRepository(web.db).setToken(
          ctx,
          res.json<{ id: string }>().id,
          createHash('sha256').update(token).digest(),
        ),
      );
      return { token, id: res.json<{ id: string }>().id };
    };
    const listed = async () =>
      (await b.send('GET', '/platform/workspaces'))
        .json<{ items: { id: string; counts: Record<string, number | null> }[] }>()
        .items.find((w) => w.id === workspaceId);
    return { workspaceId, invite, listed };
  }

  beforeAll(async () => {
    cluster = await startRoleCluster('db-main', 'omnibridge', ['ob_owner', 'ob_app']);
    await migrateMain(cluster.connection('ob_owner'));
    web = createMainDb({ ...cluster.connection('ob_app'), max: 6 });
    ownerDb = createMainDb({ ...cluster.connection('ob_owner'), max: 1 });
    root = new pg.Client({ connectionString: cluster.container.getConnectionUri() });
    await root.connect();
    store = new AuthStore(web.db);
    tenancy = new Tenancy(web.db);
    platformKeys = new PlatformKeys(store, keyring);
    const logger = createLogger({
      service: 'test',
      version: '0',
      destination: {
        write: (line: string) => {
          logged.push(line);
          return true;
        },
      },
    });
    const checks = { dbMain: () => Promise.resolve(true), dbPii: () => Promise.resolve(true) };
    const secrets = new AppSecretStore(web.db, platformKeys);
    server = buildWebApp({
      logger,
      version: '0',
      checks,
      tenancy,
      directory: {
        workspaces: new WorkspaceRepository(web.db),
        companies: new CompanyRepository(web.db),
      },
      audit: new AuditLog(web.db),
      auth: new AuthService({
        store,
        passwords: new Passwords(),
        platformKeys,
        tenancy,
        companies: new CompanyRepository(web.db),
        accounts: new ChannelAccountRepository(web.db),
        audit: new AuditLog(web.db),
        notifier: {
          locked: () => Promise.resolve(),
          passwordReset: (input) => {
            mailed.push(input);
            return Promise.resolve();
          },
          invite: () => Promise.resolve(),
        },
        logger,
        hmacKey,
        origins: [ORIGIN],
        termsVersion: TERMS,
        now: () => clock,
        platformAllowlist: parseIpAllowlist('192.0.2.0/24'),
        incidentBanner: () => new PlatformConsole(web.db).incidentBanner(),
      }),
      people: {
        members: new MemberAccessRepository(web.db),
        invites: new InviteRepository(web.db),
        reviews: new AccessReviewRepository(web.db),
        workspaces: new WorkspaceRepository(web.db),
        store,
        notifier: { invite: () => Promise.resolve() },
        audit: new AuditLog(web.db),
        console: new PlatformConsole(web.db),
        notices: { resolve: () => Promise.resolve(false) },
        tenancy,
        now: () => clock,
      },
      platform: {
        console: new PlatformConsole(web.db),
        secrets,
        amazonApp: { count: new AmazonAppCount(web.db), secrets },
        queue: { send: () => Promise.resolve({ id: randomUUID(), created: true }) },
        audit: new AuditLog(web.db),
        tenancy,
        checks,
        version: '0',
        logger,
        now: () => clock,
      },
    });
  }, 300_000);

  afterAll(async () => {
    await server.close();
    await root.end();
    await ownerDb.destroy();
    await web.destroy();
    await cluster.container.stop();
  });

  it('[PLAT-1][USR-4][USR-7] from nothing: the command, the link, two-step sign-in, the console, a workspace and its admin’s invite', async () => {
    expect(await rows('SELECT 1 FROM app.users')).toEqual([]);
    expect(await rows('SELECT 1 FROM app.workspaces')).toEqual([]);

    const added = await operator('add', '--email', ' First.Op@Example.test ', '--name', 'Olive O');
    expect(added.code).toBe(0);
    expect(added.text).toContain('30 minutes');
    // The operator has the flag and no workspace, and no password until the link is used.
    expect(await flag('first.op@example.test')).toBe(true);
    expect(await rows('SELECT 1 FROM app.memberships')).toEqual([]);
    expect(await rows('SELECT 1 FROM app.user_auth')).toEqual([]);

    expect((await setPassword(added.token)).statusCode).toBe(204);
    // Two-step sign-in is not optional: the password alone opens nothing.
    const half = browser();
    await half.send('GET', '/auth/csrf');
    await half.send('POST', '/auth/sign-in', {
      email: 'first.op@example.test',
      password: PASSWORD,
    });
    expect((await half.send('POST', '/auth/platform')).statusCode).toBe(401);

    const { b } = await firstSignIn('first.op@example.test');
    expect((await b.send('POST', '/auth/platform')).statusCode).toBe(204);
    const ws = await invitedWorkspace(b);
    const { token } = await ws.invite('first.admin@example.test');
    const joined = browser();
    await joined.send('GET', '/auth/csrf');
    expect(
      (
        await joined.send('POST', '/auth/invites/accept', {
          token,
          name: 'Faye First',
          password: 'lantern orchard copper 17',
        })
      ).statusCode,
    ).toBe(200);
    expect((await ws.listed())?.counts).toMatchObject({ users: 1, open_invites: 0 });
  });

  it('[PLAT-1][USR-7] the link works once, for 30 minutes, and is in no log, row or audit entry', async () => {
    const added = await operator('add', '--email', 'once@example.test', '--name', 'Once');
    expect((await setPassword(added.token)).statusCode).toBe(204);
    expect((await setPassword(added.token, 'copper orchard lantern 18')).statusCode).toBe(404);

    const stale = await operator('new-link', '--email', 'once@example.test');
    later(HOUR);
    expect((await setPassword(stale.token)).statusCode).toBe(404);

    // Only the newest link works.
    const older = await operator('new-link', '--email', 'once@example.test');
    const newest = await operator('new-link', '--email', 'once@example.test');
    expect((await setPassword(older.token)).statusCode).toBe(404);
    expect((await setPassword(newest.token, 'copper orchard lantern 19')).statusCode).toBe(204);

    const kept = JSON.stringify([
      await rows('SELECT encode(token_hash, $1) AS h FROM app.password_resets', ['base64']),
      await rows('SELECT action, params FROM app.platform_audit_events'),
      logged,
    ]);
    for (const { token } of [added, stale, older, newest]) {
      expect(token.length).toBeGreaterThan(40);
      expect(kept).not.toContain(token);
    }
  });

  it('[PLAT-1] a normal user’s email is refused, whatever the command, and nothing changes', async () => {
    const workspaceId = randomUUID();
    const userId = randomUUID();
    const email = 'member@example.test';
    await tenancy.run({ workspaceId, companyIds: [], userId }, async (ctx) => {
      await new WorkspaceRepository(web.db).create(ctx, { name: 'Members' });
      await new UserRepository(web.db).create(ctx, { id: userId, email, name: 'Mo Member' });
      await new MembershipRepository(web.db).add(ctx, { userId, role: 'member' });
    });
    for (const argv of [
      ['add', '--email', email, '--name', 'Mo Member'],
      ['new-link', '--email', email],
      ['new-link', '--email', email, '--reset-two-step'],
      ['remove', '--email', email],
    ]) {
      const refused = await operator(...argv);
      expect({ argv, code: refused.code, token: refused.token }).toEqual({
        argv,
        code: 1,
        token: '',
      });
    }
    // Also once they left their workspace: still nobody the command made.
    await rows('DELETE FROM app.memberships WHERE user_id = $1', [userId]);
    expect((await operator('add', '--email', email, '--name', 'Mo Member')).code).toBe(1);
    expect(await flag(email)).toBe(false);
    expect(await rows('SELECT 1 FROM app.password_resets WHERE user_id = $1', [userId])).toEqual(
      [],
    );
    expect(
      await rows('SELECT 1 FROM app.platform_audit_events WHERE user_id = $1', [userId]),
    ).toEqual([]);
  });

  it('[PLAT-1][TEN-7] a refused command leaves one audit row: the reason, and no email', async () => {
    const op = await newOperator('refused');
    await rows('DELETE FROM app.platform_operator_refusals');
    const refusals = [
      { argv: ['add', '--email', op.email, '--name', 'Olive Again'], reason: 'already_operator' },
      { argv: ['new-link', '--email', 'nobody@example.test'], reason: 'not_operator' },
      { argv: ['remove', '--email', 'nobody@example.test'], reason: 'not_operator' },
    ];
    for (const { argv } of refusals) expect((await operator(...argv)).code).toBe(1);
    const left = await rows<{ command: string }>(
      'SELECT to_jsonb(r) - ARRAY[$1, $2] AS row FROM app.platform_operator_refusals r ORDER BY command',
      ['id', 'occurred_at'],
    );
    // The whole row, so a column that could hold an email or a user would show here.
    expect(left).toEqual(
      refusals.map(({ argv, reason }) => ({ row: { command: argv[0], reason } })),
    );
    // Every other operator action still names a user, and no app role reads or writes a refusal.
    await expect(
      rows(`INSERT INTO app.platform_audit_events (occurred_at, action)
              VALUES (now(), 'operator.added')`),
    ).rejects.toThrow(/not-null constraint/);
    const { rows: rights } = await web.pool.query<{ any: boolean }>(
      `SELECT has_table_privilege(current_user, 'app.platform_operator_refusals',
                                  'SELECT, INSERT, UPDATE, DELETE') AS any`,
    );
    expect(rights).toEqual([{ any: false }]);
  });

  it('[PLAT-1] wrong or missing words are refused with how to use it, and write nothing', async () => {
    const before = await rows('SELECT id FROM app.users ORDER BY id');
    for (const argv of [
      [],
      ['promote', '--email', 'x@example.test'],
      ['add', '--email', 'x@example.test'],
      ['add', '--email', 'not an email', '--name', 'X'],
      ['add', '--email', 'x@example.test', '--name', '   '],
      ['remove'],
      ['remove', '--email', 'x@example.test', '--force'],
    ]) {
      const res = await operator(...argv);
      expect({ argv, code: res.code }).toEqual({ argv, code: 2 });
      expect(res.text).toMatch(/operator add --email/);
    }
    expect((await operator('remove', '--email', 'nobody@example.test')).code).toBe(1);
    expect(await rows('SELECT id FROM app.users ORDER BY id')).toEqual(before);
  });

  it('[PLAT-1][USR-4] a lost phone: a new link that clears two-step sign-in ends the sessions and the old password too', async () => {
    const op = await newOperator('lost.phone');
    // Without the option, two-step sign-in stays as it is.
    expect((await operator('new-link', '--email', op.email)).code).toBe(0);
    expect((await op.b.send('GET', '/platform/workspaces')).statusCode).toBe(200);

    const reset = await operator('new-link', '--email', op.email, '--reset-two-step');
    expect(reset.code).toBe(0);
    expect((await op.b.send('GET', '/platform/workspaces')).statusCode).toBe(401);
    // Whoever knows the old password cannot set up a phone of their own first.
    const old = browser();
    await old.send('GET', '/auth/csrf');
    expect(
      (await old.send('POST', '/auth/sign-in', { email: op.email, password: PASSWORD })).statusCode,
    ).toBe(401);
    later(HOUR / 60);
    // The last 10 passwords still count (USR-3).
    expect((await setPassword(reset.token)).statusCode).toBe(422);
    const next = 'copper orchard lantern 20';
    expect((await setPassword(reset.token, next)).statusCode).toBe(204);
    const b = browser();
    await b.send('GET', '/auth/csrf');
    expect(
      (await b.send('POST', '/auth/sign-in', { email: op.email, password: next })).json(),
    ).toEqual({ next: 'mfa_setup' });
  });

  it('[PLAT-1] removing an operator takes the flag, the sessions and an open link; each step is audited', async () => {
    const op = await newOperator('leaving');
    const open = await operator('new-link', '--email', op.email);
    const removed = await operator('remove', '--email', op.email);
    expect(removed.code).toBe(0);
    expect(await flag(op.email)).toBe(false);
    expect((await op.b.send('GET', '/platform/workspaces')).statusCode).toBe(401);
    expect((await setPassword(open.token, 'copper orchard lantern 21')).statusCode).toBe(404);
    expect((await operator('remove', '--email', op.email)).code).toBe(1);

    const audit = await rows<{ action: string; params: object }>(
      `SELECT e.action, e.params FROM app.platform_audit_events e
         JOIN app.users u ON u.id = e.user_id
        WHERE u.email = $1 AND e.action LIKE 'operator.%' ORDER BY e.occurred_at, e.id`,
      [op.email],
    );
    expect(audit.map((a) => a.action).sort()).toEqual([
      'operator.added',
      'operator.link_created',
      'operator.removed',
    ]);
    expect(audit.every((a) => JSON.stringify(a.params).includes('operator_command'))).toBe(true);
    expect(JSON.stringify(audit)).not.toContain('@');

    // They can come back, from the start: a new link, and two-step sign-in set up again.
    const back = await operator('add', '--email', op.email, '--name', 'Olive Again');
    expect(back.code).toBe(0);
    expect(await flag(op.email)).toBe(true);
    expect((await operator('add', '--email', op.email, '--name', 'Olive Again')).code).toBe(1);
  });

  it('[PLAT-1] no login but the owner’s can use the command, and the owner’s policy opens for nobody else', async () => {
    const asWeb = new OperatorAccounts(web.db);
    await expect(asWeb.add({ email: 'web@example.test', name: 'Web' }, clock)).rejects.toThrow(
      /permission denied|row-level security/,
    );
    const { rows: policy } = await root.query<{ qual: string; with_check: string }>(
      `SELECT qual, with_check FROM pg_policies
        WHERE schemaname = 'app' AND tablename = 'users' AND policyname = 'users_operator_command'`,
    );
    expect(policy[0]?.qual).toMatch(/SESSION_USER = 'ob_owner'/i);
    expect(policy[0]?.with_check).toMatch(/SESSION_USER = 'ob_owner'/i);
  });

  it('[AUD-1][PLAT-2] the platform audit says who made a workspace, its first companies and its first admin’s invite, by IDs only', async () => {
    const op = await newOperator('makes.clients');
    const ws = await invitedWorkspace(op.b);
    const company = await op.b.send('POST', `/platform/workspaces/${ws.workspaceId}/companies`, {
      legal_name: 'Example Two Ltd',
      trading_name: 'Example Two',
      registered_address: { line1: '1 Example Street', city: 'Testville', postcode: 'TE1 1ST' },
    });
    const companyId = company.json<{ id: string }>().id;
    const invite = await ws.invite('second.client@example.test');
    // One that is refused leaves nothing.
    const path = `/platform/workspaces/${randomUUID()}`;
    expect(
      (await op.b.send('POST', `${path}/invites`, { email: 'x@example.test' })).statusCode,
    ).toBe(404);

    const made = await rows(
      `SELECT e.action, e.params, u.email, e.ip IS NOT NULL AS ip
         FROM app.platform_audit_events e JOIN app.users u ON u.id = e.user_id
        WHERE e.target_workspace_id = $1 ORDER BY e.action`,
      [ws.workspaceId],
    );
    const by = { email: op.email, ip: true };
    expect(made).toEqual([
      { action: 'company.created', params: { company_id: companyId }, ...by },
      { action: 'workspace.created', params: {}, ...by },
      { action: 'workspace.first_admin_invited', params: { invite_id: invite.id }, ...by },
    ]);
    // The console's page shows them with the same IDs.
    const page = await op.b.send('GET', `/platform/audit?workspace_id=${ws.workspaceId}`);
    expect(
      page
        .json<{ items: { action: string; details: object }[] }>()
        .items.map((e) => [e.action, e.details])
        .sort(),
    ).toEqual([
      ['company.created', { company_id: companyId }],
      ['workspace.created', {}],
      ['workspace.first_admin_invited', { invite_id: invite.id }],
    ]);
  });

  it('[TEN-7][PLAT-3] the console counts companies and open invites, and takes back every open invite', async () => {
    const op = await newOperator('takes.back');
    const ws = await invitedWorkspace(op.b);
    expect((await ws.listed())?.counts).toMatchObject({ companies: 0, open_invites: 0 });
    const address = { line1: '1 Example Street', city: 'Testville', postcode: 'TE1 1ST' };
    const company = await op.b.send('POST', `/platform/workspaces/${ws.workspaceId}/companies`, {
      legal_name: 'Example One Ltd',
      trading_name: 'Example One',
      registered_address: address,
    });
    expect(company.statusCode).toBe(201);
    const one = await ws.invite('wrong.person@example.test');
    const two = await ws.invite('wrong.again@example.test');
    expect((await ws.listed())?.counts).toMatchObject({
      users: 0,
      companies: 1,
      open_invites: 2,
    });

    const path = `/platform/workspaces/${ws.workspaceId}/invites/revoke`;
    const taken = await op.b.send('POST', path);
    expect(taken.statusCode).toBe(200);
    expect(taken.json()).toEqual({ ended: 2 });
    for (const { token } of [one, two]) {
      const anon = browser();
      await anon.send('GET', '/auth/csrf');
      expect((await anon.send('GET', `/auth/invites/${token}`)).statusCode).toBe(404);
      expect(
        (
          await anon.send('POST', '/auth/invites/accept', {
            token,
            name: 'Wrong Person',
            password: 'lantern orchard copper 17',
          })
        ).statusCode,
      ).toBe(404);
    }
    expect((await ws.listed())?.counts).toMatchObject({ users: 0, open_invites: 0 });
    // Again is harmless, and an invite that ran out by itself is not counted either.
    expect((await op.b.send('POST', path)).json()).toEqual({ ended: 0 });
    const third = await ws.invite('right.person@example.test');
    const inWorkspace = await rows<{ action: string; entity_id: string }>(
      `SELECT action, entity_id FROM app.audit_events
        WHERE workspace_id = $1 AND action = 'user.invite_revoked'`,
      [ws.workspaceId],
    );
    expect(inWorkspace.map((e) => e.entity_id).sort()).toEqual([one.id, two.id].sort());
    expect(
      await rows(
        `SELECT params FROM app.platform_audit_events
          WHERE action = 'workspace.invites_revoked' AND target_workspace_id = $1`,
        [ws.workspaceId],
      ),
    ).toEqual([{ params: { ended: 2 } }]);

    // Once the workspace has an admin, its invites are its own business (PLAT-3).
    const joined = browser();
    await joined.send('GET', '/auth/csrf');
    await joined.send('POST', '/auth/invites/accept', {
      token: third.token,
      name: 'Right Person',
      password: 'lantern orchard copper 17',
    });
    expect((await op.b.send('POST', path)).statusCode).toBe(409);
    expect(
      (await op.b.send('POST', `/platform/workspaces/${randomUUID()}/invites/revoke`)).statusCode,
    ).toBe(404);
  });

  // ---- T-2101: the console reads the platform audit ----

  interface AuditPage {
    items: {
      id: string;
      at: string;
      result: string;
      action: string;
      user_id: string | null;
      workspace: { id: string; name: string | null } | null;
      details: Record<string, unknown>;
    }[];
    page: number;
    limit: number;
    total: number;
    totalCapped: boolean;
  }

  async function readAudit(b: Page, query = ''): Promise<AuditPage> {
    const res = await b.send('GET', `/platform/audit${query}`);
    expect({ query, status: res.statusCode }).toEqual({ query, status: 200 });
    return res.json<AuditPage>();
  }

  const userId = async (email: string) =>
    (await rows<{ id: string }>('SELECT id FROM app.users WHERE email = $1', [email]))[0]?.id ?? '';

  it('[PLAT-2][PLAT-1] a refused operator command is in the audit: its command and reason, and nobody’s name', async () => {
    const op = await newOperator('audit.refused');
    await rows('DELETE FROM app.platform_operator_refusals');
    later(1000);
    expect((await operator('remove', '--email', 'nobody@example.test')).code).toBe(1);
    const refused = {
      id: expect.any(String) as string,
      at: clock.toISOString(),
      result: 'refused',
      action: 'operator.refused',
      user_id: null,
      workspace: null,
      details: { command: 'remove', reason: 'not_operator' },
    };
    expect(await readAudit(op.b, '?result=refused')).toEqual({
      items: [refused],
      page: 1,
      limit: 50,
      total: 1,
      totalCapped: false,
    });
    expect((await readAudit(op.b, '?action=operator.refused')).items).toEqual([refused]);
    // Among everything else it is the newest.
    const all = await readAudit(op.b);
    expect(all.items[0]).toEqual(refused);
    expect(all.items.some((e) => e.result === 'done')).toBe(true);
    expect((await readAudit(op.b, '?result=done')).items.every((e) => e.result === 'done')).toBe(
      true,
    );

    // It names nobody, so a filter on a person or a workspace leaves it out.
    const id = await userId(op.email);
    const mine = await readAudit(op.b, `?user_id=${id}`);
    expect(mine.items.map((e) => e.action).sort()).toEqual([
      'operator.added',
      'platform.console_entered',
    ]);
    expect(mine.items.every((e) => e.user_id === id)).toBe(true);
    for (const filter of [`user_id=${id}`, `workspace_id=${randomUUID()}`]) {
      expect(await readAudit(op.b, `?result=refused&${filter}`)).toMatchObject({
        items: [],
        total: 0,
      });
    }
  });

  it('[PLAT-2] the audit is newest first, page by page, with its size up to the cap', async () => {
    const op = await newOperator('audit.pages');
    const id = await userId(op.email);
    const add = (action: string, n: number) =>
      rows(
        `INSERT INTO app.platform_audit_events (occurred_at, user_id, action, params)
         SELECT '2026-08-01T00:00:00Z'::timestamptz + n * interval '1 second', $1::uuid, $2::text,
                jsonb_build_object('length', n)
           FROM generate_series(1, $3::int) n`,
        [id, action, n],
      );
    await add('test.paged', 45);
    const newestFirst = Array.from({ length: 45 }, (_, i) => 45 - i);
    for (const page of [1, 2, 3, 4]) {
      const got = await readAudit(op.b, `?action=test.paged&limit=20&page=${String(page)}`);
      expect(got.items.map((e) => e.details.length)).toEqual(
        newestFirst.slice((page - 1) * 20, page * 20),
      );
      expect(got).toMatchObject({ page, limit: 20, total: 45, totalCapped: false });
    }
    await add('test.many', 10_001);
    expect(await readAudit(op.b, '?action=test.many&limit=20')).toMatchObject({
      total: 10_000,
      totalCapped: true,
    });
  });

  it('[PLAT-2][NFR-7] from and to are London days, both included, also when the clocks change', async () => {
    const op = await newOperator('audit.days');
    const id = await userId(op.email);
    // Summer time starts on 29/03/2026 and ends on 25/10/2026.
    const times = [
      '2026-03-28T23:59:59.999Z',
      '2026-03-29T00:00:00.000Z',
      '2026-03-29T22:59:59.999Z',
      '2026-03-29T23:00:00.000Z',
      '2026-10-24T22:59:59.999Z',
      '2026-10-24T23:00:00.000Z',
      '2026-10-25T23:59:59.999Z',
      '2026-10-26T00:00:00.000Z',
    ];
    for (const at of times) {
      await rows(
        `INSERT INTO app.platform_audit_events (occurred_at, user_id, action)
         VALUES ($1::timestamptz, $2::uuid, 'test.day')`,
        [at, id],
      );
    }
    for (const [range, from, until] of [
      ['to=2026-03-28', 0, 1],
      ['from=2026-03-29&to=2026-03-29', 1, 3],
      ['from=2026-03-30&to=2026-10-24', 3, 5],
      ['from=2026-10-25&to=2026-10-25', 5, 7],
      ['from=2026-10-26', 7, 8],
      ['from=2026-10-26&to=2026-10-25', 0, 0],
    ] as const) {
      const got = await readAudit(op.b, `?action=test.day&${range}`);
      expect({ range, at: got.items.map((e) => e.at), total: got.total }).toEqual({
        range,
        at: times.slice(from, until).reverse(),
        total: until - from,
      });
    }
    expect((await op.b.send('GET', '/platform/audit?from=2026-02-30')).statusCode).toBe(400);
  });

  it('[PLAT-2] the audit is filtered by workspace, person, action and result, and names the workspace', async () => {
    const one = await newOperator('audit.one');
    const two = await newOperator('audit.two');
    const [idOne, idTwo] = [await userId(one.email), await userId(two.email)];
    const ws = await invitedWorkspace(one.b);
    const other = await invitedWorkspace(one.b);
    const move = async (b: Page, workspaceId: string, to: 'suspend' | 'reactivate') => {
      later(1000);
      expect((await b.send('POST', `/platform/workspaces/${workspaceId}/${to}`)).statusCode).toBe(
        202,
      );
    };
    await move(one.b, ws.workspaceId, 'suspend');
    await move(two.b, ws.workspaceId, 'reactivate');
    await move(two.b, other.workspaceId, 'suspend');

    const event = (user: string, workspaceId: string, action: string, from: string) =>
      expect.objectContaining({
        result: 'done',
        action,
        user_id: user,
        workspace: { id: workspaceId, name: 'Example client' },
        details: { from },
      }) as object;
    const made = expect.objectContaining({
      action: 'workspace.created',
      user_id: idOne,
      workspace: { id: ws.workspaceId, name: 'Example client' },
      details: {},
    }) as object;
    const suspended = event(idOne, ws.workspaceId, 'workspace.suspended', 'active');
    const reactivated = event(idTwo, ws.workspaceId, 'workspace.reactivated', 'suspended');
    const elsewhere = event(idTwo, other.workspaceId, 'workspace.suspended', 'active');
    const about = `workspace_id=${ws.workspaceId}`;
    for (const [query, expected] of [
      [about, [reactivated, suspended, made]],
      [`${about}&result=done`, [reactivated, suspended, made]],
      [`${about}&user_id=${idOne}`, [suspended, made]],
      [`${about}&action=workspace.reactivated`, [reactivated]],
      [`user_id=${idTwo}&action=workspace.suspended`, [elsewhere]],
    ] as const) {
      const got = await readAudit(one.b, `?${query}`);
      expect({ query, items: got.items }).toEqual({ query, items: expected });
      expect(got.total).toBe(expected.length);
    }
    for (const bad of ['workspace_id=x', 'user_id=x', 'action=Not%20ours', 'result=maybe']) {
      expect((await one.b.send('GET', `/platform/audit?${bad}`)).statusCode).toBe(400);
    }
  });

  it('[PLAT-3] the audit’s details hold our own codes, numbers and IDs only, never an email or free text', async () => {
    const op = await newOperator('audit.details');
    const id = await userId(op.email);
    const gone = randomUUID();
    await rows(
      `INSERT INTO app.platform_audit_events
         (occurred_at, user_id, action, target_workspace_id, params, ip)
       VALUES ($1, $2::uuid, 'test.details', $3::uuid, $4::jsonb, '203.0.113.9')`,
      [
        clock,
        id,
        gone,
        JSON.stringify({
          status: 'active',
          length: 3,
          enabled: true,
          note: 'Call jo@example.test',
          email: 'jo@example.test',
          message: 'words somebody typed',
          // A known key counts only with a plain value.
          from: { email: 'jo@example.test' },
          reason: ['jo@example.test'],
          module: null,
        }),
      ],
    );
    const res = await op.b.send('GET', '/platform/audit?action=test.details');
    expect(res.json<AuditPage>().items).toEqual([
      {
        id: expect.any(String) as string,
        at: clock.toISOString(),
        result: 'done',
        action: 'test.details',
        user_id: id,
        // No such workspace any more: its ID stays.
        workspace: { id: gone, name: null },
        details: { status: 'active', length: 3, enabled: true },
      },
    ]);
    for (const hidden of ['@', 'words somebody typed', '203.0.113.9']) {
      expect(res.body).not.toContain(hidden);
    }

    // What the console and the command really wrote in this file.
    const known = new Set(
      ['status module enabled flag type job_id severity length name slot termination_id from ended']
        .concat(
          'request_id invite_id company_id role by two_step_cleared sessions_ended command reason',
        )
        .flatMap((line) => line.split(' ')),
    );
    const newest = await readAudit(op.b, '?limit=100');
    expect(newest.items.some((e) => e.details.by === 'operator_command')).toBe(true);
    expect(
      newest.items.flatMap((e) => Object.keys(e.details)).filter((k) => !known.has(k)),
    ).toEqual([]);
    expect(JSON.stringify(newest)).not.toContain('@');
  });

  it('[PLAT-2] reading the audit writes nothing', async () => {
    const op = await newOperator('audit.reads');
    const state = async () => {
      const found: unknown[] = [];
      for (const table of [
        'platform_audit_events',
        'platform_operator_refusals',
        'audit_events',
        'workspaces',
        'users',
      ]) {
        found.push(
          await rows(
            `SELECT count(*) AS n, md5(string_agg(t::text, '|' ORDER BY t::text)) AS content
               FROM app.${table} t`,
          ),
        );
      }
      return found;
    };
    const before = await state();
    await readAudit(op.b);
    await readAudit(op.b, '?result=refused&page=2');
    expect(await state()).toEqual(before);
  });

  it('[AD-5] the command that ends all Amazon Ads accounts runs only with its yes', async () => {
    for (const argv of [
      ['ads-delete-all'],
      ['ads-delete-all', '--yes', '--email', 'x@example.test'],
    ]) {
      const refused = await operator(...argv);
      expect(refused.code).not.toBe(0);
      expect(refused.text).toContain('ads-delete-all --yes');
    }
    const done = await operator('ads-delete-all', '--yes');
    expect(done.code).toBe(0);
    expect(done.text).toContain('Amazon Ads accounts ended: 0');
  });

  it('[AD-5] the runbook’s last look counts every kind of Ads data that must be gone', async () => {
    const text = await readFile(
      new URL('../../../docs/ops/runbooks/amazon-ads.md', import.meta.url),
      'utf8',
    );
    const look = /-c "(SELECT \(SELECT count\(\*\) FROM app\.ads_accounts[^"]+)"/.exec(text)?.[1];
    expect(await rows(look ?? '')).toEqual([
      {
        accounts: '0',
        profiles: '0',
        days: '0',
        edits: '0',
        drafts: '0',
        rules: '0',
        reports: '0',
      },
    ]);
    // The module goes off before the command, so no sign-in comes back after it.
    const steps = text.slice(text.indexOf('## 6. When Amazon asks'));
    expect(steps.indexOf('module off for every workspace')).toBeGreaterThan(0);
    expect(steps.indexOf('module off for every workspace')).toBeLessThan(
      steps.indexOf('ads-delete-all --yes'),
    );
  });

  it('[PLAT-1] the dev seed’s operator has no workspace, and seeding twice changes nothing', async () => {
    const deps = {
      db: web.db,
      operators: new OperatorAccounts(ownerDb.db),
      keyring,
      hmacKey,
      passwords: new Passwords(),
      now: clock,
    };
    expect(await seedDemoOperator(deps)).toEqual({ created: true });
    expect(await seedDemoOperator(deps)).toEqual({ created: false });
    expect(await flag(DEV_ONLY_DEMO_OPERATOR.email)).toBe(true);
    expect(
      await rows(
        `SELECT 1 FROM app.memberships m JOIN app.users u ON u.id = m.user_id WHERE u.email = $1`,
        [DEV_ONLY_DEMO_OPERATOR.email],
      ),
    ).toEqual([]);
    const b = browser();
    await b.send('GET', '/auth/csrf');
    expect(
      (
        await b.send('POST', '/auth/sign-in', {
          email: DEV_ONLY_DEMO_OPERATOR.email,
          password: DEV_ONLY_DEMO_OPERATOR.password,
        })
      ).json(),
    ).toEqual({ next: 'mfa_code' });
  });
});

function base32Decode(text: string): Buffer {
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
  return Buffer.from(out);
}
