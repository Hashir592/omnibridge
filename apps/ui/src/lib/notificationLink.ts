import { isShown } from '../app/nav.ts';
import type { Notification } from '../auth/api.ts';
import type { Channel } from '../app/types.ts';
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
  'cs.negative_feedback': { to: '/customer-service/amazon-feedback' },
  'cs.amazon_message_refused': { to: '/customer-service/amazon-messages' },
  'forecast.low_stock': { to: '/forecasting', search: { view: 'now' } },
  'orders.atoz_return': { to: '/orders/returns' },
  // Sent before the due date as well as after it, so Unpaid: it holds the overdue ones too.
  'finance.bill_due': { to: '/finance/expenses', search: { view: 'unpaid' } },
  'finance.recurring_created': { to: '/finance/expenses' },
  'ads.rule_changes': { to: '/advertising', search: { section: 'rules' } },
  'ads.rule_stopped': { to: '/advertising', search: { section: 'rules' } },
  'pii.erasure_failed': { to: '/users/buyer-data' },
};

const HEALTH = ['health.status_changed', 'health.band_changed'];

/** Amazon and eBay have their own screens (HLT-3): the record's kind or its account says which. */
function byChannel(
  n: Pick<Notification, 'type' | 'record'>,
  channel: Channel | undefined,
): NotificationTarget | undefined {
  if (n.type === 'cs.negative_feedback' && n.record.kind === 'ebay_feedback')
    return { to: '/customer-service/ebay-feedback' };
  if (n.type === 'cs.ebay_message' && n.record.kind === 'ebay_conversation')
    return { to: '/customer-service', search: { c: n.record.id } };
  if (n.type === 'cs.amazon_message' && n.record.kind === 'amazon_conversation')
    return { to: '/customer-service/amazon-messages', search: { c: n.record.id } };
  if (HEALTH.includes(n.type) && channel === 'ebay') return { to: '/account-health/ebay' };
  return undefined;
}

/**
 * A platform notice (no tab) belongs to the console. A notice about a screen that is not built yet
 * stays in the notification centre, so its link never leads nowhere. `channel` is the one of the
 * notice's account, when the user can see that account.
 */
export function targetOf(
  n: Pick<Notification, 'type' | 'tab' | 'record'>,
  channel?: Channel,
  mockups?: boolean,
): NotificationTarget {
  if (n.tab !== null && !isShown(n.tab, mockups)) return { to: '/notifications' };
  return (
    byChannel(n, channel) ??
    BY_TYPE[n.type] ?? { to: n.tab === null ? '/platform' : (TAB_PATH[n.tab] ?? '/') }
  );
}

const KIND: Record<string, string> = {
  sku: 'SKU',
  channel_account: 'Channel account',
  ads_rule: 'Ads rule',
  amazon_feedback: 'Amazon feedback',
  ebay_feedback: 'eBay feedback',
  ebay_conversation: 'eBay conversation',
  amazon_conversation: 'Amazon conversation',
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
