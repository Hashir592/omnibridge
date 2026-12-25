import { getResponse } from 'msw';
import { afterEach, describe, expect, it } from 'vitest';
import type { SessionInfo } from '../auth/shapes.ts';
import { enableDemoSession, resetAuthMock } from './auth.ts';
import { handlers } from './handlers.ts';
import { enterConsoleMock, resetPlatformMock } from './platform.ts';
import { setPersona } from '../app/persona.ts';

// ADR-059: the website connector is a per-workspace module toggle. With it off, the Website channel
// must not appear in any area. The "starter" persona is an admin of a workspace with it off; the
// demo admin (toggle on) is the control, so each test proves the area did show Website before.

async function json(path: string): Promise<string> {
  const res = await getResponse(handlers, new Request(`http://localhost${path}`));
  if (!res) throw new Error(`no mock handler for ${path}`);
  expect(res.status).toBe(200);
  return JSON.stringify(await res.json());
}

const mentionsWebsite = (body: string) => /website|harbourgoods\.co\.uk|ca_4/i.test(body);

async function onThenOff(path: string): Promise<{ on: boolean; off: boolean }> {
  setPersona('admin');
  const on = mentionsWebsite(await json(path));
  setPersona('starter');
  const off = mentionsWebsite(await json(path));
  return { on, off };
}

afterEach(() => {
  setPersona('admin');
  resetAuthMock();
});

describe('website_connector off (WEB-1)', () => {
  it('[WEB-1] the session says the module is off and lists no website account', async () => {
    enableDemoSession();
    setPersona('starter');
    const info = JSON.parse(await json('/api/auth/session')) as SessionInfo;
    expect(info.modules.website_connector).toBe(false);
    expect(info.channel_accounts.some((a) => a.provider === 'website')).toBe(false);
    setPersona('admin');
    const on = JSON.parse(await json('/api/auth/session')) as SessionInfo;
    expect(on.modules.website_connector).toBe(true);
    expect(on.channel_accounts.some((a) => a.provider === 'website')).toBe(true);
  });

  it('[WEB-1] Orders: no website orders in the list', async () => {
    expect(await onThenOff('/api/mock/orders?limit=100')).toEqual({ on: true, off: false });
  });

  it('[WEB-1] Home: no Website row in orders today', async () => {
    expect(await onThenOff('/api/home')).toEqual({ on: true, off: false });
  });

  it('[WEB-1] Connections: no Website card', async () => {
    expect(await onThenOff('/api/connections')).toEqual({ on: true, off: false });
  });

  it('[WEB-1] Stock: no website listing rows', async () => {
    expect(await onThenOff('/api/mock/stock/skus?limit=100')).toEqual({ on: true, off: false });
  });

  it('[WEB-1] Sales & Profit: no website account or cluster in the breakdowns', async () => {
    const path = '/api/sales-profit/breakdown?by=';
    expect(await onThenOff(`${path}channel_account`)).toEqual({ on: true, off: false });
    // The website's account is the one that is in no cluster, so its row goes with it.
    const rest = async () =>
      (JSON.parse(await json(`${path}cluster`)) as { items: { id: string | null }[] }).items.filter(
        (r) => r.id === null,
      ).length;
    setPersona('admin');
    expect(await rest()).toBe(1);
    setPersona('starter');
    expect(await rest()).toBe(0);
  });

  it('[WEB-1] Finance: no website sales line in the P&L', async () => {
    const day = (n: number) => new Date(Date.now() - n * 86_400_000).toISOString().slice(0, 10);
    const path = `/api/finance/profit-and-loss?company_id=co_2&from=${day(90)}&to=${day(1)}`;
    expect(await onThenOff(path)).toEqual({ on: true, off: false });
  });
});

describe('module switches in the platform console (PLAT-2)', () => {
  it('[PLAT-2][ADS-1] switching one module leaves the other as it was', async () => {
    enterConsoleMock();
    const { items } = JSON.parse(await json('/api/platform/workspaces')) as {
      items: { id: string; modules: Record<string, boolean> }[];
    };
    const on = items.find((w) => w.modules.website_connector);
    const res = await getResponse(
      handlers,
      new Request(`http://localhost/api/platform/workspaces/${on?.id ?? ''}/modules`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ advertising: true }),
      }),
    );
    expect(await res?.json()).toEqual({ website_connector: true, advertising: true });
    resetPlatformMock();
  });
});
