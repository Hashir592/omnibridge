import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const root = new URL('../../', import.meta.url);

describe('the private folder of docs (ADR-074, ADR-116 4)', () => {
  it('[SEC-5] git tracks no file of the private folder', () => {
    const git = (...args: string[]) => execFileSync('git', args, { cwd: root, encoding: 'utf8' });
    expect(git('ls-files', '--', 'docs/private/')).toBe('');
    // The question itself works: a folder that has tracked files.
    expect(git('ls-files', '--', 'scripts/')).not.toBe('');
  });

  it('[SEC-5] the secret scan leaves out the providers’ specs and nothing else of docs', () => {
    const toml = readFileSync(new URL('.gitleaks.toml', root), 'utf8');
    const list = /\npaths = \[([\s\S]*?)\n\]/.exec(toml)?.[1] ?? '';
    const paths = [...list.matchAll(/^ *'''(.+)''',$/gm)].map((m) => new RegExp(m[1] ?? ''));
    expect(paths.length).toBeGreaterThan(5);
    const left = (path: string) => paths.some((p) => p.test(path));
    // `dir` scans see absolute paths, `git` scans see relative ones.
    for (const at of ['/repo/', '']) {
      expect(left(`${at}docs/private/specs/amazon-ads/Profiles_v3.yaml`)).toBe(true);
      expect(left(`${at}docs/private/20261224-S5-to-S3.md`)).toBe(false);
      expect(left(`${at}docs/design/reference/specs/a.json`)).toBe(false);
      expect(left(`${at}docs/ops/secrets-register.md`)).toBe(false);
      expect(left(`${at}packages/crypto/src/index.ts`)).toBe(false);
    }
  });
});
