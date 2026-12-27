/**
 * The words and the links of Home (HOME-1, HOME-2). Each link carries the filter of the list the
 * count came from, so the number on the tile is the number of rows it opens.
 */
import { formatCount } from '../lib/format.ts';
import type { HomeAlert, HomeAlertKind, HomeTaskKind, Provider } from './home-api.ts';

export interface Target {
  to: string;
  search?: Record<string, string>;
}

export const CHANNEL_NAME: Record<Provider, string> = {
  amazon: 'Amazon',
  ebay: 'eBay',
  website: 'Website',
};

/** EBAY-11: by name, never by what they sold. */
export const byChannelName = (a: { provider: Provider }, b: { provider: Provider }) =>
  CHANNEL_NAME[a.provider].localeCompare(CHANNEL_NAME[b.provider], 'en-GB');

interface AlertText {
  /** After the count: "1 order oversold", "2 orders oversold". */
  one: string;
  many: string;
  detail: string;
  action: string;
  target: Target;
}

const ALERT: Record<HomeAlertKind, AlertText> = {
  authorisation_lost: {
    one: 'connection needs signing in again',
    many: 'connections need signing in again',
    detail: 'Orders and stock stopped syncing there.',
    action: 'Reconnect',
    target: { to: '/connections' },
  },
  oversold: {
    one: 'order oversold',
    many: 'orders oversold',
    detail: 'Stock went below zero. Check the shelf before these are packed.',
    action: 'View orders',
    target: { to: '/orders', search: { flag: 'oversold' } },
  },
  tracking_not_confirmed: {
    one: 'tracking number not confirmed',
    many: 'tracking numbers not confirmed',
    detail: 'The channel has not accepted them yet.',
    action: 'View orders',
    target: { to: '/orders', search: { flag: 'tracking_not_confirmed' } },
  },
  amazon_health: {
    one: 'Amazon account needs attention',
    many: 'Amazon accounts need attention',
    detail: 'Its account health is amber or red.',
    action: 'See account health',
    target: { to: '/account-health' },
  },
  ebay_health: {
    one: 'eBay account needs attention',
    many: 'eBay accounts need attention',
    detail: 'Its account health is amber or red.',
    action: 'See account health',
    target: { to: '/account-health/ebay' },
  },
  low_stock: {
    one: 'SKU to reorder now',
    many: 'SKUs to reorder now',
    detail: 'Days of cover are below lead time plus safety days.',
    action: 'View forecast',
    target: { to: '/forecasting', search: { view: 'now' } },
  },
  ebay_stale: {
    one: 'SKU with old eBay listing data',
    many: 'SKUs with old eBay listing data',
    detail: 'A listing is held by eBay’s daily change limit, or was not read for over 30 hours.',
    action: 'View stock',
    target: { to: '/stock', search: { view: 'ebay_stale' } },
  },
};

export function alertText(a: HomeAlert) {
  const t = ALERT[a.kind];
  const names = a.channel_accounts.map((c) => c.name).join(', ');
  return {
    title: `${formatCount(a.count)} ${a.count.total === 1 ? t.one : t.many}`,
    detail: names ? `${names}. ${t.detail}` : t.detail,
    action: t.action,
    target:
      a.channel_accounts.length > 0 &&
      (a.kind === 'authorisation_lost' || a.kind === 'amazon_health' || a.kind === 'ebay_health')
        ? { ...t.target, search: { accounts: a.channel_accounts.map((c) => c.id).join(',') } }
        : t.target,
  };
}

export const TASK: Record<HomeTaskKind, { label: string; target: Target }> = {
  access_review: {
    label: 'Access review to complete',
    target: { to: '/users/access-reviews' },
  },
  address_shortened: {
    label: 'Check shortened addresses',
    target: {
      to: '/orders',
      search: { flag: 'address_shortened', status: 'awaiting_dispatch' },
    },
  },
  labels_to_reconcile: {
    label: 'Labels to check with the carrier',
    target: { to: '/shipping/reconcile' },
  },
};
