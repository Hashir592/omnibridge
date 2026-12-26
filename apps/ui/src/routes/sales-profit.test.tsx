// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import {
  act,
  cleanup,
  fireEvent,
  render as rtlRender,
  screen,
  waitFor,
  within,
} from '@testing-library/react';
import { getResponse } from 'msw';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setPersona } from '../app/persona.ts';
import { profitHandlers } from '../mocks/profitApi.ts';
import type { ProfitBreakdownRow, ProfitSummary } from './sales-profit-api.ts';
import {
  chartRows,
  percent,
  periodProblem,
  profitQuery,
  salesProfitSearch,
  type SalesProfitSearch,
} from './sales-profit-rules.ts';
import { SalesProfitPage } from './sales-profit.tsx';

const url = vi.hoisted((): { search: Record<string, unknown>; changed: () => void } => ({
  search: {},
  changed: () => {},
}));
const app = vi.hoisted(() => ({ companyId: 'all' }));
const toast = vi.hoisted(() => vi.fn());
const saveFile = vi.hoisted(() => vi.fn());
vi.mock('../kit/Toast.tsx', () => ({ useToast: () => toast }));
vi.mock('../auth/api.ts', async (real) => ({
  ...(await real<typeof import('../auth/api.ts')>()),
  saveFile,
}));
vi.mock('../components/TabGate.tsx', () => ({
  TabGate: ({ children }: { children: ReactNode }) => children,
}));
vi.mock('../app/session.tsx', () => ({
  useAppState: () => ({
    session: {
      user: { isAdmin: false },
      tabs: ['sales-profit'],
      companies: [{ id: 'co_1' }, { id: 'co_2' }],
      channelAccounts: [],
    },
    persona: 'admin',
    companyId: app.companyId,
    company: (id: string) => ({ id, tradingName: `Company ${id}`, badgeColour: '#2F7F7A' }),
  }),
}));
vi.mock('@tanstack/react-router', async (real) => {
  const { useReducer } = await import('react');
  return {
    ...(await real<typeof import('@tanstack/react-router')>()),
    getRouteApi: () => ({
      useSearch: () => {
        const [, again] = useReducer((x: number) => x + 1, 0);
        url.changed = again;
        return url.search;
      },
    }),
    useNavigate:
      () => (to: { search: (s: Record<string, unknown>) => Record<string, unknown> }) => {
        url.search = to.search(url.search);
        url.changed();
        return Promise.resolve();
      },
  };
});

/** Every request the screen sent, answered by the mock server unless a test says otherwise. */
let asked: URL[] = [];
let answer: (u: URL) => Response | undefined = () => undefined;
const json = (body: unknown, status = 200) => Response.json(body, { status });
const last = (path: string) => asked.filter((u) => u.pathname.endsWith(path)).at(-1);

const body = async <T,>(path: string): Promise<T> => {
  const res = await getResponse(profitHandlers, new Request(`http://localhost/api${path}`));
  return (await res?.json()) as T;
};
const render = () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return rtlRender(
    <QueryClientProvider client={client}>
      <SalesProfitPage />
    </QueryClientProvider>,
  );
};
const ready = () => screen.findByText('How contribution profit is made');
const table = () => screen.findByRole('table', { name: 'Profit breakdown' });

beforeEach(() => {
  asked = [];
  answer = () => undefined;
  url.search = {};
  app.companyId = 'all';
  setPersona('admin');
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  vi.stubGlobal('fetch', async (request: Request) => {
    const u = new URL(request.url);
    asked.push(u);
    return answer(u) ?? (await getResponse(profitHandlers, request)) ?? json({}, 501);
  });
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe('the address and the request', () => {
  it('[PRF-3] reads the presets, a custom range, both comparisons and the breakdown', () => {
    expect(salesProfitSearch({})).toEqual({});
    expect(
      salesProfitSearch({ period: 'last_month', compare: 'last_year', by: 'sku', page: 3 }),
    ).toEqual({ period: 'last_month', compare: 'last_year', by: 'sku', page: 3 });
    const custom = { period: 'custom', from: '2026-01-01', to: '2026-03-31' };
    expect(salesProfitSearch(custom)).toEqual(custom);
    // Nonsense falls back to the usual view; dates go with the custom period only.
    expect(salesProfitSearch({ period: 'custom', from: '2026-13-01', to: 'x' })).toEqual({});
    expect(salesProfitSearch({ period: 'today', from: '2026-01-01', by: 'share' })).toEqual({
      period: 'today',
    });
  });

  it('[PRF-3] asks for the company of the switcher, or for all by leaving it out', () => {
    expect(profitQuery({}, undefined)).toEqual({ period: 'last_30_days', compare: 'previous' });
    const s: SalesProfitSearch = { period: 'custom', from: '2026-01-01', to: '2026-01-31' };
    expect(profitQuery(s, 'co_1')).toEqual({
      company_id: 'co_1',
      period: 'custom',
      from: '2026-01-01',
      to: '2026-01-31',
      compare: 'previous',
    });
  });

  it('[PRF-3] a custom range runs forwards and holds at most 731 days', () => {
    const problem = (from: string, to: string) => periodProblem({ period: 'custom', from, to });
    expect(problem('2026-01-01', '2026-01-01')).toBeNull();
    expect(problem('2024-01-01', '2025-12-31')).toBeNull(); // 731 days
    expect(problem('2024-01-01', '2026-01-01')).toMatch(/731 days/);
    expect(problem('2026-02-01', '2026-01-31')).toMatch(/before/);
  });

  it('[PRF-3] pairs the days of two ranges by position, whichever is longer', () => {
    const point = (day: string) => ({ day }) as ProfitSummary['series'][number];
    const long = ['2026-10-01', '2026-10-02', '2026-10-03'].map(point);
    const short = ['2026-11-01', '2026-11-02'].map(point);
    const days = (a: typeof long, b: typeof long) =>
      chartRows(a, b).map((r) => [r.current?.day, r.before?.day]);
    expect(days(short, long)).toEqual([
      ['2026-11-01', '2026-10-01'],
      ['2026-11-02', '2026-10-02'],
      [undefined, '2026-10-03'],
    ]);
    expect(days(long, short).at(-1)).toEqual(['2026-10-03', undefined]);
  });

  it('[PRF-1] a margin comes in basis points, and none is a dash', () => {
    expect([percent(2829), percent(-50), percent(null)]).toEqual(['28.3%', '-0.5%', '-']);
  });
});

describe('the mock server', () => {
  it('[PRF-2][PRF-3] every breakdown and both series add up to the summary', async () => {
    const s = await body<ProfitSummary>('/sales-profit');
    const total = (points: ProfitSummary['series']) =>
      points.reduce((n, p) => n + p.figures.contribution_profit_pence, 0);
    expect(total(s.series)).toBe(s.current.contribution_profit_pence);
    expect(total(s.before_series)).toBe(s.before.contribution_profit_pence);
    for (const by of ['company', 'channel_account', 'sku', 'cluster']) {
      const { items } = await body<{ items: ProfitBreakdownRow[] }>(
        `/sales-profit/breakdown?by=${by}&limit=100`,
      );
      const sum = (key: 'gross_sales_pence' | 'contribution_profit_pence') =>
        items.reduce((n, r) => n + r.figures[key], 0);
      expect(sum('gross_sales_pence'), by).toBe(s.current.gross_sales_pence);
      expect(sum('contribution_profit_pence'), by).toBe(s.current.contribution_profit_pence);
    }
  });

  it('[PRF-3] keeps clusters as the server does: one name, one cluster per account', async () => {
    const send = async (method: string, path: string, b?: object) => {
      const res = await getResponse(
        profitHandlers,
        new Request(`http://localhost/api/profit-clusters${path}`, {
          method,
          ...(b ? { body: JSON.stringify(b) } : {}),
        }),
      );
      const saved: unknown = res?.status === 204 ? null : await res?.json();
      return { status: res?.status, body: saved };
    };
    const { items } = await body<{
      items: { id: string; name: string; channel_accounts: { id: string }[]; version: number }[];
    }>('/profit-clusters');
    const [first] = items;
    if (!first) throw new Error('no cluster');
    const taken = { name: 'New', channel_account_ids: [first.channel_accounts[0]?.id] };
    expect((await send('POST', '', taken)).status).toBe(409);
    const change = { name: 'Renamed', channel_account_ids: taken.channel_account_ids };
    const saved = await send('PUT', `/${first.id}`, { ...change, expected_version: first.version });
    expect(saved).toMatchObject({ status: 200, body: { name: 'Renamed' } });
    expect(
      (await send('PUT', `/${first.id}`, { ...change, expected_version: first.version })).status,
    ).toBe(409);
    expect((await send('DELETE', `/${first.id}`)).status).toBe(204);
    expect((await send('DELETE', `/${first.id}`)).status).toBe(404);
    setPersona('packer');
    expect((await send('POST', '', taken)).status).toBe(403);
  });
});

describe('the Sales & Profit screen', () => {
  it('[PRF-1][PRF-2] shows the figures of the period, and says ad spend is not connected', async () => {
    setPersona('starter'); // its advertising module is off
    render();
    await ready();
    const s = await body<ProfitSummary>('/sales-profit');
    expect(last('/sales-profit')?.searchParams.get('company_id')).toBeNull();
    expect(screen.getByText(/of sales after VAT/i)).toBeTruthy();
    const lines = screen.getByRole('table', { name: 'Contribution profit' });
    const ads = within(lines).getByRole('row', { name: /ad spend/i });
    expect(ads.textContent).toContain('Not connected');
    expect(ads.textContent).not.toContain('£');
    const total = within(lines).getAllByRole('row').at(-1);
    const pounds = Math.floor(Math.abs(s.current.contribution_profit_pence) / 100);
    expect(total?.textContent).toContain(pounds.toLocaleString('en-GB'));
  });

  it('[PRF-3][TEN-5] follows the company switcher, the period and the comparison', async () => {
    app.companyId = 'co_1';
    render();
    await ready();
    fireEvent.click(screen.getByRole('tab', { name: 'Last month' }));
    await waitFor(() => {
      expect(last('/sales-profit')?.searchParams.get('period')).toBe('last_month');
    });
    expect(last('/sales-profit')?.searchParams.get('company_id')).toBe('co_1');
    expect(last('/breakdown')?.searchParams.get('company_id')).toBe('co_1');
  });

  it('[PRF-3] a custom range starts on real days, and a wrong one is not asked for', async () => {
    render();
    await ready();
    fireEvent.click(screen.getByRole('tab', { name: 'Custom' }));
    await waitFor(() => {
      expect(last('/sales-profit')?.searchParams.get('from')).toMatch(/^\d{4}-\d\d-\d\d$/);
    });
    const before = asked.length;
    const from = screen.getByLabelText('From');
    fireEvent.change(from, { target: { value: '01/01/2020' } });
    fireEvent.blur(from);
    expect(await screen.findByText(/at most 731 days/)).toBeTruthy();
    expect(asked).toHaveLength(before);
  });

  it('[PRF-3] the days as a table: each beside its day of the comparison', async () => {
    const s = await body<ProfitSummary>('/sales-profit');
    const [day] = s.series;
    const [old, extra] = s.before_series;
    if (!day || !old || !extra) throw new Error('no days');
    answer = (u) =>
      u.pathname.endsWith('/sales-profit')
        ? json({
            ...s,
            series: [{ ...day, day: '2026-11-01' }],
            before_series: [
              { ...old, day: '2026-10-01' },
              { ...extra, day: '2026-10-02' },
            ],
          })
        : undefined;
    render();
    await ready();
    fireEvent.click(screen.getByRole('button', { name: 'Show table' }));
    const rows = within(
      screen.getByRole('table', { name: 'Contribution profit by day' }),
    ).getAllByRole('row');
    expect(rows).toHaveLength(3);
    expect(rows[1]?.textContent).toContain('01/11/2026');
    expect(rows[1]?.textContent).toContain('01/10/2026');
    expect(rows[2]?.textContent).toContain('02/10/2026');
  });

  it('[PRF-3][PRF-4][EBAY-11] accounts are money in the order of the server, nothing else', async () => {
    url.search = { by: 'channel_account' };
    render();
    const t = await table();
    const heads = within(t)
      .getAllByRole('columnheader')
      .map((h) => h.textContent);
    expect(heads).toEqual([
      'Name',
      'Gross sales',
      'Fees',
      'Ad spend',
      'COGS',
      'Labels',
      'Contribution',
      'Margin',
    ]);
    const { items } = await body<{ items: ProfitBreakdownRow[] }>(
      '/sales-profit/breakdown?by=channel_account',
    );
    const rows = within(t).getAllByRole('row').slice(1);
    expect(rows).toHaveLength(items.length);
    items.forEach((r, i) => {
      expect(rows[i]?.textContent).toContain(r.name);
    });
    expect(t.textContent).not.toMatch(/share|rank|orders/i);
  });

  it('[PRF-3][PRF-5] by SKU: units, the estimate mark and the row that has no SKU', async () => {
    url.search = { by: 'sku' };
    render();
    const t = await table();
    expect(within(t).getByRole('columnheader', { name: 'Units' })).toBeTruthy();
    expect(within(t).getAllByText('Allocated estimate').length).toBeGreaterThan(0);
    const rest = within(t).getAllByRole('row').at(-1);
    // It holds a share of split fees here, as the SKUs do.
    expect(rest?.textContent).toContain('Not linked to a SKU');
    expect(rest?.textContent).toContain('Allocated estimate');
  });

  it('[PRF-3] by cluster: names, the rest row, and no cluster button without an admin', async () => {
    url.search = { by: 'cluster' };
    render();
    const t = await table();
    expect(within(t).getAllByRole('row').at(-1)?.textContent).toContain('Not in a cluster');
    expect(within(t).queryByText('Allocated estimate')).toBeNull();
    expect(screen.queryByRole('button', { name: /cluster/i })).toBeNull();
  });

  it('[PRF-1] a margin of nothing is a dash', async () => {
    const s = await body<ProfitSummary>('/sales-profit');
    answer = (u) =>
      u.pathname.endsWith('/sales-profit')
        ? json({ ...s, current: { ...s.current, margin_bp: null } })
        : undefined;
    render();
    await ready();
    // The tile comes before the breakdown's column of the same name.
    expect(screen.getAllByText('Margin')[0]?.nextElementSibling?.textContent).toBe('-');
  });

  it('[PRF-5] what is not final is a plain line with its count, and nothing when all is final', async () => {
    const s = await body<ProfitSummary>('/sales-profit');
    const reply = (signals: ProfitSummary['signals']) => {
      answer = (u) => (u.pathname.endsWith('/sales-profit') ? json({ ...s, signals }) : undefined);
    };
    reply({
      fees_estimated: true,
      orders_without_fees: 1,
      lines_without_cogs: 2,
      labels_without_cost: 3,
      lines_with_provisional_vat: 4,
      ad_spend_provisional: false,
    });
    render();
    await ready();
    const list = screen.getByRole('list', { name: 'Not final yet' });
    expect(within(list).getAllByRole('listitem')).toHaveLength(4);
    expect(list.textContent).toContain('1 order has no channel fees yet');
    expect(list.textContent).toContain('2 order lines have no COGS');
    expect(screen.getAllByText('Estimate').length).toBeGreaterThan(0);
    expect(list.innerHTML).not.toMatch(/bg-(warning|danger|brand)/);
    cleanup();
    reply({
      fees_estimated: false,
      orders_without_fees: 0,
      lines_without_cogs: 0,
      labels_without_cost: 0,
      lines_with_provisional_vat: 0,
      ad_spend_provisional: false,
    });
    render();
    await ready();
    expect(screen.queryByRole('list', { name: 'Not final yet' })).toBeNull();
    expect(screen.queryByText('Estimate')).toBeNull();
  });

  it('[AD-5][AD-6][PRF-5] ad spend is a line of its own, Provisional while Amazon corrects it', async () => {
    const s = await body<ProfitSummary>('/sales-profit');
    const signals = { ...s.signals, orders_without_fees: 0 };
    const reply = (ad_spend_provisional: boolean) => {
      answer = (u) =>
        u.pathname.endsWith('/sales-profit')
          ? json({
              ...s,
              current: { ...s.current, ad_spend_pence: 12_345 },
              signals: { ...signals, ad_spend_provisional },
            })
          : undefined;
    };
    const ads = () =>
      within(screen.getByRole('table', { name: 'Contribution profit' })).getByRole('row', {
        name: /ad spend/i,
      }).textContent;
    reply(true);
    render();
    await ready();
    expect(ads()).toContain('Provisional');
    expect(ads()).toContain('−£123.45');
    expect(screen.getByRole('list', { name: 'Not final yet' }).textContent).toContain(
      'Amazon still corrects the ad spend',
    );
    cleanup();
    reply(false);
    render();
    await ready();
    expect(ads()).not.toContain('Provisional');
  });

  it('[PRF-3] the export asks for the same view and hands over the file', async () => {
    url.search = { by: 'sku', period: 'last_month', compare: 'last_year' };
    render();
    await ready();
    const press = async () => {
      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: 'Export CSV' }));
        await Promise.resolve();
      });
    };
    await press();
    await waitFor(() => {
      expect(saveFile).toHaveBeenCalledOnce();
    });
    const p = last('/breakdown/export')?.searchParams;
    expect([p?.get('by'), p?.get('period'), p?.get('compare')]).toEqual([
      'sku',
      'last_month',
      'last_year',
    ]);
    answer = (u) => (u.pathname.endsWith('/export') ? json({ code: 'internal' }, 500) : undefined);
    await press();
    await waitFor(() => {
      expect(toast).toHaveBeenCalledWith(expect.objectContaining({ tone: 'error' }));
    });
  });

  it('[PRF-3] a long breakdown has pages; a new breakdown starts at the first', async () => {
    url.search = { by: 'sku', page: 2, size: 20 };
    render();
    await table();
    expect(last('/breakdown')?.searchParams.get('page')).toBe('2');
    fireEvent.click(screen.getByRole('tab', { name: 'By company' }));
    await waitFor(() => {
      expect(last('/breakdown')?.searchParams.get('by')).toBe('company');
    });
    expect(last('/breakdown')?.searchParams.get('page')).toBe('1');
  });

  it('[PRF-1] nothing sold and no answer are both said in words', async () => {
    answer = (u) =>
      u.pathname.endsWith('/breakdown')
        ? json({ items: [], page: 1, limit: 50, total: 0, totalCapped: false })
        : undefined;
    render();
    expect(await screen.findByText('No sales or costs in this period')).toBeTruthy();
    cleanup();
    answer = () => json({ code: 'internal' }, 500);
    render();
    expect(await screen.findByText('Figures could not load')).toBeTruthy();
    expect(screen.getAllByText(/Try again in a few minutes/).length).toBeGreaterThan(0);
    answer = () => undefined;
    const [again] = screen.getAllByRole('button', { name: 'Try again' });
    if (again) fireEvent.click(again);
    await ready();
  });
});
