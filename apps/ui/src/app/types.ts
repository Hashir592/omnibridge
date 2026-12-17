/** What every screen knows about the signed-in user: their tabs, companies and accounts. */

export type Channel = 'amazon' | 'ebay' | 'website';

/** The tabs a member can be given (PERM-1), in menu order. Admin screens go by the role instead. */
export const TABS = [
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
] as const;

export type Tab = (typeof TABS)[number];

/** A company as a badge shows it: its name and its own colour, never a status colour (TEN-2). */
export interface Company {
  id: string;
  tradingName: string;
  /** A hex colour, as the company's settings hold it. */
  badgeColour: string;
}

export interface ChannelAccount {
  id: string;
  channel: Channel;
  name: string;
  companyId: string;
}

export interface Session {
  user: { name: string; initials: string; isAdmin: boolean; email: string };
  workspace: string;
  tabs: Tab[];
  companies: Company[];
  channelAccounts: ChannelAccount[];
}
