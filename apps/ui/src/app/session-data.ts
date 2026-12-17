import type { SessionInfo } from '../auth/shapes.ts';
import { TABS, type Channel, type Session } from './types.ts';

/** Carriers and Amazon Ads are accounts too, but no order or listing comes from them. */
const CHANNELS: readonly string[] = ['amazon', 'ebay', 'website'] satisfies Channel[];

const isChannel = (provider: string): provider is Channel => CHANNELS.includes(provider);

const initials = (name: string) =>
  name
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((w) => w[0]?.toUpperCase() ?? '')
    .join('');

/** GET /auth/session as the screens read it; undefined until the session is inside a workspace. */
export function sessionFrom(info: SessionInfo | undefined) {
  if (!info?.workspace || info.next) return undefined;
  return {
    user: {
      name: info.user.name,
      email: info.user.email,
      initials: initials(info.user.name),
      isAdmin: info.workspace.role === 'admin',
    },
    userId: info.user.id,
    workspace: info.workspace.name,
    modules: info.modules,
    tabs: TABS.filter((t) => info.tabs.includes(t)),
    companies: info.companies.map((c) => ({
      id: c.id,
      tradingName: c.trading_name,
      badgeColour: c.badge_colour,
    })),
    channelAccounts: info.channel_accounts.flatMap((a) =>
      isChannel(a.provider)
        ? [{ id: a.id, channel: a.provider, name: a.display_name, companyId: a.company_id }]
        : [],
    ),
  } satisfies Session & { userId: string; modules: SessionInfo['modules'] };
}

/** The switcher's company, or Combined when that company is no longer permitted (TEN-5). */
export function permittedCompany(id: string, session: Session | undefined): string {
  return session && !session.companies.some((c) => c.id === id) ? 'all' : id;
}
