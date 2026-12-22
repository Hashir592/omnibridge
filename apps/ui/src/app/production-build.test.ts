import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { channelAccounts, companies } from '../mocks/data.ts';

// T-0323 (ADR-103): reads the files a production build really makes, so nothing the source checks
// miss can ship. It builds with the same command as the image, into a folder of its own.
const UI = join(import.meta.dirname, '../..');
const vite = join(
  dirname(createRequire(import.meta.url).resolve('vite/package.json')),
  'bin/vite.js',
);

let out = '';
const files = new Map<string, string>();

beforeAll(() => {
  out = mkdtempSync(join(tmpdir(), 'ob-ui-build-'));
  // Vitest sets NODE_ENV=test, which would make Vite build in development mode.
  const env: NodeJS.ProcessEnv = { ...process.env, NODE_ENV: 'production' };
  delete env.VITE_UI_GALLERY;
  execFileSync(process.execPath, [vite, 'build', '--outDir', out, '--emptyOutDir'], {
    cwd: UI,
    env,
    stdio: 'pipe',
  });
  for (const e of readdirSync(out, { recursive: true, withFileTypes: true }))
    if (e.isFile() && /\.(js|css|html|json)$/.test(e.name))
      files.set(e.name, readFileSync(join(e.parentPath, e.name), 'utf8'));
}, 120_000);

afterAll(() => {
  if (out) rmSync(out, { recursive: true, force: true });
});

const holding = (text: string) => [...files].filter(([, s]) => s.includes(text)).map(([n]) => n);

describe('the files of a production build', () => {
  it('[NFR-8] hold no mock path and no mock server', () => {
    expect(files.size).toBeGreaterThan(20);
    for (const text of ['/api/mock', 'mockServiceWorker', 'PIIMARK'])
      expect(holding(text), text).toEqual([]);
  });

  it('[NFR-8] hold no mock data: no demo company, account, person or email', () => {
    const texts = [
      ...companies.map((c) => c.tradingName),
      ...channelAccounts.map((a) => a.name),
      'Sam Admin',
      'Pat Packer',
      'Robin Admin',
      'Demo workspace',
      'sam.admin@',
    ];
    for (const text of texts) expect(holding(text), text).toEqual([]);
  });

  it('[NFR-8] leave out the code of every screen that is not built', () => {
    const screens =
      /^(home|account-health|advertising|customer-service|forecasting|sales-profit|reminders|notes|finance|gallery)-[\w-]+\.js$/;
    expect([...files.keys()].filter((n) => screens.test(n))).toEqual([]);
    // Text only those screens have, in case their code lands in another file.
    for (const text of ['How contribution profit is made', 'Suggested order', 'VAT payable'])
      expect(holding(text), text).toEqual([]);
  });

  it('[AT-22] [HLT-3] hold the Amazon health screen and no eBay health figure', () => {
    expect(holding('Pre-fulfilment Cancel Rate').length).toBeGreaterThan(0);
    for (const text of ['Seller level', 'eBay metrics', 'Latest eBay feedback', 'Send reply'])
      expect(holding(text), text).toEqual([]);
  });
});
