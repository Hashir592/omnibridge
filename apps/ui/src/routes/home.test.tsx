// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import {
  RouterProvider,
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
} from '@tanstack/react-router';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { getResponse } from 'msw';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setPersona } from '../app/persona.ts';
import { homeHandlers } from '../mocks/homeApi.ts';
import { HomePage } from './home.tsx';
import type { Home, HomeOrder, HomeOrders } from './home-api.ts';

const api = vi.hoisted(() => ({ home: vi.fn(), ordersToday: vi.fn() }));
vi.mock('./home-api.ts', () => ({ homeApi: api }));
const app = vi.hoisted(() => ({ companyId: 'all', tabs: ['home'] }));
vi.mock('../app/session.tsx', () => ({
  useAppState: () => ({
    session: {
      companies: [{ id: 'c-1' }, { id: 'c-2' }],
      tabs: app.tabs,
      user: { isAdmin: false },
    },
    persona: 'admin',
    companyId: app.companyId,
    company: (id: string) => ({ id, tradingName: `Company ${id}`, badgeColour: '#2F7F7A' }),
  }),
}));

const n = (total: number, capped = false) => ({ total, capped });
/** What the server sends a user with the Home tab only: nothing but the date. */
const NOTHING: Home = {
  as_of: '2026-12-24T09:30:00.000Z',
  today: '2026-12-24',
  orders_today: null,
  dispatch: null,
  sales: null,
  alerts: [],
  reminders: null,
  tasks: [],
};
const FULL: Home = {
  ...NOTHING,
  orders_today: [
    { provider: 'website', count: n(40) },
    { provider: 'amazon', count: n(7) },
    { provider: 'ebay', count: n(12) },
  ],
  dispatch: { awaiting: n(31), overdue: n(3), today: n(11), tomorrow: n(9) },
  sales: [
    { period: 'today', orders: 59, units: 71, gross_sales_pence: 123_456 },
    { period: 'last_7_days', orders: 300, units: 380, gross_sales_pence: 999_900 },
    { period: 'last_30_days', orders: 1_300, units: 1_600, gross_sales_pence: 4_000_005 },
  ],
  alerts: [
    {
      kind: 'authorisation_lost',
      severity: 'critical',
      count: n(1),
      channel_accounts: [{ id: 'a-1', name: 'Shop One' }],
    },
    { kind: 'oversold', severity: 'critical', count: n(2), channel_accounts: [] },
    { kind: 'tracking_not_confirmed', severity: 'warning', count: n(4), channel_accounts: [] },
    {
      kind: 'amazon_health',
      severity: 'warning',
      count: n(2),
      channel_accounts: [
        { id: 'a-2', name: 'UK Main' },
        { id: 'a-3', name: 'UK Second' },
      ],
    },
    {
      kind: 'ebay_health',
      severity: 'warning',
      count: n(1),
      channel_accounts: [{ id: 'a-4', name: 'Outlet' }],
    },
    { kind: 'low_stock', severity: 'warning', count: n(5), channel_accounts: [] },
    { kind: 'ebay_stale', severity: 'info', count: n(10_000, true), channel_accounts: [] },
  ],
  reminders: {
    count: n(7),
    items: [
      { id: 'r-1', title: 'Send the figures', due_at: '2020-01-02T09:00:00.000Z', overdue: true },
      { id: 'r-2', title: 'Book a collection', due_at: '2099-06-01T13:30:00.000Z', overdue: false },
    ],
  },
  tasks: [
    { kind: 'access_review', count: n(1) },
    { kind: 'address_shortened', count: n(6) },
    { kind: 'labels_to_reconcile', count: n(2) },
  ],
};
const order = (over: Partial<HomeOrder> = {}): HomeOrder => ({
  id: 'o-1',
  order_ref: '204-111',
  placed_at: '2026-12-24T08:05:00.000Z',
  company_id: 'c-1',
  total_gross_pence: 1_999,
  status: 'awaiting_dispatch',
  ...over,
});

function show() {
  const root = createRootRoute();
  const router = createRouter({
    routeTree: root.addChildren([
      createRoute({ getParentRoute: () => root, path: '/', component: HomePage }),
      createRoute({ getParentRoute: () => root, path: '/orders', component: () => 'The orders' }),
    ]),
    history: createMemoryHistory({ initialEntries: ['/'] }),
  });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const ui = () => (
    <QueryClientProvider client={client}>
      <RouterProvider router={router as never} />
    </QueryClientProvider>
  );
  const { container } = render(ui());
  return {
    container,
    /** The company switcher changed: read the page again with it. */
    switchTo: async (id: string) => {
      app.companyId = id;
      await router.invalidate();
      cleanup();
      render(ui());
    },
  };
}
const href = (name: string | RegExp) => {
  const link = screen.getByRole('link', { name });
  return decodeURIComponent(link.getAttribute('href') ?? '');
};
const card = (title: string) => {
  const section = screen.getByRole('heading', { name: title }).closest('section');
  if (!section) throw new Error(`no card ${title}`);
  return within(section);
};

beforeEach(() => {
  app.companyId = 'all';
  app.tabs = ['home'];
  api.home.mockResolvedValue(FULL);
  api.ordersToday.mockResolvedValue({ items: [order()], count: n(12) });
});
afterEach(() => {
  cleanup();
  vi.resetAllMocks();
  setPersona('admin');
});

describe('Home', () => {
  it('[PERM-3] a user without the Home tab starts on their first screen', async () => {
    app.tabs = ['orders', 'shipping'];
    show();
    await screen.findByText('The orders');
    expect(api.home).not.toHaveBeenCalled();
  });

  it('[PERM-6] a new user without tabs is told to ask their admin', async () => {
    app.tabs = [];
    show();
    await screen.findByText('You have no pages yet');
    expect(api.home).not.toHaveBeenCalled();
  });

  it('[HOME-2] a tile the server did not send is not there, and nothing says it is missing', async () => {
    api.home.mockResolvedValue(NOTHING);
    const { container } = show();
    await screen.findByText(/Nothing needs action/);
    expect(screen.getAllByRole('heading').map((h) => h.textContent)).toEqual([
      'Home',
      'Needs action',
    ]);
    expect(container.textContent).not.toMatch(/access|£|orders today|dispatch/i);
    expect(screen.queryByRole('button')).toBeNull();
  });

  it('[HOME-1] [HOME-2] [INV-9] [NTF-5] every alert has its count and opens the list it counts', async () => {
    show();
    const alerts = within((await screen.findByText(/1 connection needs/)).closest('ul') as never);
    const rows = alerts.getAllByRole('listitem').map((li) => ({
      text: li.textContent,
      to: decodeURIComponent(within(li).getByRole('link').getAttribute('href') ?? ''),
    }));
    expect(rows.map((r) => r.to)).toEqual([
      '/connections?accounts=a-1',
      '/orders?flag=oversold',
      '/orders?flag=tracking_not_confirmed',
      '/account-health?accounts=a-2,a-3',
      '/account-health/ebay?accounts=a-4',
      '/forecasting?view=now',
      '/stock?view=ebay_stale',
    ]);
    expect(rows[0]?.text).toMatch(/^Critical: .*Shop One/);
    expect(rows[1]?.text).toContain('2 orders oversold');
    expect(rows[2]?.text).toMatch(/^Warning: 4 tracking numbers/);
    expect(rows[3]?.text).toContain('UK Main, UK Second');
    expect(rows[5]?.text).toContain('5 SKUs');
    expect(rows[6]?.text).toMatch(/^Info: 10,000\+ SKUs/);
    expect(screen.getByText('2 critical,')).toBeTruthy();
  });

  it('[HOME-1] alerts are an icon and text, never a tinted box', async () => {
    const { container } = show();
    await screen.findByText(/2 orders oversold/);
    expect(container.querySelector('[class*="-bg"], [class*="bg-brand-50"]')).toBeNull();
  });

  it('[HOME-1] [HOME-2] [SHP-1] dispatch counts open the desk with the same filter', async () => {
    show();
    await screen.findByText('orders awaiting dispatch');
    expect(card('Dispatch').getByText('31')).toBeTruthy();
    expect(href(/Past ship-by 3/)).toBe('/shipping?due=overdue');
    expect(href(/Due today 11/)).toBe('/shipping?due=today');
    expect(href(/Due tomorrow 9/)).toBe('/shipping?due=tomorrow');
    expect(href('Open shipping desk')).toBe('/shipping');
  });

  it('[HOME-1] [HOME-2] sales by period, each opening that period', async () => {
    show();
    const row = await screen.findByRole('row', { name: /Last 30 days/ });
    expect(row.textContent).toBe('Last 30 days1,3001,600£40,000.05');
    expect(href('Today')).toBe('/sales-profit?period=today');
    expect(href('Last 7 days')).toBe('/sales-profit?period=last_7_days');
    expect(href('Last 30 days')).toBe('/sales-profit?period=last_30_days');
  });

  it('[HOME-1] [TOOL-1] reminders show the count, the first ones, and how late they are', async () => {
    show();
    await screen.findByText('Send the figures');
    const c = card('Reminders due');
    expect(c.getByText(/^Overdue \d/)).toBeTruthy();
    expect(c.getByText('14:30')).toBeTruthy(); // 13:30 UTC in summer
    expect(href('View all 7')).toBe('/reminders?due=today');
  });

  it('[HOME-1] [USR-9] each task opens its list', async () => {
    show();
    await screen.findByText('Pending tasks');
    expect(href(/Access review.* 1$/)).toBe('/users/access-reviews');
    expect(href(/shortened address.* 6$/i)).toBe(
      '/orders?flag=address_shortened&status=awaiting_dispatch',
    );
    expect(href(/labels to check.* 2$/i)).toBe('/shipping/reconcile');
  });

  it('[HOME-2] follows the company switcher', async () => {
    const { switchTo } = show();
    await screen.findByText('Dispatch');
    expect(api.home).toHaveBeenLastCalledWith(undefined);
    await switchTo('c-2');
    await waitFor(() => {
      expect(api.home).toHaveBeenLastCalledWith('c-2');
    });
    fireEvent.click(await screen.findByRole('button', { name: /eBay/ }));
    await screen.findByText('204-111');
    expect(api.ordersToday).toHaveBeenLastCalledWith('ebay', 'c-2');
  });

  it('[HOME-1] says so when it cannot load, and tries again', async () => {
    api.home.mockRejectedValueOnce(new Error('500'));
    show();
    const alert = await screen.findByRole('alert');
    fireEvent.click(within(alert).getByRole('button', { name: 'Try again' }));
    expect(await screen.findByText('Dispatch')).toBeTruthy();
    expect(screen.queryByRole('alert')).toBeNull();
  });
});

describe('orders today', () => {
  it('[HOME-1] [EBAY-11] channels come by name, with a count and no share or ranking', async () => {
    const { container } = show();
    await screen.findByText('Orders today');
    const c = card('Orders today');
    const rows = c.getAllByRole('listitem').map((li) => {
      const button = within(li).getByRole('button').getAttribute('aria-label');
      return [button, li.querySelector('.num')?.textContent];
    });
    expect(rows).toEqual([
      ["Show today's Amazon orders", '7'],
      ["Show today's eBay orders", '12'],
      ["Show today's Website orders", '40'],
    ]);
    expect(c.getByText('59')).toBeTruthy();
    expect(container.textContent).not.toContain('%');
    expect(container.querySelector('[style*="width"]')).toBeNull();
  });

  it('[HOME-3] reads the orders only when a channel is opened, one channel at a time', async () => {
    show();
    const amazon = await screen.findByRole('button', { name: "Show today's Amazon orders" });
    expect(amazon.getAttribute('aria-expanded')).toBe('false');
    expect(api.ordersToday).not.toHaveBeenCalled();
    fireEvent.click(amazon);
    const panel = await screen.findByRole('region', { name: "Today's Amazon orders" });
    expect(amazon.getAttribute('aria-expanded')).toBe('true');
    expect(amazon.getAttribute('aria-controls')).toBe(panel.id);
    expect(api.ordersToday).toHaveBeenCalledWith('amazon', undefined);

    fireEvent.click(screen.getByRole('button', { name: "Show today's eBay orders" }));
    await screen.findByRole('region', { name: "Today's eBay orders" });
    expect(screen.getAllByRole('region')).toHaveLength(1);
    expect(amazon.getAttribute('aria-expanded')).toBe('false');
  });

  it('[HOME-3] Esc closes the panel and gives the focus back to its button', async () => {
    show();
    const ebay = await screen.findByRole('button', { name: "Show today's eBay orders" });
    fireEvent.click(ebay);
    const row = await screen.findByRole('link', { name: /204-111/ });
    row.focus();
    fireEvent.keyDown(row, { key: 'Escape' });
    expect(screen.queryByRole('region')).toBeNull();
    expect(document.activeElement).toBe(ebay);
  });

  it('[HOME-3] an order shows its reference, time, company, total and status, and opens', async () => {
    show();
    fireEvent.click(await screen.findByRole('button', { name: /eBay/ }));
    const row = await screen.findByRole('link', { name: /204-111/ });
    expect(row.textContent).toBe('204-11108:05Company c-1£19.99Awaiting dispatch');
    expect(row.getAttribute('href')).toBe('/orders/o-1');
    expect(href('View all 12')).toBe('/orders?placed=today&provider=ebay');
    expect(href('View all')).toBe('/orders?placed=today');
  });

  it('[HOME-3] a buyer detail that came by mistake is not shown', async () => {
    const leaked = { ...order(), buyer: { name: 'Zed Leak', postcode: 'ZZ9' } };
    api.ordersToday.mockResolvedValue({ items: [leaked], count: n(1) });
    const { container } = show();
    fireEvent.click(await screen.findByRole('button', { name: /eBay/ }));
    await screen.findByText('204-111');
    expect(container.textContent).not.toMatch(/Zed|Leak|ZZ9/);
  });

  it('[HOME-3] no orders yet, and a read that failed, each say so', async () => {
    api.ordersToday.mockResolvedValueOnce({ items: [], count: n(0) });
    show();
    fireEvent.click(await screen.findByRole('button', { name: /Website/ }));
    expect(await screen.findByText(/No Website orders yet today/)).toBeTruthy();
    api.ordersToday.mockRejectedValueOnce(new Error('500'));
    fireEvent.click(screen.getByRole('button', { name: /eBay/ }));
    const again = await screen.findByRole('button', { name: 'Try again' });
    fireEvent.click(again);
    expect(await screen.findByText('204-111')).toBeTruthy();
  });

  it('[HOME-2] [HOME-3] without the Orders tab there is no card and no chevron', async () => {
    api.home.mockResolvedValue({ ...FULL, orders_today: null });
    show();
    await screen.findByText('Dispatch');
    expect(screen.queryByText('Orders today')).toBeNull();
    expect(screen.queryByRole('button')).toBeNull();
  });
});

describe('the mock server', () => {
  // The contract's fields by its generated types: one too many or too few does not compile.
  const HOME: Record<keyof Home, true> = {
    as_of: true,
    today: true,
    orders_today: true,
    dispatch: true,
    sales: true,
    alerts: true,
    reminders: true,
    tasks: true,
  };
  const ORDER: Record<keyof HomeOrder, true> = {
    id: true,
    order_ref: true,
    placed_at: true,
    company_id: true,
    total_gross_pence: true,
    status: true,
  };
  const fields = (of: object) => Object.keys(of).sort();
  const ask = async <T,>(path: string): Promise<T> => {
    const res = await getResponse(homeHandlers, new Request(`http://localhost/api${path}`));
    if (!res) throw new Error(`no handler for ${path}`);
    return (await res.json()) as T;
  };

  it('[HOME-1] [HOME-2] answers as the contract says, and by the user’s tabs', async () => {
    const all = await ask<Home>('/home');
    expect(fields(all)).toEqual(fields(HOME));
    expect(all.dispatch && all.sales && all.reminders && all.orders_today).toBeTruthy();
    expect(all.alerts.find((a) => a.kind === 'ebay_stale')?.count.total).toBeGreaterThan(1);
    expect(all.alerts.map((a) => a.kind)).toContain('authorisation_lost');
    setPersona('packer');
    const packer = await ask<Home>('/home');
    expect(fields(packer)).toEqual(fields(HOME));
    expect([packer.sales, packer.reminders]).toEqual([null, null]);
    expect(packer.dispatch).not.toBeNull();
    // The packer has the Orders and Shipping tabs, so only the alerts about orders.
    const kinds = packer.alerts.map((a) => a.kind);
    expect(kinds.length).toBeGreaterThan(0);
    expect(kinds.filter((k) => !['oversold', 'tracking_not_confirmed'].includes(k))).toEqual([]);
    expect(packer.tasks.map((t) => t.kind)).not.toContain('access_review');
  });

  it('[HOME-3] the quick view holds the fields of the contract and at most 10 orders', async () => {
    const all = await ask<Home>('/home');
    for (const { provider, count } of all.orders_today ?? []) {
      const got = await ask<HomeOrders>(`/home/orders-today?provider=${provider}`);
      expect(fields(got)).toEqual(['count', 'items']);
      for (const o of got.items) expect(fields(o)).toEqual(fields(ORDER));
      expect(got.count).toEqual(count);
      expect(got.items.length).toBe(Math.min(10, count.total));
    }
  });
});
