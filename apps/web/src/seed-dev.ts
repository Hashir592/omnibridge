import { readSecretFile } from '@omnibridge/core';
import { loadKeyring } from '@omnibridge/crypto';
import {
  createMainDb,
  FinanceRepository,
  mainDbConfig,
  OperatorAccounts,
  WorkspaceDataKeys,
} from '@omnibridge/db';
import {
  LAUNCH_WORKSPACE_ID,
  seedAmazonAccounts,
  seedConsoleRows,
  seedFinance,
  seedLaunch,
  seedLaunchModules,
  seedSetupSkipped,
} from '@omnibridge/db/seed';
import {
  DEV_ONLY_DEMO_CHILD,
  refuseOutsideDev,
  seedDemoOperator,
  seedDemoUser,
} from './auth/dev-seed.ts';
import { Passwords } from './auth/passwords.ts';

/**
 * DEV ONLY seed (T-0203, ADR-050): the launch workspace and its companies (PRD §0.3, synthetic
 * fields), then the DEV ONLY demo admin, child and operator, each with a password and confirmed
 * MFA. The operator belongs to no workspace, so the owner's login makes them (T-2203). Runs as
 * the one-off `seed` service of compose.dev.yaml, or `pnpm seed` against a test database. Refuses
 * to run unless OB_ENV is dev or test: it is the only code that writes a known password.
 */
refuseOutsideDev(process.env);
const main = createMainDb(mainDbConfig('omnibridge-seed', 2), (err) => {
  process.stderr.write(`seed: db-main connection error: ${err.message}\n`);
});
// DEV ONLY: in production only the operator command and the migrations hold the owner's login.
const owner = createMainDb(
  {
    ...mainDbConfig('omnibridge-seed-operator', 1),
    user: 'ob_owner',
    password: readSecretFile('DB_OWNER_PASSWORD'),
  },
  (err) => {
    process.stderr.write(`seed: db-main connection error: ${err.message}\n`);
  },
);
try {
  const launch = await seedLaunch(main.db);
  await seedLaunchModules(main.db);
  await seedSetupSkipped(owner.db);
  const keyring = loadKeyring('secrets');
  // PLAT-2: API usage for the console, until M07 feeds it.
  await seedConsoleRows(main.db);
  await seedAmazonAccounts(main.db);
  // T-1601: a few bills, a recurring rent and an employee to look at.
  const finance = await seedFinance(main.db, {
    workspaceId: LAUNCH_WORKSPACE_ID,
    finance: new FinanceRepository(main.db, { dataKeys: new WorkspaceDataKeys(keyring) }),
  });
  const deps = {
    db: main.db,
    workspaceId: LAUNCH_WORKSPACE_ID,
    keyring,
    hmacKey: Buffer.from(readSecretFile('AUTH_HMAC_KEY'), 'base64url'),
    passwords: new Passwords(),
  };
  const demo = await seedDemoUser(deps);
  const child = await seedDemoUser({ ...deps, user: DEV_ONLY_DEMO_CHILD });
  const operator = await seedDemoOperator({ ...deps, operators: new OperatorAccounts(owner.db) });
  process.stdout.write(
    `seed: ${JSON.stringify({ ...launch.created, ...finance, demoUser: demo.created, demoChild: child.created, demoOperator: operator.created })}\n`,
  );
} finally {
  await owner.destroy();
  await main.destroy();
}
