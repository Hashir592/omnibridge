import { describe, expect, it } from 'vitest';
import { targetOf } from '../lib/notificationLink.ts';
import { BUILT, NAV, isShown, startItem, visibleNav } from './nav.ts';

const ALL = NAV.filter((n) => !n.adminOnly).map((n) => n.key);
const admin = { tabs: ALL, user: { isAdmin: true } };
const child = (...tabs: string[]) => ({ tabs, user: { isAdmin: false } });
const notice = (type: string, tab: string | null, kind: string) => ({
  type,
  tab,
  record: { kind, id: 'r-1' },
});
const keys = (u: Parameters<typeof visibleNav>[0], mockups: boolean) => {
  const { main, admin: rest } = visibleNav(u, mockups);
  return [...main, ...rest].map((n) => n.key);
};

describe('the list of built screens (ADR-103)', () => {
  it('[PERM-2] in production an admin sees every built screen and no mock-up', () => {
    expect(keys(admin, false)).toEqual([
      'home',
      'orders',
      'shipping',
      'stock-catalogue',
      'customer-service',
      'account-health',
      'advertising',
      'sales-profit',
      'forecasting',
      'finance',
      'reminders',
      'notes',
      'connections',
      'users',
      'settings',
      'audit-log',
    ]);
    expect(keys(admin, false).every((k) => BUILT.has(k))).toBe(true);
    expect(keys(admin, true)).toEqual(NAV.map((n) => n.key));
  });

  it('[PERM-3] a child sees only their ticked tabs, and no admin page', () => {
    const packer = child('home', 'shipping', 'orders');
    expect(keys(packer, false)).toEqual(['home', 'orders', 'shipping']);
    expect(keys(child('notes'), false)).toEqual(['notes']);
    expect(keys(child('advertising'), false)).toEqual(['advertising']);
    expect(keys(undefined, false)).toEqual([]);
  });

  it('[PERM-3] a refused page leads to the first screen the user may see', () => {
    expect(startItem(admin, false)?.path).toBe('/');
    expect(startItem(admin, true)?.path).toBe('/');
    expect(startItem(child('advertising', 'finance'), false)?.path).toBe('/advertising');
    // A new child has no tabs (PERM-6).
    expect(startItem(child(), false)).toBeUndefined();
  });

  it('[ADS-1] a workspace without the advertising module has no Advertising in the menu', () => {
    const off = { ...admin, modules: { website_connector: true, advertising: false } };
    expect(keys(off, false)).not.toContain('advertising');
    expect(keys({ ...off, modules: { ...off.modules, advertising: true } }, false)).toContain(
      'advertising',
    );
  });

  it('[VQ-1] [PL-1] VAT and the P&L are built', () => {
    expect(isShown('finance-vat', false)).toBe(true);
    expect(isShown('finance-pnl', false)).toBe(true);
  });

  it('[CS-1] [CS-6] [HLT-3] the eBay screens and the Amazon messages are built', () => {
    for (const s of [
      'account-health-ebay',
      'service-ebay-messages',
      'service-ebay-feedback',
      'service-amazon-messages',
    ])
      expect(isShown(s, false), s).toBe(true);
  });

  it('[NTF-1] a notice links to the screen it is about', () => {
    const ads = notice('ads.rule_changes', 'advertising', 'ads_rule');
    expect(targetOf(ads, undefined, false).to).toBe('/advertising');
    const oversold = notice('inventory.oversold', 'stock-catalogue', 'sku');
    expect(targetOf(oversold, undefined, false).to).toBe('/stock');
    expect(targetOf(notice('platform.queue_depth', null, 'queue'), undefined, false).to).toBe(
      '/platform',
    );
  });

  it('[NTF-1] [FC-2] a low stock notice opens what to reorder now', () => {
    const low = notice('forecast.low_stock', 'forecasting', 'sku');
    expect(targetOf(low, undefined, false)).toEqual({
      to: '/forecasting',
      search: { view: 'now' },
    });
  });

  it('[NTF-1] [HLT-3] a feedback notice opens the screen of its own channel', () => {
    const of = (kind: string) =>
      targetOf(notice('cs.negative_feedback', 'customer-service', kind), undefined, false);
    expect(of('ebay_feedback')).toEqual({ to: '/customer-service/ebay-feedback' });
    expect(of('amazon_feedback')).toEqual({ to: '/customer-service/amazon-feedback' });
  });

  it('[NTF-1] [CS-1] an eBay message notice opens that conversation', () => {
    const n = notice('cs.ebay_message', 'customer-service', 'ebay_conversation');
    expect(targetOf(n, 'ebay', false)).toEqual({ to: '/customer-service', search: { c: 'r-1' } });
  });

  it('[NTF-1] [CS-6] an Amazon message notice opens that conversation in the Amazon inbox', () => {
    const to = '/customer-service/amazon-messages';
    const n = notice('cs.amazon_message', 'customer-service', 'amazon_conversation');
    expect(targetOf(n, 'amazon', false)).toEqual({ to, search: { c: 'r-1' } });
    const refused = notice('cs.amazon_message_refused', 'customer-service', 'channel_account');
    expect(targetOf(refused, 'amazon', false)).toEqual({ to });
  });

  it('[NTF-1] [HLT-3] a health notice opens the health screen of its account’s channel', () => {
    for (const type of ['health.status_changed', 'health.band_changed']) {
      const n = notice(type, 'account-health', 'channel_account');
      expect(targetOf(n, 'ebay', false).to, type).toBe('/account-health/ebay');
      expect(targetOf(n, 'amazon', false).to, type).toBe('/account-health');
      expect(targetOf(n, undefined, false).to, type).toBe('/account-health');
    }
  });
});
