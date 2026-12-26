import { randomUUID } from 'node:crypto';
import type { TenantContext } from '@omnibridge/core';
import { generateKekLine, parseKeyring, Secret } from '@omnibridge/crypto';
import {
  AccountCredentials,
  AuditLog,
  ChannelAccountRepository,
  CompanyRepository,
  createMainDb,
  CredentialRepository,
  InviteRepository,
  MemberAccessRepository,
  MembershipRepository,
  migrateMain,
  Tenancy,
  UserRepository,
  WorkspaceRepository,
  type MainDbHandle,
} from '@omnibridge/db';
import { createLogger } from '@omnibridge/logger';
import { sessionHeaders, startRoleCluster, stubAuth, type RoleCluster } from '@omnibridge/testkit';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildWebApp } from './app.ts';

const logger = createLogger({ service: 'test', version: '0', destination: { write: () => 0 } });
const checks = { dbMain: () => Promise.resolve(true), dbPii: () => Promise.resolve(true) };
const DAY = 86_400_000;

type State = 'todo' | 'done' | 'skipped';
type States = Record<'mfa' | 'companies' | 'channels' | 'carriers' | 'users', State>;
type Provider = 'amazon' | 'amazon_ads' | 'ebay' | 'website' | 'evri' | 'dpd';

/** The first-run wizard over HTTP (T-0205, TEN-9). Every test makes a workspace of its own. */
describe('the first-run wizard (TEN-9)', () => {
  let cluster: RoleCluster;
  let db: MainDbHandle;
  let root: pg.Pool;
  let tenancy: Tenancy;
  let accounts: ChannelAccountRepository;
  let invites: InviteRepository;
  const keyring = parseKeyring('secrets', generateKekLine(1));
  const credentials = (environment: 'mock' | 'sandbox') =>
    new AccountCredentials(db.db, new CredentialRepository({ keyring, logger, environment }));

  const FRESH: States = {
    mfa: 'done',
    companies: 'todo',
    channels: 'todo',
    carriers: 'todo',
    users: 'todo',
  };

  beforeAll(async () => {
    cluster = await startRoleCluster('db-main', 'omnibridge', ['ob_owner', 'ob_app']);
    await migrateMain(cluster.connection('ob_owner'));
    root = new pg.Pool({ connectionString: cluster.container.getConnectionUri(), max: 1 });
    db = createMainDb({ ...cluster.connection('ob_app'), max: 4 });
    tenancy = new Tenancy(db.db);
    accounts = new ChannelAccountRepository(db.db);
    invites = new InviteRepository(db.db);
  }, 300_000);

  afterAll(async () => {
    await root.end();
    await db.destroy();
    await cluster.container.stop();
  });

  const app = () =>
    buildWebApp({
      logger,
      version: '0',
      checks,
      tenancy,
      audit: new AuditLog(db.db),
      directory: {
        workspaces: new WorkspaceRepository(db.db),
        companies: new CompanyRepository(db.db),
      },
      ...stubAuth({ OB_ENV: 'test' }),
    });

  /** A new workspace with its first admin, and what its people do in it. */
  async function newWorkspace() {
    const id = randomUUID();
    const admin = randomUUID();
    const join = async (user: string, role: 'admin' | 'member') => {
      await tenancy.run({ workspaceId: id, companyIds: [], userId: user }, async (ctx) => {
        if (role === 'admin') {
          await new WorkspaceRepository(db.db).create(ctx, { name: 'Wizard test' });
        }
        await new UserRepository(db.db).create(ctx, {
          id: user,
          email: `${user}@example.test`,
          name: role === 'admin' ? 'Ada Admin' : 'Cy Child',
        });
        await new MembershipRepository(db.db).add(ctx, { userId: user, role });
      });
      return user;
    };
    await join(admin, 'admin');
    const asAdmin = <T>(fn: (ctx: TenantContext) => Promise<T>) =>
      tenancy.runWorkspace({ workspaceId: id, userId: admin }, fn);

    const send = async (
      method: 'GET' | 'PUT' | 'POST',
      url: string,
      user: string,
      payload?: object,
    ) => {
      const server = app();
      const res = await server.inject({
        method,
        url: `/api${url}`,
        headers: sessionHeaders({ workspaceId: id, userId: user, sessionId: 'session-setup' }),
        ...(payload === undefined ? {} : { payload }),
      });
      await server.close();
      return res;
    };
    const call = (method: 'GET' | 'PUT', url: string, user: string, payload?: object) =>
      send(method, `/workspace/setup${url}`, user, payload);
    /** The answer's steps by name; their order and `finished` are checked on the way. */
    const states = (res: Awaited<ReturnType<typeof call>>): States => {
      expect(res.statusCode).toBe(200);
      const body = res.json<{ steps: { step: string; state: State }[]; finished: boolean }>();
      expect(body.steps.map((s) => s.step)).toEqual(Object.keys(FRESH));
      expect(body.finished).toBe(body.steps.every((s) => s.state !== 'todo'));
      return Object.fromEntries(body.steps.map((s) => [s.step, s.state])) as States;
    };
    return {
      id,
      admin,
      asAdmin,
      call,
      send,
      child: () => join(randomUUID(), 'member'),
      read: async () => states(await call('GET', '', admin)),
      put: async (step: keyof States, skipped: boolean) =>
        states(await call('PUT', `/steps/${step}`, admin, { skipped })),
      company: () =>
        asAdmin((ctx) =>
          new CompanyRepository(db.db).create(ctx, {
            legalName: 'Wizard Ltd',
            tradingName: 'Wizard',
            registeredAddress: {
              line1: '1 Example Street',
              city: 'Testville',
              postcode: 'TE1 1ST',
            },
          }),
        ),
      account: (companyId: string, provider: Provider) =>
        asAdmin((ctx) => accounts.create(ctx, { companyId, provider, displayName: provider })),
      connect: (account: string, provider: Provider, environment: 'mock' | 'sandbox' = 'mock') =>
        asAdmin((ctx) =>
          credentials(environment).replace(ctx, account, provider, new Secret('synthetic-token')),
        ),
      invite: (at: Date) =>
        asAdmin((ctx) =>
          invites.create(
            ctx,
            { email: 'new@example.test', role: 'member', tabs: [], companyIds: [] },
            at,
          ),
        ),
      audit: async () => {
        const { rows } = await root.query<{ before: object; after: object }>(
          `SELECT user_id, entity_id, before, after FROM app.audit_events
            WHERE workspace_id = $1 AND action = 'workspace.setup_step_changed'
            ORDER BY occurred_at`,
          [id],
        );
        return rows;
      },
    };
  }

  it('[TEN-9][USR-4] in a new workspace MFA is done and every other step is to do', async () => {
    const w = await newWorkspace();
    expect(await w.read()).toEqual(FRESH);
  });

  it('[TEN-9][AUD-1] a step is skipped and taken up again; the same again writes no second audit row', async () => {
    const w = await newWorkspace();
    expect(await w.put('carriers', false)).toEqual(FRESH);
    expect(await w.audit()).toEqual([]);
    expect(await w.put('carriers', true)).toEqual({ ...FRESH, carriers: 'skipped' });
    expect(await w.put('carriers', true)).toEqual({ ...FRESH, carriers: 'skipped' });
    expect(await w.read()).toEqual({ ...FRESH, carriers: 'skipped' });
    const { rows } = await root.query<{ setup_skipped: string[] }>(
      'SELECT setup_skipped FROM app.workspaces WHERE id = $1',
      [w.id],
    );
    expect(rows).toEqual([{ setup_skipped: ['carriers'] }]);
    expect(await w.put('carriers', false)).toEqual(FRESH);
    expect(await w.put('carriers', false)).toEqual(FRESH);
    const who = { user_id: w.admin, entity_id: w.id };
    expect(await w.audit()).toEqual([
      { ...who, before: { skipped: false }, after: { step: 'carriers', skipped: true } },
      { ...who, before: { skipped: true }, after: { step: 'carriers', skipped: false } },
    ]);
  });

  it('[TEN-9] a company makes its step done, also when it was skipped', async () => {
    const w = await newWorkspace();
    expect((await w.put('companies', true)).companies).toBe('skipped');
    await w.company();
    expect(await w.read()).toEqual({ ...FRESH, companies: 'done' });
  });

  const NEW_COMPANY = {
    legal_name: 'Wizard Two Ltd',
    trading_name: 'Wizard Two',
    vat_number: 'GB123456789',
    registered_address: { line1: '2 Example Street', city: 'Testville', postcode: 'te1 1st' },
  };
  const companiesOf = async (workspace: string) =>
    (
      await root.query<{ id: string; legal_name: string; is_fulfilment_provider: boolean }>(
        `SELECT id, legal_name, is_fulfilment_provider FROM app.companies
          WHERE workspace_id = $1 ORDER BY created_at, id`,
        [workspace],
      )
    ).rows;

  it('[TEN-9][TEN-2][AUD-1] an admin adds the first company themselves: the step is done, and it is in the log', async () => {
    const w = await newWorkspace();
    const other = await newWorkspace();
    const res = await w.send('POST', '/companies', w.admin, NEW_COMPANY);
    expect(res.statusCode).toBe(201);
    const { id } = res.json<{ id: string }>();
    // The first company of a workspace is its fulfilment provider too (TEN-2).
    expect(await companiesOf(w.id)).toEqual([
      { id, legal_name: 'Wizard Two Ltd', is_fulfilment_provider: true },
    ]);
    expect(await companiesOf(other.id)).toEqual([]);
    expect((await w.read()).companies).toBe('done');
    expect((await w.send('GET', `/companies/${id}`, w.admin)).json()).toMatchObject({
      legal_name: 'Wizard Two Ltd',
      registered_address: { postcode: 'TE1 1ST', country: 'GB' },
    });
    const { rows } = await root.query<{ user_id: string; entity_id: string; after: object }>(
      `SELECT user_id, entity_id, after FROM app.audit_events
        WHERE workspace_id = $1 AND action = 'company.added'`,
      [w.id],
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      user_id: w.admin,
      entity_id: id,
      after: { legal_name: 'Wizard Two Ltd', vat_number: 'GB123456789' },
    });
  });

  it('[TEN-9][PERM-4] a child adds no company, and no body names another workspace', async () => {
    const [w, other] = [await newWorkspace(), await newWorkspace()];
    const child = await w.child();
    expect((await w.send('POST', '/companies', child, NEW_COMPANY)).statusCode).toBe(403);
    const aimed = { ...NEW_COMPANY, workspace_id: other.id };
    expect((await w.send('POST', '/companies', w.admin, aimed)).statusCode).toBe(400);
    expect(await companiesOf(w.id)).toEqual([]);
    expect(await companiesOf(other.id)).toEqual([]);
  });

  it('[TEN-9] a connected Amazon, eBay or website account makes channels done; without it the skip is back', async () => {
    const w = await newWorkspace();
    await w.put('channels', true);
    const company = await w.company();
    const channels = async () => (await w.read()).channels;
    // An advertising account is no sales channel.
    await w.connect(await w.account(company, 'amazon_ads'), 'amazon_ads');
    expect(await channels()).toBe('skipped');
    // Nor is one connected in another provider environment (a copied database).
    await w.connect(await w.account(company, 'ebay'), 'ebay', 'sandbox');
    expect(await channels()).toBe('skipped');
    for (const provider of ['amazon', 'ebay', 'website'] as const) {
      const account = await w.account(company, provider);
      // Made but never connected.
      expect(await channels(), provider).toBe('skipped');
      await w.connect(account, provider);
      expect(await w.read(), provider).toEqual({ ...FRESH, companies: 'done', channels: 'done' });
      // Disconnected: archived, and its token goes too.
      await w.asAdmin((ctx) => accounts.archive(ctx, account));
      expect(await channels(), provider).toBe('skipped');
    }
  });

  it('[TEN-9] a connected Evri or DPD account makes carriers done; without its token the skip is back', async () => {
    const w = await newWorkspace();
    await w.put('carriers', true);
    const company = await w.company();
    for (const provider of ['evri', 'dpd'] as const) {
      const account = await w.account(company, provider);
      expect((await w.read()).carriers, provider).toBe('skipped');
      await w.connect(account, provider);
      expect(await w.read(), provider).toEqual({ ...FRESH, companies: 'done', carriers: 'done' });
      await w.asAdmin((ctx) => credentials('mock').removeAll(ctx, account));
      expect((await w.read()).carriers, provider).toBe('skipped');
    }
  });

  it('[TEN-9] an open invite or a second member makes users done; a revoked or expired invite does not', async () => {
    const w = await newWorkspace();
    await w.put('users', true);
    await w.invite(new Date(Date.now() - 30 * DAY));
    expect((await w.read()).users).toBe('skipped');
    const open = await w.invite(new Date());
    expect((await w.read()).users).toBe('done');
    await w.asAdmin((ctx) => invites.revoke(ctx, open.id, new Date()));
    expect((await w.read()).users).toBe('skipped');
    const child = await w.child();
    expect((await w.read()).users).toBe('done');
    await w.asAdmin((ctx) => new MemberAccessRepository(db.db).remove(ctx, child));
    expect((await w.read()).users).toBe('skipped');
  });

  it('[TEN-9] the wizard is finished once no step is to do, by doing or by skipping', async () => {
    const w = await newWorkspace();
    await w.company();
    const finished = async () => {
      const res = await w.call('GET', '', w.admin);
      return res.json<{ finished: boolean }>().finished;
    };
    await w.put('channels', true);
    await w.put('carriers', true);
    expect(await finished()).toBe(false);
    expect(await w.put('users', true)).toEqual({
      mfa: 'done',
      companies: 'done',
      channels: 'skipped',
      carriers: 'skipped',
      users: 'skipped',
    });
    expect(await finished()).toBe(true);
    await w.put('channels', false);
    expect(await finished()).toBe(false);
  });

  it('[TEN-9][PERM-4] a child gets 403 on both routes, and nothing changes', async () => {
    const w = await newWorkspace();
    const child = await w.child();
    expect((await w.call('GET', '', child)).statusCode).toBe(403);
    expect((await w.call('PUT', '/steps/carriers', child, { skipped: true })).statusCode).toBe(403);
    expect(await w.read()).toEqual({ ...FRESH, users: 'done' });
    expect(await w.audit()).toEqual([]);
  });

  it("[TEN-9][TEN-1] one workspace's wizard says nothing about another's, and changes nothing there", async () => {
    const [a, b] = [await newWorkspace(), await newWorkspace()];
    await a.put('users', true);
    await a.connect(await a.account(await a.company(), 'ebay'), 'ebay');
    await a.invite(new Date());
    expect(await a.read()).toEqual({
      ...FRESH,
      companies: 'done',
      channels: 'done',
      users: 'done',
    });
    expect(await b.read()).toEqual(FRESH);
    expect(await b.audit()).toEqual([]);
  });

  it('[TEN-9] an unknown step or a body that is not a skip is a 400, and nothing changes', async () => {
    const w = await newWorkspace();
    expect((await w.call('PUT', '/steps/billing', w.admin, { skipped: true })).statusCode).toBe(
      400,
    );
    for (const body of [{}, { skipped: 'yes' }, { skipped: true, step: 'mfa' }]) {
      const res = await w.call('PUT', '/steps/users', w.admin, body);
      expect(res.statusCode, JSON.stringify(body)).toBe(400);
    }
    expect(await w.read()).toEqual(FRESH);
    expect(await w.audit()).toEqual([]);
  });
});
