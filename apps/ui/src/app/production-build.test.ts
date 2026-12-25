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
    const screens = /^gallery-[\w-]+\.js$/;
    expect([...files.keys()].filter((n) => screens.test(n))).toEqual([]);
  });

  it('[ADS-2] [AD-1] hold the Advertising screens in a file of their own', () => {
    const own = holding('Search terms that sold nothing');
    expect(own.length).toBe(1);
    expect(holding('In plain words')).toEqual(own);
  });

  it('[VQ-1] [PL-1] hold the VAT and the P&L screen, each in a file of its own', () => {
    for (const [screen, text] of [
      ['vat', 'For your information, never added above'],
      ['profit-and-loss', 'Where the income went'],
    ] as const) {
      const own = holding(text);
      expect(own.length, screen).toBe(1);
      expect(own[0]?.startsWith(`${screen}-`), screen).toBe(true);
    }
  });

  it('[TOOL-1] [TOOL-2] hold the reminders and the notes screen', () => {
    for (const screen of ['reminders', 'notes'])
      expect([...files.keys()].filter((n) => n.startsWith(`${screen}-`)).length, screen).toBe(1);
  });

  it('[HOME-1] [FC-2] hold Home and the forecasting screen', () => {
    for (const [screen, text] of [
      ['home', 'Needs action'],
      ['forecasting', 'Suggested order'],
    ] as const) {
      const own = holding(text).filter((n) => n.startsWith(`${screen}-`));
      expect(own.length, screen).toBe(1);
    }
  });

  it('[AT-22] [HLT-3] keep each channel’s health figures in a file of its own', () => {
    const amazon = holding('Pre-fulfilment Cancel Rate');
    const ebay = holding('Cases closed without seller resolution');
    expect(amazon.length).toBeGreaterThan(0);
    expect(ebay.length).toBeGreaterThan(0);
    expect(ebay.filter((f) => amazon.includes(f))).toEqual([]);
  });

  it('[CS-6] [HLT-3] keep the Amazon and the eBay inbox in files of their own', () => {
    const amazon = holding('left to reply');
    const ebay = holding('Archived, on eBay too');
    expect(amazon.length).toBeGreaterThan(0);
    expect(ebay.length).toBeGreaterThan(0);
    expect(ebay.filter((f) => amazon.includes(f))).toEqual([]);
  });
});
