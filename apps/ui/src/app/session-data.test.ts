import { describe, expect, it } from 'vitest';
import type { SessionInfo } from '../auth/shapes.ts';
import { permittedCompany, sessionFrom } from './session-data.ts';

const info: SessionInfo = {
  user: { id: 'u1', name: 'Demo Child Example', email: 'demo.child@example.test' },
  next: null,
  platform: false,
  workspace: { id: 'w1', name: 'Example workspace', role: 'member' },
  modules: { website_connector: true, advertising: false },
  tabs: ['orders', 'finance'],
  companies: [{ id: 'c1', trading_name: 'Example One', badge_colour: '#4f5bb5' }],
  channel_accounts: [
    { id: 'a1', provider: 'ebay', display_name: 'eBay one', company_id: 'c1' },
    { id: 'a2', provider: 'amazon_ads', display_name: 'Ads one', company_id: 'c1' },
    { id: 'a3', provider: 'evri', display_name: 'Evri one', company_id: 'c1' },
    { id: 'a4', provider: 'website', display_name: 'Site one', company_id: 'c1' },
  ],
  incident: null,
};

describe('the session the screens read', () => {
  it('[PERM-1] [TEN-5] holds exactly the tabs and companies the server permits', () => {
    const s = sessionFrom(info);
    expect(s?.tabs).toEqual(['orders', 'finance']);
    expect(s?.companies).toEqual([
      { id: 'c1', tradingName: 'Example One', badgeColour: '#4f5bb5' },
    ]);
    expect(s?.user).toMatchObject({ initials: 'DC', isAdmin: false });
  });

  it('[PERM-2] an admin goes by the role; admin-only tab keys are not member tabs', () => {
    const s = sessionFrom({
      ...info,
      workspace: { id: 'w1', name: 'Example workspace', role: 'admin' },
      tabs: ['home', 'orders', 'settings', 'users'],
    });
    expect(s?.user.isAdmin).toBe(true);
    expect(s?.tabs).toEqual(['home', 'orders']);
  });

  it('[TEN-5] channel filters leave out carriers and Amazon Ads', () => {
    expect(sessionFrom(info)?.channelAccounts.map((a) => a.channel)).toEqual(['ebay', 'website']);
  });

  it('[USR-2] there is no session before a workspace or while a step is open', () => {
    expect(sessionFrom(undefined)).toBeUndefined();
    expect(sessionFrom({ ...info, workspace: null })).toBeUndefined();
    expect(sessionFrom({ ...info, next: 'terms' })).toBeUndefined();
  });

  it('[TEN-5] a company taken away while the app is open falls back to Combined', () => {
    const s = sessionFrom(info);
    expect(permittedCompany('c1', s)).toBe('c1');
    expect(permittedCompany('c2', s)).toBe('all');
    expect(permittedCompany('all', s)).toBe('all');
  });
});
