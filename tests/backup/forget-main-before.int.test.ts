import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { POSTGRES_IMAGE } from '@omnibridge/testkit';
import { PostgreSqlContainer } from '@testcontainers/postgresql';
import { beforeAll, describe, expect, it } from 'vitest';

const repoRoot = fileURLToPath(new URL('../../', import.meta.url));
const HOUR = 3_600_000;

// ADR-120 (5): when Amazon asks for everything to go within 72 hours, so do the older main backups.
describe('main backups from before a deletion (T-1904)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ob-forget-before-'));
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    BACKUP_DIR: dir,
    // For bash, also on Windows.
    WHOLE: join(dir, 'whole.dump').replaceAll('\\', '/'),
    HALF: join(dir, 'half.dump').replaceAll('\\', '/'),
  };
  /** A small real dump, and the same one cut off half way. */
  beforeAll(async () => {
    const db = await new PostgreSqlContainer(POSTGRES_IMAGE).start();
    try {
      await db.exec([
        'psql',
        '-U',
        db.getUsername(),
        '-d',
        db.getDatabase(),
        '-c',
        'CREATE TABLE mock AS SELECT n, md5(n::text) AS word FROM generate_series(1, 5000) AS n',
      ]);
      const file = '/tmp/whole.dump';
      const made = await db.exec([
        'pg_dump',
        '-U',
        db.getUsername(),
        '-Fc',
        '-f',
        file,
        db.getDatabase(),
      ]);
      expect(made.exitCode, made.output).toBe(0);
      const { output } = await db.exec(['base64', '-w0', file]);
      const dump = Buffer.from(output, 'base64');
      writeFileSync(env.WHOLE ?? '', dump);
      writeFileSync(env.HALF ?? '', dump.subarray(0, dump.length / 2));
    } finally {
      await db.stop();
    }
  }, 300_000);
  const run = (script: string) =>
    spawnSync('bash', ['-c', `source infra/backup/lib.sh && ${script}`], {
      cwd: repoRoot,
      env,
      encoding: 'utf8',
    });
  const ok = (script: string) => {
    const res = run(script);
    if (res.status !== 0) throw new Error(`${script}: ${res.stderr}`);
    return res.stdout;
  };
  const now = Date.now();
  const time = (hoursAgo: number) =>
    new Date(now - hoursAgo * HOUR).toISOString().replace(/\.\d+Z$/, 'Z');
  /** Synthetic snapshots, `<tag> <hours ago>`, in one container. */
  const take = (which: 'main' | 'pii', file: string, list: readonly [string, number][]) => {
    env.LIST = list.map(([tag, h]) => `${tag}=${time(h).slice(0, 19)}`).join(' ');
    ok(
      `restic_run ${which} --docker -e LIST --entrypoint sh -- -c ` +
        `'for t in $LIST; do echo "synthetic $t" | restic backup --quiet --host omnibridge ` +
        `--tag "\${t%%=*}" --stdin --stdin-filename ${file} --time "$(echo \${t#*=} | tr T " ")" || exit 1; done'`,
    );
  };
  /** A backup of now, by the real function; the database's own command is a stand-in. */
  const backup = (dump: string) =>
    run(
      `stand_in() { ${dump}; } && COMPOSE=(stand_in) && database_backup db-main omnibridge main db-main`,
    );
  /** What an earlier version left behind when its dump died: half a dump as a normal snapshot. */
  const halfSnapshot = () =>
    ok(
      'restic_run main backup --quiet --host omnibridge --tag db-main --stdin ' +
        '--stdin-filename db-main.dump <"$HALF"',
    );
  const held = (which: 'main' | 'pii') =>
    (JSON.parse(ok(`restic_run ${which} snapshots --json`)) as { time: string; tags: string[] }[])
      .map((s) => `${s.tags.join()} ${String(Math.round((now - Date.parse(s.time)) / HOUR))}`)
      .sort();
  const forget = (args: string) => run(`infra/backup/forget-main-before.sh ${args}`);

  it('[AD-5][AMZ-13] every main backup from before goes, only with --go, and the fresh one, the journal and the buyer data stay', () => {
    ok('restic_init main && restic_init pii');
    take('main', 'db-main.dump', [
      ['db-main', 300],
      ['db-main', 30],
      ['db-main-6h', 9],
      ['journal', 200],
      ['journal', 5],
    ]);
    take('pii', 'db-pii.dump', [['db-pii', 40]]);
    const before = held('main');

    // No backup from after the deletion: nothing goes, whatever is asked.
    const early = forget(`${time(3)} --go`);
    expect([early.status, early.stderr]).toEqual([
      2,
      expect.stringContaining('no backup was made after that time'),
    ]);
    expect(held('main')).toEqual(before);

    ok(
      `restic_run main backup --quiet --host omnibridge --tag db-main-6h --stdin ` +
        `--stdin-filename db-main.dump --time "${time(1).replace('T', ' ').replace('Z', '')}" <"$WHOLE"`,
    );
    const all = held('main');
    const listed = forget(time(3));
    expect(listed.status, listed.stderr).toBe(0);
    expect(listed.stdout.match(/^old /gm)).toHaveLength(3);
    expect(listed.stdout.match(/^keep /gm)).toHaveLength(1);
    expect(listed.stdout).toContain('nothing removed');
    for (const wrong of ['', 'yesterday --go', `${time(-1)} --go`, `${time(3)} --yes`]) {
      expect([wrong, forget(wrong).status]).toEqual([wrong, 2]);
    }
    // Neither the list nor a wrong call removed anything.
    expect(held('main')).toEqual(all);

    const gone = forget(`${time(3)} --go`);
    expect(gone.status, gone.stderr).toBe(0);
    expect(gone.stdout).toContain('removed 3 backup(s)');
    expect(held('main')).toEqual(['db-main-6h 1', 'journal 200', 'journal 5']);
    expect(held('pii')).toEqual(['db-pii 40']);
    ok('restic_run main dump --tag db-main --tag db-main-6h latest /db-main.dump | cmp - "$WHOLE"');
    // Gone from the packs too, not only unlisted.
    const nothingUnused = () => {
      expect(ok('restic_run main prune --dry-run --max-unused 0 --verbose')).toMatch(
        /total prune:\s+0 blobs/,
      );
    };
    nothingUnused();

    // A run that stopped right after the forget: the next one still takes the data out of the packs.
    take('main', 'db-main.dump', [['db-main', 20]]);
    ok('restic_run main forget --quiet --tag db-main --unsafe-allow-remove-all');
    const again = forget(`${time(3)} --go`);
    expect(again.status, again.stderr).toBe(0);
    expect(again.stdout).toContain('no backup from before');
    nothingUnused();
    // Some 25 containers: seconds in CI, minutes on a busy PC with Docker Desktop.
  }, 600_000);

  it('[SEC-11][CAP-10] a dump that dies half way leaves no backup, and a whole one can be restored', () => {
    ok('restic_init main');
    const before = held('main');
    const dead = backup('cat "$HALF"; return 1');
    expect(dead.status).not.toBe(0);
    expect(dead.stdout).not.toContain('done');
    expect(held('main')).toEqual(before);

    const good = backup('cat "$WHOLE"');
    expect(good.status, good.stderr).toBe(0);
    expect(held('main')).toHaveLength(before.length + 1);
    ok('restic_run main dump --tag db-main latest /db-main.dump | cmp - "$WHOLE"');
  }, 300_000);

  it('[SEC-11][CAP-10][AD-5] when the newest backup is cut off, nothing is removed', () => {
    ok('restic_init main');
    take('main', 'db-main.dump', [['db-main', 6]]);
    halfSnapshot();
    const before = held('main');
    for (const args of [time(3), `${time(3)} --go`]) {
      const res = forget(args);
      expect(res.status, res.stdout).toBe(1);
      expect(res.stderr).toContain('cannot be restored; nothing removed');
    }
    expect(held('main')).toEqual(before);
  }, 300_000);
});
