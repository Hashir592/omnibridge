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
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { setPersona } from '../app/persona.ts';
import { forecastHandlers } from '../mocks/forecastApi.ts';
import { ForecastingPage, type ForecastSearch } from './forecasting.tsx';
import type { ForecastPage, ForecastRow } from './forecasting-api.ts';

const api = vi.hoisted(() => ({ list: vi.fn(), exportCsv: vi.fn() }));
vi.mock('./forecasting-api.ts', () => ({ forecastApi: api }));
const saveFile = vi.hoisted(() => vi.fn());
vi.mock('../auth/api.ts', async (real) => ({
  ...(await real<typeof import('../auth/api.ts')>()),
  saveFile,
}));
const toast = vi.hoisted(() => vi.fn());
vi.mock('../kit/Toast.tsx', () => ({ useToast: () => toast }));
const app = vi.hoisted(() => ({ tabs: ['forecasting', 'stock-catalogue'] }));
vi.mock('../app/session.tsx', () => ({
  useAppState: () => ({
    session: { tabs: app.tabs, user: { isAdmin: false }, companies: [] },
    persona: 'admin',
  }),
}));

// jsdom has no layout, so give every element a size; otherwise the virtualiser renders no rows.
const box = { width: 1600, height: 900, top: 0, left: 0, right: 1600, bottom: 900, x: 0, y: 0 };
beforeAll(() => {
  vi.spyOn(Element.prototype, 'getBoundingClientRect').mockReturnValue({
    ...box,
    toJSON: () => box,
  });
  vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(900);
  vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockReturnValue(1600);
  Object.defineProperty(Element.prototype, 'scrollTo', {
    configurable: true,
    value: () => undefined,
  });
});
afterAll(() => {
  vi.restoreAllMocks();
  Reflect.deleteProperty(Element.prototype, 'scrollTo');
});

const row = (over: Partial<ForecastRow> = {}): ForecastRow => ({
  sku_id: 's-1',
  sku: 'MUG',
  title: 'A mug',
  available: 20,
  velocity_7: 2.4,
  velocity_30: 2,
  velocity_90: 1.5,
  blended_velocity: 2.1,
  days_of_cover: 9,
  lead_time_days: 14,
  safety_days: 7,
  target_cover_days: 45,
  reorder_point: 45,
  suggested_quantity: 75,
  urgency: 'now',
  ...over,
});
const UNSET = row({
  sku_id: 's-2',
  sku: 'BOWL',
  lead_time_days: null,
  safety_days: null,
  reorder_point: null,
  suggested_quantity: 63,
  urgency: 'needs_settings',
});
const page = (items: ForecastRow[], over: Partial<ForecastPage> = {}): ForecastPage => ({
  items,
  page: 1,
  limit: 50,
  total: items.length,
  totalCapped: false,
  counts: { now: 3, reorder: 5, needs_settings: 2, all: 40 },
  ...over,
});

function show(search = '') {
  const root = createRootRoute();
  const router = createRouter({
    routeTree: root.addChildren([
      createRoute({
        getParentRoute: () => root,
        path: '/forecasting',
        validateSearch: (s: Record<string, unknown>) => s as ForecastSearch,
        component: ForecastingPage,
      }),
    ]),
    history: createMemoryHistory({ initialEntries: [`/forecasting${search}`] }),
  });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <RouterProvider router={router as never} />
    </QueryClientProvider>,
  );
  return router;
}
const rowOf = async (sku: string) => {
  const r = (await screen.findByText(sku)).closest('[role="row"]');
  if (!(r instanceof HTMLElement)) throw new Error(`no row ${sku}`);
  return r;
};

beforeEach(() => {
  app.tabs = ['forecasting', 'stock-catalogue'];
  api.list.mockResolvedValue(page([row(), UNSET]));
});
afterEach(() => {
  cleanup();
  for (const f of [api.list, api.exportCsv, saveFile, toast]) f.mockReset();
  setPersona('admin');
});

describe('Forecasting', () => {
  it('[FC-1] [FC-2] opens on what to reorder, in the order the server gave', async () => {
    api.list.mockResolvedValue(
      page([row({ sku: 'ZED' }), row({ sku_id: 's-3', sku: 'ABLE', days_of_cover: 1 })]),
    );
    show();
    const zed = await rowOf('ZED');
    expect(api.list).toHaveBeenCalledWith({ view: 'reorder', q: undefined, page: 1, limit: 50 });
    expect(zed.compareDocumentPosition(await rowOf('ABLE'))).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
    expect(zed.textContent).toContain('Reorder now');
    expect(zed.textContent).toContain('needs 21');
    expect(zed.textContent).toContain('75 units');
  });

  it('[FC-2] the views carry their counts and go to the server', async () => {
    const router = show();
    await rowOf('MUG');
    expect(screen.getAllByRole('tab').map((t) => t.textContent)).toEqual([
      'Reorder now3',
      'Now or soon5',
      'Needs lead time2',
      'All SKUs40',
    ]);
    fireEvent.click(screen.getByRole('tab', { name: /Needs lead time/ }));
    await waitFor(() => {
      expect(api.list).toHaveBeenLastCalledWith(
        expect.objectContaining({ view: 'needs_settings', page: 1 }),
      );
    });
    expect(router.state.location.search).toEqual({ view: 'needs_settings' });
  });

  it('[FC-1] without lead time it asks for it, and gives no reorder point or quantity', async () => {
    show();
    const r = await rowOf('BOWL');
    const ask = within(r).getByRole('link', { name: 'Set lead time and safety days' });
    expect(ask.getAttribute('href')).toBe('/stock/skus/s-2');
    expect(r.textContent).not.toMatch(/needs|63|units/);
    expect(within(r).getByLabelText('No reorder point')).toBeTruthy();
  });

  it('[FC-1] [HOME-2] without the Stock & Catalogue tab it links to no page the user cannot open', async () => {
    app.tabs = ['forecasting'];
    show();
    const r = await rowOf('BOWL');
    expect(within(r).queryByRole('link')).toBeNull();
    expect(r.textContent).toContain('Lead time and safety days are not set');
  });

  it('[FC-1] a missing target, no sales and oversold stock each read plainly', async () => {
    api.list.mockResolvedValue(
      page([
        row({
          target_cover_days: null,
          suggested_quantity: null,
          days_of_cover: null,
          available: -3,
          urgency: 'no_sales',
        }),
      ]),
    );
    show('?view=all');
    const r = await rowOf('MUG');
    expect(within(r).getByLabelText('No sales to work it out from')).toBeTruthy();
    expect(within(r).getByLabelText('No target cover days')).toBeTruthy();
    expect(r.textContent).toContain('No recent sales');
    expect(within(r).getByText('−3').className).toContain('text-danger');
  });

  it('[FC-1] [FC-3] [INV-9] says it is an estimate from formulas, without FBA', async () => {
    show();
    await rowOf('MUG');
    expect(screen.getByText('Estimate')).toBeTruthy();
    expect(screen.getByText(/Statistical formulas only/).textContent).toContain('without FBA');
  });

  it('[FC-2] exports the rows of the view and search on screen', async () => {
    const csv = new Blob(['SKU']);
    api.exportCsv.mockResolvedValue(csv);
    show('?view=now&q=mug');
    await rowOf('MUG');
    fireEvent.click(screen.getByRole('button', { name: 'Export CSV' }));
    await waitFor(() => {
      expect(saveFile).toHaveBeenCalledWith(csv, expect.stringMatching(/^forecast-.*\.csv$/));
    });
    expect(api.exportCsv).toHaveBeenCalledWith({ view: 'now', q: 'mug' });
    api.exportCsv.mockRejectedValue(new Error('500'));
    fireEvent.click(screen.getByRole('button', { name: 'Export CSV' }));
    await waitFor(() => {
      expect(toast).toHaveBeenCalledWith(expect.objectContaining({ tone: 'error' }));
    });
  });

  it('[FC-2] an empty view, a search without a match and a failed read each say what to do', async () => {
    api.list.mockResolvedValue(page([], { total: 0 }));
    show();
    expect(await screen.findByText('Nothing needs reordering')).toBeTruthy();
    cleanup();
    show('?q=zzz');
    expect(await screen.findByText('No SKUs match')).toBeTruthy();
    cleanup();
    api.list.mockRejectedValueOnce(new Error('500'));
    api.list.mockResolvedValue(page([row()]));
    show();
    fireEvent.click(await screen.findByRole('button', { name: 'Try again' }));
    await rowOf('MUG');
  });
});

describe('the mock server', () => {
  const ask = async (query: string) => {
    const res = await getResponse(
      forecastHandlers,
      new Request(`http://localhost/api/forecasting${query}`),
    );
    if (!res) throw new Error('no handler');
    return res;
  };

  it('[FC-1] [FC-2] answers as the contract says, each count that of its view', async () => {
    const views = ['now', 'reorder', 'needs_settings', 'all'] as const;
    for (const view of views) {
      const got = (await (await ask(`?view=${view}&limit=100`)).json()) as ForecastPage;
      // `row()` is typed by the contract's client, so it has every field and no other.
      for (const r of got.items) expect(Object.keys(r).sort()).toEqual(Object.keys(row()).sort());
      expect(got.total).toBe(got.counts[view]);
      expect(got.total).toBeGreaterThan(0);
      for (const r of got.items) {
        if (r.lead_time_days === null) expect(r.reorder_point).toBeNull();
      }
    }
    const csv = await (await ask('/export?view=now')).text();
    expect(csv.trim().split('\n').length).toBeGreaterThan(1);
  });

  it('[HOME-2] refuses a user without the tab', async () => {
    setPersona('packer');
    expect((await ask('')).status).toBe(403);
    expect((await ask('/export')).status).toBe(403);
  });
});
