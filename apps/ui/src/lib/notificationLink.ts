import { isShown } from '../app/nav.ts';
import type { Notification } from '../auth/api.ts';
import { formatInt } from './format.ts';

/** Where a notification leads: the tab of its record, or a more exact view for some types. */
export interface NotificationTarget {
  to: string;
  search?: Record<string, string>;
}

const TAB_PATH: Record<string, string> = {
  home: '/',
  orders: '/orders',
  shipping: '/shipping',
  'stock-catalogue': '/stock',
  'customer-service': '/customer-service',
  'account-health': '/account-health',
  advertising: '/advertising',
  'sales-profit': '/sales-profit',
  forecasting: '/forecasting',
  finance: '/finance',
  reminders: '/reminders',
  notes: '/notes',
  connections: '/connections',
  users: '/users',
  settings: '/settings',
  'audit-log': '/audit-log',
};

const BY_TYPE: Record<string, NotificationTarget> = {
  'inventory.oversold': { to: '/stock', search: { view: 'oversold' } },
  'inventory.sync_failed': { to: '/stock', search: { view: 'sync' } },
  'tracking.unconfirmed': { to: '/orders', search: { flag: 'tracking_not_confirmed' } },
  // Amazon's for now: eBay feedback has no real screen yet (CS-3).
  'cs.negative_feedback': { to: '/customer-service/amazon-feedback' },
  'orders.atoz_return': { to: '/orders/returns' },
  // Sent before the due date as well as after it, so Unpaid: it holds the overdue ones too.
  'finance.bill_due': { to: '/finance/expenses', search: { view: 'unpaid' } },
  'finance.recurring_created': { to: '/finance/expenses' },
  'ads.rule_changes': { to: '/advertising', search: { section: 'rules' } },
  'pii.erasure_failed': { to: '/users/buyer-data' },
};

/**
 * A platform notice (no tab) belongs to the console. A notice about a screen that is not built yet
 * stays in the notification centre, so its link never leads nowhere.
 */
export function targetOf(
  n: Pick<Notification, 'type' | 'tab'>,
  mockups?: boolean,
): NotificationTarget {
  if (n.tab !== null && !isShown(n.tab, mockups)) return { to: '/notifications' };
  return BY_TYPE[n.type] ?? { to: n.tab === null ? '/platform' : (TAB_PATH[n.tab] ?? '/') };
}

const KIND: Record<string, string> = {
  sku: 'SKU',
  channel_account: 'Channel account',
  ads_rule: 'Ads rule',
};

const humanise = (key: string) =>
  key
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .replace(/_/g, ' ')
    .toLowerCase();

export const kindLabel = (kind: string): string =>
  KIND[kind] ?? humanise(kind).replace(/^./, (c) => c.toUpperCase());

/**
 * The line under the title (PS-030: the server sends no detail text). Built from the record's kind
 * and the counts in its params; IDs and flags are never shown.
 */
export function detailOf(n: Pick<Notification, 'record' | 'params'>): string {
  const bits = [kindLabel(n.record.kind)];
  for (const [key, value] of Object.entries(n.params)) {
    if (typeof value === 'number')
      bits.push(`${formatInt(value)} ${key === 'count' ? 'affected' : humanise(key)}`);
  }
  return bits.join(' · ');
}
