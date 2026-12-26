import {
  BellRing,
  Boxes,
  ChartLine,
  HeartPulse,
  House,
  Landmark,
  Megaphone,
  MessagesSquare,
  Plug,
  ReceiptText,
  ScrollText,
  Settings,
  StickyNote,
  TrendingUp,
  Truck,
  Users,
  type LucideIcon,
} from 'lucide-react';
import type { Tab } from './types.ts';

/** A menu item, named as the contract names its tab. */
export type NavKey = Tab | 'connections' | 'users' | 'settings' | 'audit-log';

export interface NavItem {
  key: NavKey;
  label: string;
  path: string;
  icon: LucideIcon;
  adminOnly?: boolean;
}

/** PERM-4: the tickable tabs, then the admin-only ones. */
export const NAV: NavItem[] = [
  { key: 'home', label: 'Home', path: '/', icon: House },
  { key: 'orders', label: 'Orders', path: '/orders', icon: ReceiptText },
  { key: 'shipping', label: 'Shipping', path: '/shipping', icon: Truck },
  { key: 'stock-catalogue', label: 'Stock & Catalogue', path: '/stock', icon: Boxes },
  {
    key: 'customer-service',
    label: 'Customer Service',
    path: '/customer-service',
    icon: MessagesSquare,
  },
  { key: 'account-health', label: 'Account Health', path: '/account-health', icon: HeartPulse },
  { key: 'advertising', label: 'Advertising', path: '/advertising', icon: Megaphone },
  { key: 'sales-profit', label: 'Sales & Profit', path: '/sales-profit', icon: ChartLine },
  { key: 'forecasting', label: 'Forecasting', path: '/forecasting', icon: TrendingUp },
  { key: 'finance', label: 'Finance', path: '/finance', icon: Landmark },
  { key: 'reminders', label: 'Reminders', path: '/reminders', icon: BellRing },
  { key: 'notes', label: 'Notes', path: '/notes', icon: StickyNote },
  { key: 'connections', label: 'Connections', path: '/connections', icon: Plug, adminOnly: true },
  { key: 'users', label: 'Users', path: '/users', icon: Users, adminOnly: true },
  { key: 'settings', label: 'Settings', path: '/settings', icon: Settings, adminOnly: true },
  { key: 'audit-log', label: 'Audit Log', path: '/audit-log', icon: ScrollText, adminOnly: true },
];

/** A screen that may or may not work on the real server yet: a menu item, or a part of one. */
export type Screen =
  | NavKey
  | 'finance-vat'
  | 'finance-pnl'
  | 'account-health-ebay'
  | 'service-ebay-messages'
  | 'service-ebay-feedback'
  | 'service-amazon-messages';

/**
 * THE list of built screens (ADR-103): the ones that work on the real server. The menu, the
 * routes and every link follow it. The others are mock-ups: they show in
 * development only, and a production build leaves their code out. Add a screen here when its module
 * lands, and move its route out of `mockupRoutes` in router.tsx.
 */
export const BUILT: ReadonlySet<Screen> = new Set<Screen>([
  'home',
  'orders',
  'sales-profit',
  'forecasting',
  'shipping',
  'stock-catalogue',
  'customer-service', // Amazon feedback and review requests, and:
  'service-amazon-messages',
  'service-ebay-messages',
  'service-ebay-feedback',
  'account-health', // Amazon, and:
  'account-health-ebay',
  'advertising',
  'finance',
  'finance-vat',
  'finance-pnl',
  'reminders',
  'notes',
  'connections',
  'users',
  'settings',
  'audit-log',
]);

/** Mock-up screens are shown in development only. `mockups` is a parameter for the tests. */
export const isShown = (screen: string, mockups: boolean = import.meta.env.DEV): boolean =>
  mockups || (BUILT as ReadonlySet<string>).has(screen);

/** What the menu needs to know about the user. */
export interface NavUser {
  tabs: readonly string[];
  user: { isAdmin: boolean };
  /** ADS-1: while the Amazon Ads module is off, there is no Advertising in the menu. */
  modules?: { advertising: boolean };
}

/**
 * The menu of one user: the tabs their admin ticked (PERM-3), plus the admin-only ones for an
 * admin (PERM-2, PERM-4), and of those only the screens that work.
 */
export function visibleNav(
  session: NavUser | undefined,
  mockups?: boolean,
): { main: NavItem[]; admin: NavItem[] } {
  if (!session) return { main: [], admin: [] };
  const shown = NAV.filter(
    (n) =>
      isShown(n.key, mockups) &&
      (n.key !== 'advertising' || session.modules?.advertising !== false),
  );
  return {
    main: shown.filter((n) => !n.adminOnly && session.tabs.includes(n.key)),
    admin: session.user.isAdmin ? shown.filter((n) => n.adminOnly) : [],
  };
}

/** The first screen this user may open, or undefined when they have none (PERM-6). */
export function startItem(session: NavUser | undefined, mockups?: boolean): NavItem | undefined {
  const { main, admin } = visibleNav(session, mockups);
  return main[0] ?? admin[0];
}
