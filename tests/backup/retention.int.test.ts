import { spawnSync } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const repoRoot = fileURLToPath(new URL('../../', import.meta.url));
const DAY = 86_400_000;

/** restic's --time format, in UTC (the restic container runs in UTC). */
const resticTime = (d: Date) => d.toISOString().slice(0, 19).replace('T', ' ');

// A-004 (ADR-069): the auditor's proof was that --keep-daily 3 kept January db-pii snapshots
// after a gap in the nightly runs, because it counts days that have snapshots. DEL-2 needs an
// absolute limit: no db-pii copy older than 3 days by its own time, whatever the count.
describe('db-pii backup retention (A-004)', () => {
  it('[DEL-2] after a 40-day gap in backups no db-pii snapshot older than 3 days is left', () => {
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      BACKUP_DIR: mkdtempSync(join(tmpdir(), 'ob-retention-')),
    };
    const bash = (script: string) => {
      const res = spawnSync('bash', ['-c', script], { cwd: repoRoot, env, encoding: 'utf8' });
      if (res.status !== 0) throw new Error(`${script}: ${res.stderr}`);
      return res.stdout;
    };
    const now = Date.now();
    bash('source infra/backup/lib.sh && restic_init main && restic_init pii');
    // Three nightly runs 45 to 43 days ago, then nothing for 40 days, then tonight's run.
    for (const daysAgo of [45, 44, 43, 0]) {
      env.SNAPSHOT_TIME = resticTime(new Date(now - daysAgo * DAY));
      bash(
        'source infra/backup/lib.sh && echo synthetic | restic_run pii backup --quiet ' +
          '--host omnibridge --tag db-pii --stdin --stdin-filename db-pii.dump --time "$SNAPSHOT_TIME"',
      );
    }

    expect(bash('infra/backup/retention.sh')).toContain('retention: done');

    const left = JSON.parse(
      bash('source infra/backup/lib.sh && restic_run pii snapshots --json --tag db-pii'),
    ) as { time: string }[];
    const ages = left.map((s) => (now - Date.parse(s.time.replace(/(\.\d{3})\d+/, '$1'))) / DAY);
    expect(ages).toHaveLength(1);
    expect(Math.max(...ages)).toBeLessThan(3);
  }, 300_000);
});

// P-013, ADR-103 (7): db-main keeps 14 daily snapshots and the 6-hourly dumps of 48 hours, both by
// their own age, so a deleted Amazon account has left every copy by day 24 (AMZ-13).
describe('db-main and journal retention (P-013)', () => {
  it('[SEC-11][AMZ-13] keeps 14 days of daily dumps, 48 hours of 6-hourly ones and 31 days of the journal, nothing older', () => {
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      BACKUP_DIR: mkdtempSync(join(tmpdir(), 'ob-retention-main-')),
    };
    const bash = (script: string) => {
      const res = spawnSync('bash', ['-c', script], { cwd: repoRoot, env, encoding: 'utf8' });
      if (res.status !== 0) throw new Error(`${script}: ${res.stderr}`);
      return res.stdout;
    };
    const now = Date.now();
    /** One synthetic snapshot per age, in one container. */
    const take = (tag: string, daysAgo: readonly number[]) => {
      env.TAG = tag;
      env.TIMES = daysAgo
        .map((d) => resticTime(new Date(now - d * DAY)).replace(' ', 'T'))
        .join(' ');
      bash(
        'source infra/backup/lib.sh && restic_run main --docker -e TAG -e TIMES --entrypoint sh -- -c ' +
          `'for t in $TIMES; do echo "synthetic $t" | restic backup --quiet --host omnibridge ` +
          `--tag "$TAG" --stdin --stdin-filename db-main.dump --time "$(echo $t | tr T " ")" || exit 1; done'`,
      );
    };
    const ages = (tag: string) =>
      (
        JSON.parse(
          bash(`source infra/backup/lib.sh && restic_run main snapshots --json --tag ${tag}`),
        ) as { time: string }[]
      )
        .map((s) => (now - Date.parse(s.time.replace(/(\.\d{3})\d+/, '$1'))) / DAY)
        .map((d) => Math.round(d * 100) / 100)
        .sort((a, b) => a - b);

    bash('source infra/backup/lib.sh && restic_init main && restic_init pii');
    // A gap in the nightly runs: a count alone would keep the old ones.
    take('db-main', [75, 45, 20, 15, 13, 5, 0]);
    take('db-main-6h', [9, 2.25, 1.75, 1.5, 0.25, 0]);
    take(
      'journal',
      Array.from({ length: 35 }, (_, i) => i),
    );

    expect(bash('infra/backup/retention.sh')).toContain('retention: done');

    expect(ages('db-main')).toEqual([0, 5, 13]);
    expect(ages('db-main-6h')).toEqual([0, 0.25, 1.5, 1.75]);
    expect(ages('journal')).toHaveLength(31);
    expect(Math.max(...ages('journal'))).toBe(30);
    // What a forgotten snapshot held is gone from the packs too, not only unlisted.
    const stats = bash(
      'source infra/backup/lib.sh && restic_run main prune --dry-run --max-unused 0 --verbose',
    );
    expect(stats).toMatch(/unused size after prune: 0 B/);
    expect(stats).toMatch(/total prune:\s+0 blobs/);
  }, 300_000);
});
