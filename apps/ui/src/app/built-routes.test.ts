// @vitest-environment jsdom
import type { AnyRoute } from '@tanstack/react-router';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { BUILT, NAV, type NavKey, type Screen } from './nav.ts';

// F-T0323-01 (ADR-105): BUILT says which screens ship, and the router decides which routes a
// production build has. They are two lists, so this reads the production router and compares them.

/** Pages of the app shell that are no menu item: every signed-in user has them. */
const EVERYONE = ['/notifications', '/notifications/$notificationId'];

let routes: AnyRoute[] = [];

beforeAll(async () => {
  // As in a production build: router.tsx reads this flag when it is loaded.
  vi.stubEnv('DEV', false);
  vi.resetModules();
  const { router } = await import('../router.tsx');
  routes = Object.values<AnyRoute>(router.routesByPath);
}, 60_000);

afterAll(() => {
  vi.unstubAllEnvs();
});

/** The menu item a route belongs to: /orders/$orderId is part of Orders. */
const keyOf = (path: string): NavKey | undefined =>
  NAV.find((n) => path === n.path || (n.path !== '/' && path.startsWith(`${n.path}/`)))?.key;

const pathOf = (r: AnyRoute) => (r.fullPath as string).replace(/(.)\/$/, '$1');
/** Sign-in, invites and the console have their own frame: they are not screens of the menu. */
const inShell = () => routes.filter((r) => r.options.staticData?.bare !== true).map(pathOf);

describe('the production routes and the list of built screens (F-T0323-01)', () => {
  it('[PERM-3] [NFR-8] every built screen has its route', () => {
    const paths = inShell();
    const missing = NAV.filter((n) => BUILT.has(n.key) && !paths.includes(n.path));
    expect(missing.map((n) => n.key)).toEqual([]);
    expect(BUILT.size).toBeGreaterThan(0);
  });

  it('[PERM-3] [NFR-8] every route belongs to a built screen', () => {
    const stray = inShell().filter((path) => {
      const key = keyOf(path);
      return key === undefined ? !EVERYONE.includes(path) : !BUILT.has(key);
    });
    expect(stray).toEqual([]);
  });

  it('[VQ-1] [PL-1] VAT and the P&L have their page exactly when they are built', () => {
    for (const [screen, path] of [
      ['finance-vat', '/finance'],
      ['finance-pnl', '/finance/profit-and-loss'],
    ] as const) {
      const page = routes.find((r) => pathOf(r) === path)?.options.component;
      expect(page !== undefined, path).toBe(BUILT.has(screen));
    }
  });

  it('[CS-1] [CS-6] [HLT-3] each part of a tab has its route exactly when it is built', () => {
    const PARTS: Array<[Screen, string]> = [
      ['account-health-ebay', '/account-health/ebay'],
      ['service-ebay-messages', '/customer-service'],
      ['service-ebay-feedback', '/customer-service/ebay-feedback'],
      ['service-amazon-messages', '/customer-service/amazon-messages'],
    ];
    for (const [screen, path] of PARTS)
      expect(inShell().includes(path), path).toBe(BUILT.has(screen));
    expect(BUILT.has('service-amazon-messages')).toBe(true);
  });
});
