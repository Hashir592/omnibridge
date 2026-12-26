/**
 * Mock signed-in user (T-0301). Two personas let Hashir see permission mirroring (PERM-3/PERM-4):
 * an admin who sees every tab and company, and a packer child with Orders + Shipping for two companies.
 * A third persona is the admin of a second workspace whose website connector is off (ADR-059), so
 * the Website channel disappears everywhere.
 * The handlers read the same persona, so lists and counts shrink with it, as the server would.
 */
import { getPersona } from '../app/persona.ts';
import { channelAccounts, companies, newAccounts } from './data.ts';
import type { SessionInfo } from '../auth/shapes.ts';
import { inConsoleMock, mockIncident } from './consoleState.ts';
import { TABS } from '../app/types.ts';
import type { Channel, Session, Tab } from './types.ts';

const ALL_TABS: Tab[] = [...TABS];

/**
 * The workspace a sign-in in this page entered, as the auth mock knows it (set by mocks/auth.ts,
 * which imports this file). Undefined until a sign-in reaches a workspace; the persona decides then.
 */
let signedInModules: () => { website_connector: boolean; advertising: boolean } | undefined = () =>
  undefined;

export function setSignedInModules(
  fn: () => { website_connector: boolean; advertising: boolean } | undefined,
): void {
  signedInModules = fn;
}

/** The website_connector module of the current workspace (WEB-1): the mock data follows it. */
export function websiteConnector(): boolean {
  return signedInModules()?.website_connector ?? getPersona() !== 'starter';
}

/** The advertising module of the current workspace (ADS-1): on in the demo one, off in the starter. */
export function advertisingOn(): boolean {
  return signedInModules()?.advertising ?? getPersona() !== 'starter';
}

/** False for the Website channel when the workspace's website connector is off. */
export function channelOn(channel: Channel): boolean {
  return channel !== 'website' || websiteConnector();
}

/**
 * What GET /auth/session answers for the demo persona (ADR-062), so the mock-ups open straight into
 * the app without signing in. The demo admin's workspace has the website connector on; the starter
 * workspace has it off (WEB-1).
 */
export function personaSessionInfo(): SessionInfo {
  const s = currentSession();
  if (inConsoleMock()) return consoleSessionInfo(s.user.name, s.user.email, `usr_${getPersona()}`);
  const workspace =
    getPersona() === 'starter'
      ? { id: 'ws_3', name: s.workspace, role: 'admin' as const }
      : {
          id: 'ws_1',
          name: s.workspace,
          role: getPersona() === 'admin' ? ('admin' as const) : ('member' as const),
        };
  return {
    user: { id: `usr_${getPersona()}`, name: s.user.name, email: s.user.email },
    next: null,
    platform: false,
    workspace,
    modules: { website_connector: websiteConnector(), advertising: advertisingOn() },
    ...mockVisible(),
    incident: mockIncident(),
  };
}

/** The mock user's tabs, companies and accounts, as GET /auth/session answers them. */
export function mockVisible(): Pick<SessionInfo, 'tabs' | 'companies' | 'channel_accounts'> {
  const s = currentSession();
  return {
    tabs: s.tabs,
    companies: s.companies.map((c) => ({
      id: c.id,
      trading_name: c.tradingName,
      badge_colour: c.badgeColour,
    })),
    channel_accounts: s.channelAccounts.map((a) => ({
      id: a.id,
      provider: a.channel,
      display_name: a.name,
      company_id: a.companyId,
    })),
  };
}

/** Before a workspace, in the picker and in the console there is nothing to see. */
export const NOTHING_VISIBLE = { tabs: [], companies: [], channel_accounts: [] };

/** GET /auth/session in the platform console: no workspace, modules off (PS-032). */
export function consoleSessionInfo(name: string, email: string, id: string): SessionInfo {
  return {
    user: { id, name, email },
    next: null,
    platform: true,
    workspace: null,
    modules: { website_connector: false, advertising: false },
    ...NOTHING_VISIBLE,
    incident: mockIncident(),
  };
}

// A new workspace in the demo has its own empty company list, separate from the seeded one.
export let signupWorkspace:
  { name: string; companies: Session['companies']; skipped: Set<string> } | undefined;

export function setSignupWorkspace(name?: string): void {
  signupWorkspace = name ? { name, companies: [], skipped: new Set() } : undefined;
}

export function currentSession(): Session {
  if (signupWorkspace) {
    return {
      user: { name: 'New User', initials: 'NU', isAdmin: true, email: 'new.user@example.test' },
      workspace: signupWorkspace.name,
      tabs: ALL_TABS,
      companies: signupWorkspace.companies,
      channelAccounts: [],
    };
  }
  if (getPersona() === 'starter') {
    return {
      user: {
        name: 'Robin Admin',
        initials: 'RA',
        isAdmin: true,
        email: 'robin.admin@example.com',
      },
      workspace: 'Starter workspace',
      tabs: ALL_TABS,
      companies,
      channelAccounts: channelAccounts.filter((a) => channelOn(a.channel)),
    };
  }
  if (getPersona() === 'admin') {
    return {
      user: { name: 'Sam Admin', initials: 'SA', isAdmin: true, email: 'sam.admin@example.com' },
      workspace: 'Demo workspace',
      tabs: ALL_TABS,
      companies,
      channelAccounts: [...channelAccounts, ...newAccounts],
    };
  }
  const allowed = new Set(['co_1', 'co_2']);
  return {
    user: { name: 'Pat Packer', initials: 'PP', isAdmin: false, email: 'pat.packer@example.com' },
    workspace: 'Demo workspace',
    tabs: ['home', 'orders', 'shipping'],
    companies: companies.filter((c) => allowed.has(c.id)),
    channelAccounts: channelAccounts.filter((a) => allowed.has(a.companyId)),
  };
}
