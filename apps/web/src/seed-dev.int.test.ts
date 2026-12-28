import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { generateKekLine, parseKeyring } from '@omnibridge/crypto';
import {
  AuthStore,
  createMainDb,
  FinanceRepository,
  MemberAccessRepository,
  migrateMain,
  PayrollRepository,
  RecurringRepository,
  Tenancy,
  WorkspaceDataKeys,
  WorkspaceRepository,
  type MainDbHandle,
} from '@omnibridge/db';
import {
  LAUNCH_WORKSPACE_ID,
  seedConsoleRows,
  seedFinance,
  seedLaunch,
  seedLaunchModules,
  seedSetupSkipped,
} from '@omnibridge/db/seed';
import pg from 'pg';
import { startRoleCluster, type RoleCluster } from '@omnibridge/testkit';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  DEV_ONLY_DEMO_CHILD,
  DEV_ONLY_DEMO_USER,
  refuseOutsideDev,
  seedDemoUser,
} from './auth/dev-seed.ts';
import { Passwords } from './auth/passwords.ts';

const seedScript = fileURLToPath(new URL('./seed-dev.ts', import.meta.url));

// ADR-050
describe('DEV ONLY seed [USR-4]', () => {
  let cluster: RoleCluster;
  let main: MainDbHandle;
  let web: MainDbHandle;
  // One key for the whole database: the demo users' MFA secrets share its platform key.
  const keyring = parseKeyring('secrets', generateKekLine(1));

  beforeAll(async () => {
    cluster = await startRoleCluster('db-main', 'omnibridge', ['ob_owner', 'ob_ops', 'ob_app']);
    await migrateMain(cluster.connection('ob_owner'));
    // The seed logs in as ob_ops (ADR-051), so it is tested as ob_ops.
    main = createMainDb({ ...cluster.connection('ob_ops'), max: 2 });
    web = createMainDb({ ...cluster.connection('ob_app'), max: 1 });
  });

  afterAll(async () => {
    await web.destroy();
    await main.destroy();
    await cluster.container.stop();
  });

  it('[USR-4] the seed refuses to run unless OB_ENV is dev or test', () => {
    for (const env of [{}, { OB_ENV: 'production' }, { OB_ENV: 'staging' }, { OB_ENV: 'DEV' }]) {
      expect(() => {
        refuseOutsideDev(env);
      }).toThrow(/OB_ENV=dev or OB_ENV=test/);
    }
    expect(() => {
      refuseOutsideDev({ OB_ENV: 'dev' });
    }).not.toThrow();
    // The script itself stops before it touches a database.
    const run = spawnSync(process.execPath, ['--conditions=@omnibridge/source', seedScript], {
      encoding: 'utf8',
      env: { PATH: process.env.PATH ?? '', OB_ENV: 'production' },
    });
    expect(run.status).not.toBe(0);
    expect(run.stderr).toContain('The dev seed runs only with OB_ENV=dev or OB_ENV=test');
  });

  it('[USR-4] the DEV ONLY demo user has a password and confirmed MFA, once', async () => {
    await seedLaunch(main.db);
    const deps = {
      db: main.db,
      workspaceId: LAUNCH_WORKSPACE_ID,
      keyring,
      hmacKey: Buffer.alloc(32, 3),
      passwords: new Passwords(),
    };
    expect(await seedDemoUser(deps)).toEqual({ created: true });
    expect(await seedDemoUser(deps)).toEqual({ created: false });
    // Sign-in (web, ob_app) finds what the seed (ob_ops) wrote.
    const store = new AuthStore(web.db);
    const account = await store.loginLookup(DEV_ONLY_DEMO_USER.email);
    expect(account).toMatchObject({ userId: DEV_ONLY_DEMO_USER.id, mfaConfirmed: true });
    expect(await new Passwords().check(account?.passwordHash, DEV_ONLY_DEMO_USER.password)).toBe(
      true,
    );
    expect(await store.userWorkspaces(DEV_ONLY_DEMO_USER.id)).toEqual([
      expect.objectContaining({ id: LAUNCH_WORKSPACE_ID, role: 'admin' }),
    ]);
  });

  it('[PERM-2][PERM-3] the DEV ONLY demo child has a password, MFA, and only their ticks, once', async () => {
    await seedLaunch(main.db);
    const deps = {
      db: main.db,
      workspaceId: LAUNCH_WORKSPACE_ID,
      keyring,
      hmacKey: Buffer.alloc(32, 3),
      passwords: new Passwords(),
      user: DEV_ONLY_DEMO_CHILD,
    };
    expect(await seedDemoUser(deps)).toEqual({ created: true });
    expect(await seedDemoUser(deps)).toEqual({ created: false });
    const store = new AuthStore(web.db);
    const account = await store.loginLookup(DEV_ONLY_DEMO_CHILD.email);
    expect(account).toMatchObject({ userId: DEV_ONLY_DEMO_CHILD.id, mfaConfirmed: true });
    expect(await store.userWorkspaces(DEV_ONLY_DEMO_CHILD.id)).toEqual([
      expect.objectContaining({ id: LAUNCH_WORKSPACE_ID, role: DEV_ONLY_DEMO_CHILD.access.role }),
    ]);
    const members = await new Tenancy(main.db).runWorkspace(
      { workspaceId: LAUNCH_WORKSPACE_ID },
      (ctx) => new MemberAccessRepository(main.db).list(ctx),
    );
    const child = members.find((m) => m.userId === DEV_ONLY_DEMO_CHILD.id);
    expect(child?.tabs.toSorted()).toEqual(DEV_ONLY_DEMO_CHILD.access.tabs.toSorted());
    expect(child?.companyIds.toSorted()).toEqual(DEV_ONLY_DEMO_CHILD.access.companyIds.toSorted());
  });

  it('[WEB-1][PLAT-2] the seed turns the website connector on for the launch workspace only', async () => {
    await seedLaunch(main.db);
    await seedDemoUser({
      db: main.db,
      workspaceId: LAUNCH_WORKSPACE_ID,
      keyring,
      hmacKey: Buffer.alloc(32, 3),
      passwords: new Passwords(),
    });
    const store = new AuthStore(web.db);
    // Before the module step it is off, like every workspace.
    expect((await store.userWorkspaces(DEV_ONLY_DEMO_USER.id))[0]?.modules).toEqual({
      website_connector: false,
      advertising: false,
    });
    await seedLaunchModules(main.db);
    await seedLaunchModules(main.db); // a re-run changes nothing
    expect((await store.userWorkspaces(DEV_ONLY_DEMO_USER.id))[0]?.modules).toEqual({
      website_connector: true,
      advertising: false,
    });
  });

  it('[TEN-9] the demo admin signs in to the app, not to the set-up page', async () => {
    await seedLaunch(main.db);
    const deps = {
      db: main.db,
      workspaceId: LAUNCH_WORKSPACE_ID,
      keyring,
      hmacKey: Buffer.alloc(32, 3),
      passwords: new Passwords(),
    };
    await seedDemoUser(deps);
    await seedDemoUser({ ...deps, user: DEV_ONLY_DEMO_CHILD });
    const left = async () => {
      const setup = await new Tenancy(main.db).runWorkspace(
        { workspaceId: LAUNCH_WORKSPACE_ID },
        (ctx) => new WorkspaceRepository(main.db).setup(ctx, new Date()),
      );
      return Object.entries(setup ?? {}).flatMap(([step, s]) =>
        s.done || s.skipped ? [] : [step],
      );
    };
    expect(await left()).toEqual(['channels', 'carriers']);
    const owner = createMainDb({ ...cluster.connection('ob_owner'), max: 1 });
    try {
      await seedSetupSkipped(owner.db);
      await seedSetupSkipped(owner.db); // a re-run changes nothing
    } finally {
      await owner.destroy();
    }
    expect(await left()).toEqual([]);
  });

  it('[PLAT-2] the seed gives the console API usage rows, once', async () => {
    await seedLaunch(main.db);
    const deps = { now: new Date('2026-11-20T12:00:00Z') };
    await seedConsoleRows(main.db, deps);
    await seedConsoleRows(main.db, deps); // a re-run changes nothing
    const root = new pg.Client({ connectionString: cluster.container.getConnectionUri() });
    await root.connect();
    try {
      const usage = await root.query<{ n: string }>(
        'SELECT count(*) AS n FROM app.api_usage_daily',
      );
      expect(usage.rows[0]?.n).toBe('4');
      // eBay's rows are on its own US Pacific day (PLAT-2).
      const ebay = await root.query<{ day: string }>(
        `SELECT to_char(day, 'YYYY-MM-DD') AS day FROM app.api_usage_daily
          WHERE provider = 'ebay' ORDER BY day`,
      );
      expect(ebay.rows.map((r) => r.day)).toEqual(['2026-11-19', '2026-11-20']);
    } finally {
      await root.end();
    }
  });

  it('[EXP-1][PAY-1] the seed gives the launch workspace bills, a recurring rent and payroll, once', async () => {
    await seedLaunch(main.db);
    const now = () => new Date('2027-01-31T12:00:00Z');
    const finance = new FinanceRepository(main.db, {
      dataKeys: new WorkspaceDataKeys(keyring),
      now,
    });
    const deps = { workspaceId: LAUNCH_WORKSPACE_ID, finance, now };
    expect(await seedFinance(main.db, deps)).toEqual({ expenses: 3 });
    expect(await seedFinance(main.db, deps)).toEqual({ expenses: 0 });
    const page = { offset: 0, limit: 10 };
    const seen = await new Tenancy(main.db).runWorkspace(
      { workspaceId: LAUNCH_WORKSPACE_ID },
      async (ctx) => ({
        overdue: await finance.listExpenses(ctx, { overdue: true }, page),
        recurring: await new RecurringRepository(main.db).list(ctx, {}, page),
        payroll: await new PayrollRepository(main.db).listPayroll(ctx, {}, page),
      }),
    );
    expect(seen.overdue.items.map((e) => [e.supplier.name, e.gross])).toEqual([
      ['Example Wholesale', 288_000n],
    ]);
    expect(seen.recurring.items[0]?.nextDate).toBe('2027-02-07');
    expect(seen.payroll.items.map((p) => p.month)).toEqual(['2026-12', '2026-11']);
  });
});
