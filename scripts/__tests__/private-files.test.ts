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
    const paths = [...list.matchAll(/^ *'''(.+)''',$/gm)].map((m) => m[1]);
    // The whole list, so that no wider path (all of the private folder, say) gets in unseen. Each
    // starts at a slash or the start: `dir` scans see absolute paths, `git` scans relative ones.
    // The specs are left out at the root only, which `dir` scans see as /repo (scripts/gitleaks.sh).
    expect(paths).toEqual([
      '(^|/)node_modules/',
      '(^|/)dist/',
      String.raw`(^|/)\.astro/`,
      String.raw`(^|/)pnpm-lock\.yaml$`,
      '(^|/)playwright-report/',
      '(^|/)test-results/',
      String.raw`(^|/)infra/compose/\.secrets/`,
      String.raw`(^|/)infra/compose/\.local/`,
      '^(/repo/)?docs/private/specs/',
      String.raw`(^|/)infra/secrets/dev\.age\.key$`,
    ]);
    const specs = /^(\/repo\/)?docs\/private\/specs\//;
    expect(paths).toContain(specs.source.replaceAll('\\/', '/'));
    for (const base of ['', '/repo/']) {
      expect(specs.test(`${base}docs/private/specs/a.ts`)).toBe(true);
      expect(specs.test(`${base}docs/private/a.md`)).toBe(false);
      expect(specs.test(`${base}packages/x/docs/private/specs/a.ts`)).toBe(false);
    }
  });
});
