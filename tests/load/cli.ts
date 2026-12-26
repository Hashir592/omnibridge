/*
 * The small helper of scripts/load-test.sh; Node runs it as it is. Everything that decides is in
 * the files it imports and has a unit test. It never prints a session token: those go only into
 * the git-ignored folder it is given.
 */
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { assertLocalTarget, assertMockProviders, whyNotThisStack } from './host-guard.ts';
import { evaluate, type DatabaseFacts, type Metrics } from './measurements.ts';
import {
  bigUsers,
  profileFrom,
  spreadUsers,
  sqlVariables,
  userId,
  workspaceId,
  workspaceOfUser,
} from './profile.ts';

const RESULT = 'LOAD-TEST-RESULT ';

const [command = '', ...args] = process.argv.slice(2);
const arg = (n: number): string => {
  const value = args[n];
  if (value === undefined) throw new Error(`load test: ${command} needs more arguments`);
  return value;
};
const print = (line: string) => process.stdout.write(`${line}\n`);
/** For this user only: the file opens sessions. */
const secretFile = (path: string, value: unknown) => {
  writeFileSync(path, JSON.stringify(value), { mode: 0o600 });
};

/**
 * Makes one session per user and prints the SQL that stores them. The app keeps SHA-256 of the
 * token and of the CSRF token and never the tokens (apps/web/src/auth/service.ts); so does this.
 */
function prepare(size: string, dir: string, origin: string): void {
  const profile = profileFrom(size, process.env);
  const token = () => randomBytes(32).toString('base64url');
  const hash = (value: string) => createHash('sha256').update(value).digest('hex');
  const users = Array.from({ length: spreadUsers(profile) + bigUsers(profile) }, () => ({
    token: token(),
    csrf: token(),
  }));
  secretFile(join(dir, 'users.json'), users);
  secretFile(join(dir, 'context.json'), { origin, run: Date.now().toString(36), profile });
  const rows = users.map(
    ({ token: t, csrf }, i) =>
      `('${randomUUID()}', '\\x${hash(t)}', '\\x${hash(csrf)}', '${userId(i + 1)}', 'workspace', ` +
      `'${workspaceId(workspaceOfUser(profile, i + 1))}', now(), now(), now() + interval '12 hours')`,
  );
  print('\\set ON_ERROR_STOP on');
  print(
    'INSERT INTO app.sessions (id, token_hash, csrf_hash, user_id, stage, active_workspace, ' +
      `signed_in_at, last_seen_at, expires_at) VALUES\n${rows.join(',\n')};`,
  );
}

/** Prints one line per measurement; the exit code says whether all of them passed. */
function judge(size: string, dir: string): void {
  const profile = profileFrom(size, process.env);
  const found = readFileSync(join(dir, 'k6.log'), 'utf8')
    .split('\n')
    .find((line) => line.startsWith(RESULT));
  if (found === undefined) throw new Error('load test: k6 left no result');
  const metrics = JSON.parse(found.slice(RESULT.length)) as Metrics;
  const facts = JSON.parse(readFileSync(join(dir, 'facts.json'), 'utf8')) as DatabaseFacts;
  const lines = evaluate(profile, metrics, facts);
  writeFileSync(
    join(dir, 'result.json'),
    `${JSON.stringify({ size, at: new Date().toISOString(), profile, facts, lines }, null, 2)}\n`,
  );
  for (const l of lines) {
    print(`${l.ok ? 'PASS' : 'FAIL'}  ${l.id.padEnd(14)}  ${l.name}: ${l.result} (${l.limit})`);
  }
  const bad = lines.filter((l) => !l.ok).length;
  print(`${String(lines.length - bad)} of ${String(lines.length)} measurements passed`);
  if (bad > 0) process.exitCode = 1;
}

try {
  switch (command) {
    // guard <target> <PROVIDER_MODE> <PROVIDER_MOCKS_URL>
    case 'guard':
      assertLocalTarget(arg(0));
      assertMockProviders(arg(1), arg(2));
      break;
    // stack <own> <dev seed> <other> <real credentials> <1 with --server>
    case 'stack': {
      const count = (n: number) => (/^[0-9]+$/.test(arg(n)) ? Number(arg(n)) : Number.NaN);
      const why = whyNotThisStack(
        { own: count(0), devSeed: count(1), other: count(2), realCredentials: count(3) },
        arg(4) === '1',
      );
      if (why !== undefined) throw new Error(`load test: refused, ${why}`);
      break;
    }
    // sizes <small|full>
    case 'sizes':
      for (const line of sqlVariables(profileFrom(arg(0), process.env))) print(line);
      break;
    // prepare <small|full> <folder> <origin>
    case 'prepare':
      prepare(arg(0), arg(1), arg(2));
      break;
    // judge <small|full> <folder>
    case 'judge':
      judge(arg(0), arg(1));
      break;
    default:
      throw new Error('load test: use scripts/load-test.sh');
  }
} catch (err) {
  process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
  process.exitCode = 1;
}
