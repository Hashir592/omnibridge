/*
 * Prints SQL that gives a dev stack made-up client credentials for Evri. Without them no Evri
 * account can be connected, and the dev seed has none. scripts/load-test.sh pipes this file into
 * node inside the web container, the one place with the database login and the key that app
 * secrets are sealed with (packages/db/src/app-secrets.ts); neither leaves it.
 *
 * A slot that is filled stays as it is, and the clean-up removes only the rows made here. The
 * values are not secrets: provider-mocks takes any.
 */
import { loadKeyring } from '@omnibridge/crypto';
import {
  AuthStore,
  createMainDb,
  mainDbConfig,
  PLATFORM_KEY_SCOPE,
  PlatformKeys,
} from '@omnibridge/db';

const main = createMainDb(mainDbConfig('omnibridge-load-test', 1), () => undefined);
try {
  const key = await new PlatformKeys(new AuthStore(main.db), loadKeyring('secrets')).current();
  for (const name of ['evri.client_id', 'evri.client_secret']) {
    const sealed = key.encrypt('load-test-made-up', {
      workspaceId: PLATFORM_KEY_SCOPE,
      table: 'app_secrets',
      column: 'value',
      rowId: name,
    });
    process.stdout.write(
      'INSERT INTO app.app_secrets (name, slot, ciphertext, key_version, set_at, set_by) VALUES ' +
        `('${name}', 'current', '\\x${sealed.toString('hex')}', ${String(key.version)}, now(), ` +
        "'10ad7e57-0000-4000-9000-000000000001') ON CONFLICT (name, slot) DO NOTHING;\n",
    );
  }
} finally {
  await main.destroy();
}
