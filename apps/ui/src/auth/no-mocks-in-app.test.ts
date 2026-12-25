import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, normalize, relative, sep } from 'node:path';
import { describe, expect, it } from 'vitest';

// T-0304: msw must never reach a production build (ADR-046). The mock-up
// screens may use the mock data layer (mocks/api.ts, plain fetch) until their module is built, but
// never msw itself or the modules that define MSW handlers. The only exception is main.tsx, which
// starts the mocks behind import.meta.env.DEV. This guards the source; app/production-build.test.ts
// reads the built files, where no mock code of any kind may be (ADR-103).
const SRC = join(import.meta.dirname, '..');
const MSW_MODULES =
  /from\s+['"](msw(\/[^'"]*)?|[./]+(\/mocks)?\/(handlers|browser|auth)\.ts)['"]|import\(\s*['"]msw/;

function files(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const path = join(dir, e.name);
    if (e.isDirectory()) return e.name === 'mocks' ? [] : files(path);
    return /\.tsx?$/.test(e.name) && !/\.test\.tsx?$/.test(e.name) ? [path] : [];
  });
}

/** Runtime imports (not `import type`) of a module, as paths relative to SRC or package names. */
const IMPORT = /^import\s+([^;]*?)\s*from\s+['"]([^'"]+)['"]/gms;

/** What each module imports at runtime: read once, because every app module starts a search. */
const imports = new Map<string, string[]>();
function runtimeImports(file: string): string[] {
  let found = imports.get(file);
  if (!found) {
    let text = '';
    try {
      text = readFileSync(join(SRC, file), 'utf8');
    } catch {
      // Not a file of ours, so nothing to follow.
    }
    // `import type` disappears at build time, so it never pulls a module in.
    found = [...text.matchAll(IMPORT)]
      .filter((m) => !/^type\b/.test(m[1] ?? ''))
      .map((m) => m[2] ?? '');
    imports.set(file, found);
  }
  return found;
}

/** The chain from `start` to a module that imports msw, following runtime imports; null if none. */
function mswChain(start: string): string[] | null {
  const seen = new Map<string, string | null>([[start, null]]);
  const queue = [start];
  while (queue.length > 0) {
    const file = queue.shift() as string;
    for (const target of runtimeImports(file)) {
      if (/^msw(\/|$)/.test(target)) {
        const chain = [file];
        let p = seen.get(file) ?? null;
        while (p) {
          chain.push(p);
          p = seen.get(p) ?? null;
        }
        return chain;
      }
      if (!target.startsWith('.')) continue;
      const next = normalize(join(dirname(file), target))
        .split(sep)
        .join('/');
      if (!seen.has(next)) {
        seen.set(next, file);
        queue.push(next);
      }
    }
  }
  return null;
}

describe('production code and the mocks', () => {
  it('[NFR-8] no app module imports msw or an MSW handler module', () => {
    const offenders = files(SRC)
      .filter((f) => relative(SRC, f) !== 'main.tsx')
      .filter((f) => MSW_MODULES.test(readFileSync(f, 'utf8')))
      .map((f) => relative(SRC, f));
    expect(offenders).toEqual([]);
  });

  it('[NFR-8] the guard catches an import of the auth mock', () => {
    expect(MSW_MODULES.test("import { DEMO_TOTP } from '../../mocks/auth.ts';")).toBe(true);
    expect(MSW_MODULES.test("import { http } from 'msw/http';")).toBe(true);
    expect(MSW_MODULES.test("import type { MfaResult } from '../../auth/shapes.ts';")).toBe(false);
    expect(MSW_MODULES.test("import { mockApi } from '../mocks/api.ts';")).toBe(false);
  });

  it('[NFR-8] nothing the app imports at runtime reaches msw, even through a mock module', () => {
    const offenders = files(SRC)
      .map((f) => relative(SRC, f).split(sep).join('/'))
      .filter((f) => f !== 'main.tsx')
      .flatMap((f) => {
        const chain = mswChain(f);
        return chain ? [chain.reverse().join(' -> ')] : [];
      });
    expect(offenders).toEqual([]);
  });
});
