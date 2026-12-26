import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import * as contract from '../../packages/contract/src/index.ts';
import {
  assertLocalTarget,
  assertMockProviders,
  COMPOSE_HOSTS,
  whyNotThisStack,
} from '../../tests/load/host-guard.ts';
import {
  evaluate,
  PAGES,
  thresholds,
  VIEWS,
  YEAR_PAGES,
  type DatabaseFacts,
  type Metrics,
} from '../../tests/load/measurements.ts';
import {
  ACCOUNTS_PER_WORKSPACE,
  profileFrom,
  PROFILES,
  spreadUsers,
  workspaceOfUser,
} from '../../tests/load/profile.ts';

const read = (path: string) => readFileSync(new URL(`../../${path}`, import.meta.url), 'utf8');

describe('load test: the host guard', () => {
  it.each([
    'http://localhost:8080',
    'https://LOCALHOST:8443/api/home',
    'http://127.0.0.1',
    'http://[::1]:8080/',
    'http://web:8080',
    'http://provider-mocks:8080',
  ])('[INT-3] lets the local stack through: %s', (url) => {
    expect(assertLocalTarget(url)).toBe(url);
  });

  it.each([
    'https://example.com',
    'https://preview.omnibridge.co.uk',
    'http://localhost.example.com',
    'http://web.example.com:8080',
    'http://localhost@example.com/',
    'http://web:8080@example.com/',
    'http://example.com\\@localhost/',
    'http://localhost\\.example.com',
    'http://localhost?@example.com',
    'http://localhost#@example.com',
    'http://127.0.0.2',
    'http://127.1',
    'http://2130706433',
    'http://0.0.0.0',
    'http://[::ffff:127.0.0.1]',
    'http://[::2]',
    'http://10.0.0.1',
    'http://localhost.',
    '//localhost',
    'ftp://localhost',
    'localhost:8080',
    ' http://localhost',
    'http://localhost\n.example.com',
    'http://',
    '',
  ])('[INT-3] refuses everything else: %j', (url) => {
    expect(() => assertLocalTarget(url)).toThrow(/refused/);
  });

  it('[INT-3] names only services that the compose files have', () => {
    const files = ['compose.yaml', 'compose.dev.yaml'].map((f) => read(`infra/compose/${f}`));
    for (const host of COMPOSE_HOSTS) {
      expect(files.some((f) => f.includes(`\n  ${host}:\n`))).toBe(true);
    }
  });

  it('[INT-3] needs the mock providers, said out loud and local', () => {
    expect(() => {
      assertMockProviders('mock', 'http://provider-mocks:8080');
    }).not.toThrow();
    for (const [mode, url] of [
      ['live', 'http://provider-mocks:8080'],
      ['sandbox', 'http://provider-mocks:8080'],
      ['', 'http://provider-mocks:8080'],
      [undefined, 'http://provider-mocks:8080'],
      ['mock', 'https://example.com'],
      ['mock', undefined],
    ] as const) {
      expect(() => {
        assertMockProviders(mode, url);
      }).toThrow(/refused/);
    }
  });

  it('[INT-3] loads a dev stack or an empty server, never one with somebody else on it', () => {
    const dev = { own: 0, devSeed: 1, other: 0, realCredentials: 0 };
    expect(whyNotThisStack(dev, false)).toBeUndefined();
    expect(whyNotThisStack({ ...dev, own: 100 }, false)).toBeUndefined();
    expect(whyNotThisStack({ ...dev, devSeed: 0 }, false)).toMatch(/--server/);
    expect(whyNotThisStack({ ...dev, devSeed: 0 }, true)).toBeUndefined();
    // The flag opens an empty server, not a live one.
    for (const server of [true, false]) {
      expect(whyNotThisStack({ ...dev, other: 1 }, server)).toMatch(/1 workspace/);
      expect(whyNotThisStack({ ...dev, realCredentials: 1 }, server)).toMatch(/credentials/);
      expect(whyNotThisStack({ ...dev, other: Number.NaN }, server)).toMatch(/could not read/);
    }
  });

  it('[INT-3] is asked by the script and by k6, and no redirect is followed', () => {
    const k6 = read('tests/load/load.ts');
    expect(k6).toMatch(/const TARGET = assertLocalTarget\(/);
    expect(k6).toMatch(/maxRedirects: 0/);
    expect(k6).not.toMatch(/https?:\/\/(?!website-)/);
    const script = read('scripts/load-test.sh');
    // The guard comes before anything is written.
    expect(script.indexOf('helper guard')).toBeGreaterThan(0);
    expect(script.indexOf('helper guard')).toBeLessThan(script.indexOf('touched=1\n'));
    expect(script.indexOf('helper stack')).toBeLessThan(script.indexOf('seed-workspace.sql'));
  });

  it('[CAP-2] starts and removes only a stack of its own, with its own volumes and networks', () => {
    const script = read('scripts/load-test.sh');
    // Every compose command goes through one list, and that list names the project.
    expect(script.match(/docker compose /g)).toHaveLength(1);
    expect(script).toMatch(/compose=\(docker compose -p omnibridge-load /);
    const own = read('tests/load/compose.load.yaml');
    const networks = [
      ...read('infra/compose/compose.yaml').matchAll(/^ {2}(\w+):\n {4}name: \1$/gm),
      ...read('infra/compose/compose.dev.yaml').matchAll(/^ {2}(\w+):\n {4}name: \1$/gm),
    ].map((m) => m[1] ?? '');
    expect(networks).toContain('ob_mocks');
    expect(networks).toContain('ob_db');
    for (const name of networks) {
      expect(own).toMatch(new RegExp(`^ {2}${name}:(?: \\{|\\n {4}) ?name: load_`, 'm'));
    }
  });
});

describe('load test: the sizes', () => {
  it('[CAP-2][CAP-3][CAP-4] full is the design size of PRD 9.1', () => {
    const p = PROFILES.full;
    expect(p.workspaces).toBe(100);
    expect(p.workspaces * ACCOUNTS_PER_WORKSPACE).toBe(1_000);
    expect(p.users).toBe(500);
    expect(p.skus).toBe(50_000);
    expect(p.skus * p.listingsPerSku).toBe(200_000);
    expect(p.orders).toBe(100_000);
    expect(p.orders + (p.workspaces - 1) * p.otherOrders).toBeGreaterThanOrEqual(20_000 * 52);
    expect(p.ordersPerMinute).toBe(20);
    expect(p.labels).toBe(50);
  });

  it('[CAP-3] a size can be set, and a wrong one is refused', () => {
    expect(profileFrom('small', { LOAD_ORDERS: '5000' }).orders).toBe(5_000);
    expect(profileFrom('small', { LOAD_LISTINGS_PER_SKU: '' })).toEqual(PROFILES.small);
    for (const env of [
      { LOAD_ORDERS: '1; DROP TABLE x' },
      { LOAD_LISTINGS_PER_SKU: '10' },
      { LOAD_THINK_MIN: '9' },
      { LOAD_WEBSITE_SKUS: '900' },
    ]) {
      expect(() => profileFrom('small', env)).toThrow(/LOAD_/);
    }
    expect(() => profileFrom('huge')).toThrow(/small or full/);
  });

  it('[CAP-3] the users are spread over every workspace; the page users work in the big one', () => {
    const p = PROFILES.full;
    const spread = Array.from({ length: spreadUsers(p) }, (_, i) => workspaceOfUser(p, i + 1));
    expect(new Set(spread).size).toBe(p.workspaces);
    expect(workspaceOfUser(p, spreadUsers(p) + 1)).toBe(1);
  });
});

describe('load test: the measurements', () => {
  const id = '10ad7e57-0000-4000-8000-000000000001';
  const context = {
    companyId: id,
    from: '2025-12-26',
    to: '2026-12-25',
    quarterFrom: '2026-09-27',
    deepOrdersPage: 200,
    deepStockPage: 200,
  };
  const routes = Object.values(contract)
    .flatMap((value): unknown[] => (Array.isArray(value) ? value : []))
    .filter(
      (r): r is contract.AnyRoute =>
        typeof r === 'object' && r !== null && 'method' in r && 'path' in r,
    );

  it.each([...PAGES, ...YEAR_PAGES, ...VIEWS])(
    '[CAP-7] $name is a route of the contract with the query names it knows',
    (page) => {
      const url = new URL(page.path(context, id), 'http://web');
      const parts = url.pathname.split('/');
      const matches = routes.filter((r) => {
        const want = r.path.split('/');
        return (
          r.method === 'GET' &&
          want.length === parts.length &&
          want.every((w, i) => w.startsWith(':') || w === parts[i])
        );
      });
      const route = matches.find((r) => r.path === url.pathname) ?? matches[0];
      expect(route).toBeDefined();
      const query = Object.fromEntries(url.searchParams);
      if (Object.keys(query).length === 0) return;
      const parsed = route?.query?.safeParse(query);
      expect(parsed?.error).toBeUndefined();
      // An unknown name would be dropped in silence and measure another page.
      expect(Object.keys(parsed?.data as object)).toEqual(
        expect.arrayContaining(Object.keys(query)),
      );
    },
  );

  const p = PROFILES.small;
  /** Every measurement passes. */
  const metrics = (): Record<string, { values: Record<string, number> }> => ({
    ...Object.fromEntries(
      Object.keys(thresholds(p)).map((name) => [
        name,
        { values: { count: 38, 'p(95)': 400, max: 900, rate: 0 } },
      ]),
    ),
    vus: { values: { value: 0, min: 0, max: 15 } },
    label_batch: { values: { count: 1, max: 30_000 } },
  });
  const facts: DatabaseFacts = {
    workspaces: 3,
    accounts: 33,
    skus: 500,
    listings: 2_000,
    year_orders: 2_000,
    website_orders: 88,
    pushes: 100,
    pushes_on_time: 95,
    sales_without_push: 0,
  };
  const failing = (m: Metrics, db: DatabaseFacts) =>
    evaluate(p, m, db).flatMap((l) => (l.ok ? [] : [`${l.id} ${l.name}`]));

  it('[CAP-7] a good run passes, with a line for every page', () => {
    expect(failing(metrics(), facts)).toEqual([]);
    const names = evaluate(p, metrics(), facts).map((l) => l.name);
    expect(names).toEqual(
      expect.arrayContaining([...PAGES, ...YEAR_PAGES].map((page) => page.name)),
    );
  });

  it('[CAP-2][CAP-5][CAP-7][CAP-8] what was not measured fails', () => {
    const none = {
      workspaces: 0,
      accounts: 0,
      skus: 0,
      listings: 0,
      year_orders: 0,
      website_orders: 0,
      pushes: 0,
      pushes_on_time: 0,
      sales_without_push: 0,
    };
    expect(evaluate(p, {}, none).filter((l) => l.ok)).toEqual([]);
  });

  it('[CAP-7] a slow page, a failing page and one with too few answers each fail alone', () => {
    const slow = metrics();
    slow['http_req_duration{page:home}'] = { values: { count: 38, 'p(95)': 1_000 } };
    expect(failing(slow, facts)).toEqual(['CAP-7 home']);
    const broken = metrics();
    broken['http_req_failed{page:forecast}'] = { values: { rate: 0.5 } };
    expect(failing(broken, facts)).toEqual(['CAP-7 forecast']);
    const few = metrics();
    few['http_req_duration{page:year_sku}'] = { values: { count: 1, 'p(95)': 10 } };
    expect(failing(few, facts)).toEqual(['CAP-7, ADR-116 year_sku']);
  });

  it('[CAP-7] a full year has 2 seconds, By SKU and Home 1 (ADR-116, ADR-120)', () => {
    const limits = Object.fromEntries([...PAGES, ...YEAR_PAGES].map((x) => [x.name, x.limitMs]));
    expect(limits).toMatchObject({
      home: 1_000,
      year_sku: 1_000,
      year_summary: 2_000,
      year_company: 2_000,
      year_channel_account: 2_000,
    });
  });

  it('[CAP-5] 95% of the pushes in time passes, less does not, nor does a sale without one', () => {
    const name = 'CAP-5 stock pushes after a sale';
    expect(failing(metrics(), { ...facts, pushes_on_time: 94 })).toEqual([name]);
    expect(failing(metrics(), { ...facts, sales_without_push: 1 })).toEqual([name]);
  });

  it('[CAP-2] an order that was answered but is not in the database fails the run', () => {
    expect(failing(metrics(), { ...facts, website_orders: 87 })).toHaveLength(1);
  });
});
