// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render as rtlRender, screen, within } from '@testing-library/react';
import { getResponse } from 'msw';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setPersona } from '../app/persona.ts';
import { orders } from '../mocks/data.ts';
import { profitHandlers } from '../mocks/profitApi.ts';
import { OrderProfitCard } from './order-profit-card.tsx';
import type { OrderProfit } from './sales-profit-api.ts';

const app = vi.hoisted(() => ({ tabs: ['orders', 'sales-profit'] }));
vi.mock('../app/session.tsx', () => ({
  useAppState: () => ({ session: { tabs: app.tabs }, persona: 'admin' }),
}));

const line = (ex: number, vat: number) => ({
  ex_vat_pence: ex,
  vat_pence: vat,
  inc_vat_pence: ex + vat,
});
/** The example of client change C4. */
const C4: OrderProfit = {
  order_id: '0c0a1e9d-0000-4000-8000-00000000c401',
  sales: line(4747, 950),
  channel_fees: line(-872, -174),
  label_cost: line(-595, -119),
  cogs: line(-1937, -387),
  profit: line(1343, 270),
  margin_bp: 2829,
  ad_spend_estimate: null,
  signals: {
    fees_estimated: false,
    fees_missing: false,
    lines_without_cogs: 0,
    labels_without_cost: 0,
    vat_provisional: false,
    marketplace_vat: false,
  },
};
const fetched = vi.fn<(request: Request) => Promise<Response>>();
const show = (p: OrderProfit) => {
  fetched.mockImplementation(() => Promise.resolve(Response.json(p)));
  render();
};
const render = () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return rtlRender(
    <QueryClientProvider client={client}>
      <OrderProfitCard orderId={C4.order_id} />
    </QueryClientProvider>,
  );
};
const cells = async (name: RegExp) =>
  within(await screen.findByRole('row', { name }))
    .getAllByRole('cell')
    .map((c) => c.textContent);
const text = async (name: RegExp) => (await screen.findByRole('row', { name })).textContent;

beforeEach(() => {
  app.tabs = ['orders', 'sales-profit'];
  setPersona('admin');
  vi.stubGlobal('fetch', fetched);
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  fetched.mockReset();
});

describe('the order profit card (C4)', () => {
  it('[PRF-6][SHP-7][CAT-4] the example of C4: three columns, the margin and the note', async () => {
    show(C4);
    expect(await cells(/^Sales/)).toEqual(['£47.47', '£9.50', '£56.97']);
    expect(await cells(/^Channel fees/)).toEqual(['−£8.72', '−£1.74', '−£10.46']);
    expect(await cells(/^Label cost/)).toEqual(['−£5.95', '−£1.19', '−£7.14']);
    expect(await cells(/^Cost of goods/)).toEqual(['−£19.37', '−£3.87', '−£23.24']);
    expect(await cells(/^Profit/)).toEqual(['£13.43', '£2.70', '£16.13']);
    expect(screen.getAllByRole('columnheader').map((h) => h.textContent)).toEqual([
      'Line',
      'Ex VAT',
      'VAT',
      'Inc VAT',
    ]);
    expect(screen.getByText('28% of sales after VAT')).toBeTruthy();
    expect(
      screen.getByText(
        'Profit is the ex VAT figure. Inc VAT is the cash before you settle VAT with HMRC; the difference is the net VAT of £2.70.',
      ),
    ).toBeTruthy();
    expect(screen.queryByText(/^(Estimate|Provisional)$/)).toBeNull();
  });

  it('[PRF-6][FIN-5] where the marketplace accounts for the VAT, the note says so', async () => {
    show({
      ...C4,
      sales: line(4747, 0),
      profit: line(1343, -680),
      signals: { ...C4.signals, marketplace_vat: true },
    });
    expect(await cells(/^Sales/)).toEqual(['£47.47', '£0.00', '£47.47']);
    expect(
      screen.getByText(/The marketplace accounts for the VAT on this sale, so its VAT here is £0/),
    ).toBeTruthy();
  });

  it('[PRF-5][PRF-6] marks fees that were worked out here, and the profit with them', async () => {
    show({ ...C4, signals: { ...C4.signals, fees_estimated: true, vat_provisional: true } });
    expect(await text(/^Channel fees/)).toContain('Estimate');
    expect(await text(/^Profit/)).toContain('Estimate');
    expect(await text(/^Sales/)).toContain('Provisional');
    expect(await text(/^Label cost/)).not.toContain('Estimate');
  });

  it('[PRF-5] at a provisional VAT rate the profit is provisional too, and says why once', async () => {
    const signals = { ...C4.signals, vat_provisional: true };
    show({ ...C4, signals });
    const why = 'An unmapped item counts at the default VAT rate until it is mapped';
    const marks = async (name: RegExp) =>
      within(await screen.findByRole('row', { name }))
        .queryAllByText('Provisional')
        .map((m) => m.title);
    expect(await marks(/^Sales/)).toEqual([why]);
    expect(await marks(/^Profit/)).toEqual([why]);
    expect(await marks(/^Channel fees/)).toEqual([]);
    cleanup();
    show({ ...C4, channel_fees: null, signals: { ...signals, fees_missing: true } });
    expect(await marks(/^Profit/)).toEqual([`The channel fees are not in it yet. ${why}`]);
  });

  it('[PRF-5][PRF-6] what is missing is said in words, never as £0.00', async () => {
    show({
      ...C4,
      channel_fees: null,
      label_cost: null,
      cogs: null,
      margin_bp: null,
      signals: {
        ...C4.signals,
        fees_missing: true,
        labels_without_cost: 1,
        lines_without_cogs: 2,
      },
    });
    const fees = await text(/^Channel fees/);
    expect(fees).toContain('Not sent by the channel yet');
    expect(fees).not.toContain('£');
    expect(await text(/^Label cost/)).toContain('no price in the cost table');
    expect(await text(/^Cost of goods/)).toContain('2 items have no COGS');
    expect(await text(/^Profit/)).toContain('Provisional');
    expect(screen.getByText('No margin: no sales are left after refunds')).toBeTruthy();
    cleanup();
    show({ ...C4, label_cost: null });
    expect(await text(/^Label cost/)).toContain('No label yet');
  });

  it('[AD-6][PRF-6] the share of the adverts is always labelled "Allocated estimate"', async () => {
    show({ ...C4, ad_spend_estimate: { amount_pence: -120, profit_after_pence: 1223 } });
    // The profit itself stays as it was: the estimate stands under it.
    expect(await cells(/^Profit/)).toEqual(['£13.43', '£2.70', '£16.13']);
    expect(screen.getByText('Allocated estimate')).toBeTruthy();
    expect(screen.getByText('−£1.20')).toBeTruthy();
    expect(screen.getByText('£12.23')).toBeTruthy();
    cleanup();
    show(C4);
    await cells(/^Profit/);
    expect(screen.queryByText('Allocated estimate')).toBeNull();
  });

  it('[PRF-6][PERM-3] without the Sales & Profit tab there is no card and no request', () => {
    app.tabs = ['orders'];
    const { container } = render();
    expect(container.textContent).toBe('');
    expect(fetched).not.toHaveBeenCalled();
  });

  it('[PRF-6] a failed read says so and can be tried again', async () => {
    fetched.mockResolvedValue(Response.json({ code: 'internal' }, { status: 500 }));
    render();
    const again = await screen.findByRole('button', { name: 'Try again' });
    expect(screen.getByRole('alert').textContent).toContain('could not load');
    fetched.mockResolvedValue(Response.json(C4));
    fireEvent.click(again);
    expect(await cells(/^Profit/)).toEqual(['£13.43', '£2.70', '£16.13']);
  });

  it('[PRF-6] the mock server: each row and column adds up, and only for a permitted order', async () => {
    const get = (id: string) =>
      getResponse(profitHandlers, new Request(`http://localhost/api/orders/${id}/profit`));
    for (const o of orders.slice(0, 30)) {
      const p = (await (await get(o.id))?.json()) as OrderProfit;
      const parts = [p.sales, p.channel_fees, p.label_cost, p.cogs].filter((l) => l !== null);
      for (const l of [...parts, p.profit])
        expect(l.inc_vat_pence).toBe(l.ex_vat_pence + l.vat_pence);
      expect(parts.reduce((n, l) => n + l.ex_vat_pence, 0)).toBe(p.profit.ex_vat_pence);
      expect(parts.reduce((n, l) => n + l.vat_pence, 0)).toBe(p.profit.vat_pence);
    }
    expect((await get('nobody'))?.status).toBe(404);
    setPersona('packer');
    expect((await get(orders[0]?.id ?? ''))?.status).toBe(403);
  });
});
