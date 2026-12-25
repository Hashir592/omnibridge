import { requireEnv } from '@omnibridge/core';
import { createMainDb, endAllAds, mainDbConfig, OperatorAccounts } from '@omnibridge/db';
import { operatorCommand } from './operator-command.ts';

/**
 * Entry of the one-off `operator` container (T-2203, docs/ops/runbooks/first-operator.md):
 *   docker compose -f infra/compose/compose.yaml --profile ops run --rm operator add ...
 * It alone logs in as ob_owner outside the migrations: only the database's owner may make an
 * operator (migration 0089), so web and the worker cannot, whatever they are asked.
 */
const main = createMainDb(mainDbConfig('omnibridge-operator', 1), (err) => {
  process.stderr.write(`operator: db-main connection error: ${err.message}\n`);
});
try {
  process.exitCode = await operatorCommand(process.argv.slice(2), {
    accounts: new OperatorAccounts(main.db),
    endAllAds: (at) => endAllAds(main.db, at),
    appOrigin: requireEnv('APP_ORIGIN'),
    now: () => new Date(),
    print: (line) => process.stdout.write(`${line}\n`),
  });
} finally {
  await main.destroy();
}
