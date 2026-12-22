import { describe, expect, it } from 'vitest';
import { targetOf } from '../lib/notificationLink.ts';
import { BUILT, NAV, isShown, startItem, visibleNav } from './nav.ts';

const ALL = NAV.filter((n) => !n.adminOnly).map((n) => n.key);
const admin = { tabs: ALL, user: { isAdmin: true } };
const child = (...tabs: string[]) => ({ tabs, user: { isAdmin: false } });
const keys = (u: Parameters<typeof visibleNav>[0], mockups: boolean) => {
  const { main, admin: rest } = visibleNav(u, mockups);
  return [...main, ...rest].map((n) => n.key);
};

describe('the list of built screens (ADR-103)', () => {
  it('[PERM-2] in production an admin sees every built screen and no mock-up', () => {
    expect(keys(admin, false)).toEqual([
      'orders',
      'shipping',
      'stock-catalogue',
      'customer-service',
      'account-health',
      'finance',
      'connections',
      'users',
      'settings',
      'audit-log',
    ]);
    expect(keys(admin, false).every((k) => BUILT.has(k))).toBe(true);
    expect(keys(admin, true)).toEqual(NAV.map((n) => n.key));
  });

  it('[PERM-3] a child sees only their ticked tabs, and no admin page', () => {
    expect(keys(child('home', 'shipping', 'orders'), false)).toEqual(['orders', 'shipping']);
    expect(keys(child('notes'), false)).toEqual([]);
    expect(keys(undefined, false)).toEqual([]);
  });

  it('[PERM-3] sign-in opens the first screen the user may see', () => {
    expect(startItem(admin, false)?.path).toBe('/orders');
    expect(startItem(admin, true)?.path).toBe('/');
    expect(startItem(child('home', 'finance'), false)?.path).toBe('/finance');
    // A new child has no tabs (PERM-6), and one with only unbuilt tabs has nothing to open yet.
    expect(startItem(child(), false)).toBeUndefined();
    expect(startItem(child('home', 'notes'), false)).toBeUndefined();
  });

  it('[NFR-8] VAT and P&L stay out of Finance until they are built', () => {
    expect(isShown('finance-vat', false)).toBe(false);
    expect(isShown('finance-pnl', false)).toBe(false);
    expect(isShown('finance-vat', true)).toBe(true);
  });

  it('[AT-22] [HLT-3] eBay health and the message mock-ups stay out of production', () => {
    for (const s of ['account-health-ebay', 'service-messages']) {
      expect(isShown(s, false), s).toBe(false);
      expect(isShown(s, true), s).toBe(true);
    }
  });

  it('[NTF-1] a notice about an unbuilt screen does not link to a missing page', () => {
    const ads = { type: 'ads.rule_changes', tab: 'advertising' } as const;
    expect(targetOf(ads, false)).toEqual({ to: '/notifications' });
    expect(targetOf(ads, true).to).toBe('/advertising');
    expect(targetOf({ type: 'inventory.oversold', tab: 'stock-catalogue' }, false).to).toBe(
      '/stock',
    );
    expect(targetOf({ type: 'cs.negative_feedback', tab: 'customer-service' }, false).to).toBe(
      '/customer-service/amazon-feedback',
    );
    expect(targetOf({ type: 'platform.queue_depth', tab: null }, false).to).toBe('/platform');
  });
});
