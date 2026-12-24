// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import {
  RouterProvider,
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
} from '@tanstack/react-router';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { getResponse } from 'msw';
import type { ComponentType } from 'react';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { handlers } from '../mocks/handlers.ts';
import { router as appRouter } from '../router.tsx';
import type { HomeAlertKind, HomeTaskKind } from './home-api.ts';
import { TASK, alertText, type Target } from './home-rules.ts';
import { OrdersPage } from './orders.tsx';
import { RemindersPage } from './reminders.tsx';
import { StockPage } from './stock/list.tsx';

// HOME-2: a link on Home opens its list with the filter on. The addresses are read by the app's own
// router, and the pages ask the mock server.

vi.mock('../kit/Toast.tsx', () => ({ useToast: () => vi.fn() }));
vi.mock('../auth/api.ts', async (real) => ({
  ...(await real<typeof import('../auth/api.ts')>()),
  saveFile: vi.fn(),
}));
vi.mock('../app/session.tsx', async () => {
  const { currentSession } = await import('../mocks/session.ts');
  const session = { ...currentSession(), userId: 'usr_admin' };
  return {
    useAppState: () => ({
      session,
      persona: 'admin',
      companyId: 'all',
      company: (id: string) => session.companies.find((c) => c.id === id),
    }),
  };
});

type Read = (s: Record<string, unknown>) => Record<string, unknown>;
const readerOf = (path: string) => {
  const routes = appRouter.routesByPath as unknown as Record<
    string,
    { options: { validateSearch?: Read } } | undefined
  >;
  const route = routes[path];
  if (!route) throw new Error(`no route ${path}`);
  return route.options.validateSearch;
};

let asked: URL[] = [];
const last = (path: string) => asked.filter((u) => u.pathname === `/api${path}`).at(-1);

function show(path: string, search: string, component: ComponentType) {
  const root = createRootRoute();
  const router = createRouter({
    routeTree: root.addChildren([
      createRoute({
        getParentRoute: () => root,
        path,
        validateSearch: readerOf(path) as Read,
        component,
      }),
    ]),
    history: createMemoryHistory({ initialEntries: [`${path}${search}`] }),
  });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <RouterProvider router={router as never} />
    </QueryClientProvider>,
  );
  return router;
}

// jsdom has no layout, so the table's scroll box cannot scroll.
beforeAll(() => {
  Object.defineProperty(Element.prototype, 'scrollTo', {
    configurable: true,
    value: () => undefined,
  });
});
afterAll(() => {
  Reflect.deleteProperty(Element.prototype, 'scrollTo');
});
beforeEach(() => {
  asked = [];
  vi.stubGlobal('fetch', async (input: Request) => {
    asked.push(new URL(input.url));
    return (await getResponse(handlers, input)) ?? new Response(null, { status: 404 });
  });
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('the lists Home opens', () => {
  it('[HOME-2] the app reads every link of Home without losing a filter', () => {
    const alerts: Record<HomeAlertKind, true> = {
      authorisation_lost: true,
      oversold: true,
      tracking_not_confirmed: true,
      amazon_health: true,
      ebay_health: true,
      low_stock: true,
      ebay_stale: true,
    };
    const targets: Target[] = [
      ...(Object.keys(alerts) as HomeAlertKind[]).map(
        (kind) =>
          alertText({
            kind,
            severity: 'info',
            count: { total: 1, capped: false },
            channel_accounts: [],
          }).target,
      ),
      ...(Object.keys(TASK) as HomeTaskKind[]).map((kind) => TASK[kind].target),
      { to: '/reminders', search: { due: 'today' } },
      { to: '/orders', search: { placed: 'today', provider: 'ebay' } },
      ...['overdue', 'today', 'tomorrow'].map((due) => ({ to: '/shipping', search: { due } })),
      ...['today', 'last_7_days'].map((period) => ({ to: '/sales-profit', search: { period } })),
    ];
    for (const { to, search = {} } of targets)
      expect(readerOf(to)?.(search) ?? {}, to).toEqual(search);
  });

  it('[HOME-2] [HOME-3] [ORD-8] orders of one channel: the list, the counts and the export', async () => {
    const router = show('/orders', '?provider=ebay&placed=today', OrdersPage);
    const chip = await screen.findByRole('button', { name: 'Remove Channel: eBay' });
    await waitFor(() => {
      const all = asked.filter((u) => u.pathname === '/api/orders');
      expect(all.map((u) => u.searchParams.get('counts')).sort()).toEqual([null, 'true']);
      expect(all.every((u) => u.searchParams.get('provider') === 'ebay')).toBe(true);
    });
    fireEvent.click(screen.getByRole('button', { name: 'Export CSV' }));
    await waitFor(() => {
      expect(last('/orders/export')?.searchParams.get('provider')).toBe('ebay');
    });
    fireEvent.click(chip);
    await waitFor(() => {
      expect(last('/orders')?.searchParams.has('provider')).toBe(false);
    });
    expect(router.state.location.search).toEqual({ placed: 'today' });
    expect(screen.queryByText('Channel: eBay')).toBeNull();
  });

  it('[HOME-2] [ORD-2] choosing one account takes the place of its channel', async () => {
    const router = show('/orders', '?provider=ebay', OrdersPage);
    await screen.findByText('Channel: eBay');
    fireEvent.click(screen.getByRole('button', { name: 'Channel' }));
    const [account] = await screen.findAllByRole('menuitemcheckbox');
    if (!account) throw new Error('no account');
    fireEvent.click(account);
    await waitFor(() => {
      expect(Object.keys(router.state.location.search)).toEqual(['channel']);
    });
  });

  it('[HOME-2] [EBAY-10] stock with old eBay data is a view of the list', async () => {
    const router = show('/stock', '?view=ebay_stale', StockPage);
    const tab = await screen.findByRole('tab', { name: 'Old eBay data' });
    expect(tab.getAttribute('aria-selected')).toBe('true');
    const filters = () => asked.map((u) => u.searchParams.get('filter'));
    await waitFor(() => {
      expect(filters()).toContain('ebay_stale');
    });
    fireEvent.click(screen.getByRole('tab', { name: 'All SKUs' }));
    await waitFor(() => {
      expect(filters()).toContain(null);
    });
    expect(router.state.location.search).toEqual({});
  });

  it('[HOME-2] [TOOL-1] reminders due today: only those, until the filter is taken off', async () => {
    const router = show('/reminders', '?due=today', RemindersPage);
    const chip = await screen.findByRole('button', { name: 'Remove Due: Today or before' });
    await screen.findByText('Send the VAT figures to the accountant');
    expect(asked.map((u) => u.searchParams.get('due'))).toEqual(['today']);
    expect(screen.queryByRole('heading', { name: 'Done' })).toBeNull();
    expect(screen.queryByText('Review Christmas ad budgets')).toBeNull();
    fireEvent.click(chip);
    expect(await screen.findByText('Review Christmas ad budgets')).toBeTruthy();
    expect(await screen.findByRole('heading', { name: 'Done' })).toBeTruthy();
    expect(router.state.location.search).toEqual({});
  });
});
