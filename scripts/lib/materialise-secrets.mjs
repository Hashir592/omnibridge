// Writes each key of a decrypted SOPS JSON document (stdin) to <dir>/<key> as a Docker secret file
// (T-0103, SEC-5). Prints names only, never values. An existing file with different content stops
// the run unless --reset is given, because database volumes keep the passwords they started with.
import {
  chmodSync,
  existsSync,
  linkSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';

const [dir, mode] = process.argv.slice(2);
if (!dir) throw new Error('usage: materialise-secrets.mjs <dir> [--reset]');
const reset = mode === '--reset';

const doc = JSON.parse(readFileSync(0, 'utf8'));
mkdirSync(dir, { recursive: true });

const stale = [];
for (const [name, value] of Object.entries(doc)) {
  if (name === 'sops') continue;
  if (!/^[a-z][a-z0-9_]*$/.test(name) || typeof value !== 'string' || value === '') {
    throw new Error(
      `dev.sops.yaml entry ${name} must be a non-empty string with a snake_case name`,
    );
  }
  const file = join(dir, name);
  const same = () => existsSync(file) && readFileSync(file, 'utf8') === value;
  if (existsSync(file)) {
    if (same()) continue;
    if (!reset) {
      stale.push(name);
      continue;
    }
    rmSync(file, { force: true });
  }
  // Written aside and linked into place whole: the config tests run this script side by side, and
  // none may read another's half-written file as one that differs.
  const partial = join(dir, `.${name}.${String(process.pid)}`);
  writeFileSync(partial, value);
  // Readable by the non-root container users that mount it (dev only).
  chmodSync(partial, 0o644);
  try {
    linkSync(partial, file);
  } catch (err) {
    // Another run put it there first: theirs must be the same.
    if (err.code !== 'EEXIST') throw err;
    if (!same()) stale.push(name);
    continue;
  } finally {
    rmSync(partial, { force: true });
  }
  console.log(`wrote ${name}`);
}

// A file whose entry left dev.sops.yaml is removed, so .secrets/ never drifts from the source.
const wanted = new Set(Object.keys(doc));
for (const name of readdirSync(dir)) {
  if (/^[a-z][a-z0-9_]*$/.test(name) && !wanted.has(name)) {
    rmSync(join(dir, name));
    console.log(`removed ${name}`);
  }
}

if (stale.length > 0) {
  console.error(
    `dev-secrets: ${stale.join(', ')} differ from infra/secrets/dev.sops.yaml.\n` +
      'Database volumes keep their first passwords, so reset both together:\n' +
      '  docker compose -f infra/compose/compose.yaml -f infra/compose/compose.dev.yaml down -v\n' +
      '  bash scripts/dev-secrets.sh --reset',
  );
  process.exitCode = 1;
}
