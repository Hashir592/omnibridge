// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { getResponse } from 'msw';
import type { FC, ReactNode } from 'react';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { setPersona } from '../../app/persona.ts';
import { resetFinanceFigures } from '../../mocks/financeFiguresApi.ts';
import { handlers } from '../../mocks/handlers.ts';
import type {
  FinanceSource,
  ProfitAndLoss,
  TransferDetail,
  VatPeriods,
  VatSettlement,
} from './figures-api.ts';
import { FeesPage } from './fees.tsx';
import { PayoutsPage } from './payouts.tsx';
import {
  changeText,
  filingNews,
  isAsSent,
  leftOut,
  periodToShow,
  rangeDays,
  rangeProblem,
  rangeSearch,
  rangeText,
  signedPence,
  signedPounds,
  sourceNote,
  transferBody,
  whereIncomeWent,
  type TransferForm,
} from './figures-rules.ts';
import { ProfitAndLossPage } from './profit-and-loss.tsx';
import { ReportsPage } from './reports.tsx';
import { TransferDetailPage, TransfersPage } from './transfers.tsx';
import { companies } from '../../mocks/data.ts';
import { VatPage } from './vat.tsx';

const url = vi.hoisted(
  (): { search: Record<string, unknown>; params: Record<string, string>; changed: () => void } => ({
    search: {},
    params: {},
    changed: () => {},
  }),
);
const app = vi.hoisted(() => ({ companyId: 'all', admin: true }));
const toast = vi.hoisted(() => vi.fn());
const saveFile = vi.hoisted(() => vi.fn());
vi.mock('../../kit/Toast.tsx', () => ({ useToast: () => toast }));
vi.mock('../../auth/api.ts', async (real) => ({
  ...(await real<typeof import('../../auth/api.ts')>()),
  saveFile,
}));
vi.mock('../../components/TabGate.tsx', () => ({
  TabGate: ({ children }: { children: ReactNode }) => children,
}));
vi.mock('../../app/session.tsx', () => ({
  useAppState: () => ({
    session: {
      tabs: ['finance', 'orders'],
      user: { isAdmin: app.admin },
      companies,
      channelAccounts: [
        { id: 'ca_1', channel: 'amazon', name: 'Amazon one', companyId: 'co_1' },
        { id: 'ca_2', channel: 'ebay', name: 'eBay one', companyId: 'co_1' },
      ],
    },
    persona: 'admin',
    companyId: app.companyId,
  }),
}));
vi.mock('@tanstack/react-router', async (real) => {
  const { useReducer } = await import('react');
  return {
    ...(await real<typeof import('@tanstack/react-router')>()),
    Link: ({ children, to, ...rest }: { children: ReactNode; to: string }) => (
      <a href={to} aria-label={(rest as { 'aria-label'?: string })['aria-label']}>
        {children}
      </a>
    ),
    useRouterState: () => '/finance',
    getRouteApi: () => ({
      useParams: () => url.params,
      useSearch: () => {
        const [, again] = useReducer((x: number) => x + 1, 0);
        url.changed = again;
        return url.search;
      },
    }),
    useNavigate:
      () => (to: { search?: (s: Record<string, unknown>) => Record<string, unknown> }) => {
        if (to.search) url.search = to.search(url.search);
        url.changed();
        return Promise.resolve();
      },
  };
});

// The tables are virtual, so they need a size before they draw a row; jsdom has none.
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

/** Every write the screen sent; the mock server answers unless a test says otherwise. */
let sent: Array<{ method: string; path: string; body: Record<string, unknown> }> = [];
/** The server saves the next write, but its answer is lost. */
let lose = false;
let answer: (method: string, path: string) => Response | undefined = () => undefined;
const refuse = (status: number, code: string, detail: string) =>
  Response.json({ type: 'about:blank', title: 'Error', status, code, detail }, { status });

async function mock<T>(path: string, init?: { method: string; body: unknown }): Promise<T> {
  const res = await getResponse(
    handlers,
    new Request(`http://localhost/api/finance${path}`, {
      ...(init
        ? {
            method: init.method,
            body: JSON.stringify(init.body),
            headers: { 'content-type': 'application/json' },
          }
        : {}),
    }),
  );
  return (await res?.json()) as T;
}
const show = (Page: FC) => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <Page />
    </QueryClientProvider>,
  );
};
const button = (name: string | RegExp) => screen.findByRole('button', { name });
const click = async (name: string | RegExp) => {
  fireEvent.click(await button(name));
};
const type = (label: string | RegExp, value: string) => {
  fireEvent.change(screen.getByLabelText(label), { target: { value } });
};

beforeEach(() => {
  resetFinanceFigures();
  setPersona('admin');
  url.search = {};
  url.params = {};
  app.companyId = 'all';
  app.admin = true;
  sent = [];
  answer = () => undefined;
  lose = false;
  toast.mockReset();
  saveFile.mockReset();
  vi.stubGlobal('fetch', async (input: Request | string | URL, init?: RequestInit) => {
    const req = new Request(input instanceof Request ? input : new URL(input, location.href), init);
    const { pathname } = new URL(req.url);
    if (req.method !== 'GET' && pathname.includes('/finance/'))
      sent.push({
        method: req.method,
        path: pathname.replace('/api/finance', ''),
        body: (await req.clone().json()) as Record<string, unknown>,
      });
    const own = answer(req.method, pathname);
    if (lose && req.method === 'POST') {
      lose = false;
      await getResponse(handlers, req);
      return Response.error();
    }
    return own ?? (await getResponse(handlers, req)) ?? new Response(null, { status: 599 });
  });
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('ranges and words', () => {
  it('[PL-1] a P&L covers whole months, a quarter, a year or its own dates, up to two years', () => {
    const today = '2026-12-25';
    expect(rangeDays({}, today)).toEqual({ from: '2026-11-01', to: '2026-11-30' });
    expect(rangeDays({ range: 'this_month' }, today)).toEqual({ from: '2026-12-01', to: today });
    expect(rangeDays({ range: 'last_quarter' }, today).from).toBe('2026-09-01');
    expect(rangeDays({ range: 'last_12_months' }, today).from).toBe('2025-12-01');
    const own = { range: 'custom', from: '2026-02-03', to: '2026-02-09' } as const;
    expect(rangeDays(own, today)).toEqual({ from: '2026-02-03', to: '2026-02-09' });
    expect(rangeProblem({ from: '2024-01-01', to: '2025-12-31' })).toBeNull();
    expect(rangeProblem({ from: '2024-01-01', to: '2026-01-01' })).toMatch(/731 days/);
    expect(rangeProblem({ from: '2026-02-02', to: '2026-02-01' })).toMatch(/before the first/);
    expect(rangeText({ from: '2026-02-01', to: '2026-02-28' })).toBe('February 2026');
    expect(rangeText({ from: '2026-02-01', to: '2026-02-27' })).toBe('01/02/2026 to 27/02/2026');
    expect(rangeSearch({ range: 'ever', from: 'x', to: '2026-01-01' })).toEqual({
      to: '2026-01-01',
    });
  });

  it('[FEE-1] each state of an account says what it means for the figures', () => {
    const source = (state: FinanceSource['state']): FinanceSource => ({
      channel_account_id: 'a',
      company_id: 'c',
      provider: 'amazon',
      state,
      history_from: null,
      last_read_at: '2026-12-20T10:00:00Z',
    });
    const note = (state: FinanceSource['state']) => sourceNote(source(state), () => 'then');
    expect(note('working')).toBeNull();
    expect(note('reading_history')?.text).toMatch(/not complete yet/);
    expect(note('reconnect')).toMatchObject({ connect: true });
    expect(note('failing')?.text).toMatch(/last read failed.*Last read then/);
    expect(note('not_ready')?.text).toMatch(/nothing you need to do/);
  });

  it('[VQ-1] the oldest period waiting to be filed is shown first', () => {
    const p = (from: string, state: 'running' | 'open' | 'filed') =>
      ({ from, state }) as VatPeriods['items'][number];
    const items = [p('4', 'running'), p('3', 'open'), p('2', 'open'), p('1', 'filed')];
    expect(periodToShow(items)?.from).toBe('2');
    expect(periodToShow([p('4', 'running'), p('1', 'filed')])?.from).toBe('4');
    expect(periodToShow([])).toBeUndefined();
  });

  it('[ICT-1] a transfer needs two companies, a date and an amount per line, and never sends VAT', () => {
    const form: TransferForm = {
      type: 'other',
      date: '2026-12-01',
      from: 'co_1',
      to: 'co_2',
      description: ' Rent ',
      lines: [{ description: 'Unit', net: '1,200.50', vat: 'internal' }],
    };
    expect(transferBody(form)).toEqual({
      ok: true,
      body: {
        type: 'other',
        transfer_date: '2026-12-01',
        from_company_id: 'co_1',
        to_company_id: 'co_2',
        description: 'Rent',
        lines: [{ description: 'Unit', net_pence: 120_050, vat_treatment: 'internal' }],
      },
    });
    const bad = transferBody({
      ...form,
      to: 'co_1',
      date: null,
      lines: [{ description: '', net: '0', vat: 'zero' }],
    });
    expect(bad.ok ? [] : Object.keys(bad.errors).sort()).toEqual([
      'lines.0.description',
      'lines.0.net_pence',
      'to_company_id',
      'transfer_date',
    ]);
  });

  it('[ICT-4] a changed value reads as money, a date or a name', () => {
    expect(changeText('net_pence', '120050')).toBe('£1,200.50');
    expect(changeText('transfer_date', '2026-12-01')).toBe('01/12/2026');
    expect(changeText('type', 'stock_recharge')).toBe('Stock recharge');
    expect(changeText('lines', 'Unit: 100 (standard)\nCard: 5 (zero)')).toBe(
      'Unit £1.00 (Standard 20%), Card £0.05 (Zero 0%)',
    );
    expect(changeText('description', null)).toBe('none');
  });
});

it('[FEE-3] an amount the channel gave back is typed and shown with a minus', () => {
  expect(signedPence('-4.10')).toBe(-410);
  expect(signedPence('−£1,204.5')).toBe(-120_450);
  expect(signedPence('120')).toBe(12_000);
  expect(signedPence('-0')).toBe(0);
  expect(signedPence('--4')).toBeNull();
  expect(signedPence('-')).toBeNull();
  expect(signedPounds(-410)).toBe('-4.10');
  expect(signedPounds(5)).toBe('0.05');
});

describe('profit and loss', () => {
  const base = async () =>
    mock<ProfitAndLoss>('/profit-and-loss?from=2026-11-01&to=2026-11-30&company_id=co_1');

  it('[PL-2] [ADS-4] what is left out is a list, each line with where its cost counts instead', async () => {
    const d: ProfitAndLoss = {
      ...(await base()),
      stock_purchases_left_out_pence: 100,
      stock_recharges_left_out: { income_pence: 200, expense_pence: 0 },
      carrier_invoices_left_out_pence: 300,
      ad_payout_charges_left_out_pence: 350,
      ad_invoices_left_out_pence: 360,
      transfers_removed_pence: 400,
    };
    const lines = leftOut(d);
    expect(lines.map((l) => l.line)).toEqual([
      'stock_purchases',
      'stock_recharge_income',
      'carrier_invoices',
      'ad_payout_charges',
      'ad_invoices',
      undefined,
    ]);
    expect(lines.every((l) => l.why.endsWith('.'))).toBe(true);
  });

  it('[PL-1] [EBAY-11] the income bar is by kind of cost, adds up, and is gone for a loss', async () => {
    const d = await base();
    const fig = (line: 'cogs' | 'payroll' | 'ad_spend', amount_pence: number | null) => ({
      line,
      amount_pence,
      before_pence: null,
      category: null,
      channel_account_id: null,
    });
    const pnl: ProfitAndLoss = {
      ...d,
      cost_of_sales: [fig('cogs', 400), fig('ad_spend', null)],
      overheads: [fig('payroll', 500)],
      totals: { ...d.totals, income_pence: 1_000, net_profit_pence: 100 },
    };
    expect(whereIncomeWent(pnl)).toEqual([
      { label: 'Payroll', pence: 500 },
      { label: 'Cost of the products sold', pence: 400 },
      { label: 'Net profit', pence: 100, profit: true },
    ]);
    expect(whereIncomeWent({ ...pnl, totals: { ...pnl.totals, net_profit_pence: -1 } })).toBeNull();
  });

  it('[PRF-5] [PL-1] says how many order lines stand at a stand-in VAT rate, and nothing at none', async () => {
    const { unmount } = show(ProfitAndLossPage);
    const notes = await screen.findByRole('list', { name: 'What can still change' });
    expect(notes.textContent).toContain(
      '4 order lines have no VAT rate yet, so a stand-in rate counts.',
    );
    unmount();
    const real = await mock<ProfitAndLoss>('/profit-and-loss?from=2026-11-01&to=2026-11-30');
    const say = async (lines: number) => {
      answer = (_, path) =>
        path.endsWith('/profit-and-loss')
          ? Response.json({ ...real, lines_without_cogs: 0, lines_with_provisional_vat: lines })
          : undefined;
      const view = show(ProfitAndLossPage);
      await screen.findByRole('table', { name: 'Profit and loss' });
      const text = screen.queryByRole('list', { name: 'What can still change' })?.textContent;
      view.unmount();
      return text;
    };
    expect(await say(1)).toMatch(/^1 order line has no VAT rate yet/);
    expect(await say(0)).toBeUndefined();
  });

  it('[PL-1] another company never shows the figures of the one before under its name', async () => {
    app.companyId = 'co_1';
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const page = () => (
      <QueryClientProvider client={client}>
        <ProfitAndLossPage />
      </QueryClientProvider>
    );
    const { rerender } = render(page());
    await screen.findAllByText('Net profit');
    vi.stubGlobal('fetch', () => new Promise<Response>(() => undefined));
    app.companyId = 'co_2';
    rerender(page());
    await waitFor(() => {
      expect(screen.queryAllByText('Net profit')).toHaveLength(0);
    });
  });

  it('[PL-1] ad spend is not connected, never 0, and a figure opens the rows it is made of', async () => {
    show(ProfitAndLossPage);
    const table = await screen.findByRole('table', { name: 'Profit and loss' });
    const ads = within(table)
      .getByRole('rowheader', { name: /Advertising/ })
      .closest('tr');
    expect(ads?.textContent).toMatch(/profit below leaves it out.*Not connected/);
    expect(ads?.textContent).not.toMatch(/£/);
    const payroll = within(table).getByRole('button', { name: /Payroll: show the rows/ });
    const figure = payroll.textContent;
    fireEvent.click(payroll);
    const dialog = await screen.findByRole('dialog', { name: 'Payroll' });
    await within(dialog).findByRole('table', { name: 'Rows of Payroll' });
    expect(dialog.textContent).toContain(`${figure} in all`);
  });
});

describe('VAT', () => {
  it('[VQ-1] an unconfirmed cycle stands out, and only an admin can confirm it', async () => {
    const lists = await Promise.all(
      ['co_2', 'co_3'].map((c) => mock<VatPeriods>(`/vat/companies/${c}/periods`)),
    );
    app.companyId = lists.find((l) => !l.cycle_confirmed)?.company_id ?? '';
    app.admin = false;
    const { unmount } = show(VatPage);
    expect(await screen.findByText(/Not confirmed\./)).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Confirm' })).toBeNull();
    unmount();
    app.admin = true;
    show(VatPage);
    await click('Confirm');
    await waitFor(() => {
      expect(toast).toHaveBeenCalledWith(
        expect.objectContaining({ title: expect.stringMatching(/applies from/) as string }),
      );
    });
    expect(screen.queryByText(/Not confirmed\./)).toBeNull();
  });

  it('[VQ-3] changed figures are shown and asked about again, then filed with their own key', async () => {
    app.companyId = 'co_1';
    show(VatPage);
    await click('Mark as filed');
    const dialog = await screen.findByRole('dialog');
    expect(dialog.textContent).toMatch(/To check before you file/);
    // Somebody decides a fee type meanwhile: the figures are not the ones on screen any more.
    const types = await mock<{ items: Array<{ id: string; treatment: string | null }> }>(
      '/fee-types',
    );
    for (const t of types.items.filter((x) => x.treatment === null))
      await mock(`/fee-types/${t.id}`, {
        method: 'PUT',
        body: { treatment: 'uk_vat', amount_includes_vat: true },
      });
    fireEvent.click(within(dialog).getByRole('button', { name: 'File and lock' }));
    expect(await within(dialog).findByText(/figures changed since you looked/)).toBeTruthy();
    const again = await within(dialog).findByRole('button', { name: 'File the new figures' });
    expect(dialog.textContent).toMatch(/was £/);
    expect(toast).not.toHaveBeenCalled();
    fireEvent.click(again);
    await waitFor(() => {
      expect(toast).toHaveBeenCalledWith(
        expect.objectContaining({ title: 'Period filed and locked' }),
      );
    });
    const keys = sent.filter((s) => s.path.endsWith('/file')).map((s) => s.body.figures_key);
    expect(new Set(keys).size).toBe(2);
    expect(await screen.findByText('These are the figures as filed.')).toBeTruthy();
  });

  it('[VQ-3] when only a check changed, it says what is new and asks again', async () => {
    app.companyId = 'co_1';
    show(VatPage);
    await click('Mark as filed');
    const dialog = await screen.findByRole('dialog');
    // A new undecided fee type came in meanwhile: no amount is another one.
    const file = /\/vat\/companies\/co_1\/file$/;
    let refused = false;
    answer = (method, path) => {
      if (method === 'POST' && file.test(path) && !refused) {
        refused = true;
        return refuse(409, 'figures_changed', 'Something changed since you looked.');
      }
      return undefined;
    };
    const before = globalThis.fetch;
    vi.stubGlobal('fetch', async (input: Request, init?: RequestInit) => {
      const res = await before(input, init);
      if (!refused || !new URL(input.url).pathname.endsWith('/co_1/settlement')) return res;
      const s = (await res.json()) as VatSettlement;
      return Response.json({
        ...s,
        figures_key: 'f'.repeat(64),
        checks: { ...s.checks, undecided_fee_types: s.checks.undecided_fee_types + 1 },
      });
    });
    fireEvent.click(within(dialog).getByRole('button', { name: 'File and lock' }));
    expect(await within(dialog).findByText(/Every amount is the same/)).toBeTruthy();
    expect(dialog.textContent).not.toMatch(/The figures changed|was £/);
    expect(dialog.textContent).toMatch(/Changed, was \d+: \d+ fee types are not decided/);
    expect(toast).not.toHaveBeenCalled();
    fireEvent.click(within(dialog).getByRole('button', { name: 'File and lock anyway' }));
    await waitFor(() => {
      expect(sent.filter((x) => file.test(x.path)).at(-1)?.body.figures_key).toBe('f'.repeat(64));
    });
  });

  it('[VQ-3] tells a changed amount, a changed check and other things to check apart', () => {
    const fig = (amount_pence: number) =>
      [{ line: 'sales', rate_bp: 2_000, amount_pence }] as unknown as VatSettlement['figures'];
    const seen = {
      figures: fig(100),
      accounts: [],
      checks: { undecided_fee_types: 0, provisional_order_lines: 2, late_rows: 0 },
    };
    const checks = { ...seen.checks, undecided_fee_types: 1 };
    expect(filingNews({ ...seen, checks }, seen)).toBe('checks');
    expect(filingNews({ ...seen, checks, figures: fig(101) }, seen)).toBe('figures');
    expect(filingNews({ ...seen }, seen)).toBe('others');
  });

  it('[VQ-3] unlocking needs a reason of 10 characters, and the history keeps it', async () => {
    app.companyId = 'co_1';
    const { items } = await mock<VatPeriods>('/vat/companies/co_1/periods');
    const filed = items.find((p) => p.state === 'filed');
    url.search = { from: filed?.from, to: filed?.to };
    show(VatPage);
    await click('Unlock');
    const dialog = await screen.findByRole('dialog');
    const confirm = within(dialog).getByRole<HTMLButtonElement>('button', { name: 'Unlock' });
    type('Reason', 'too short');
    expect(confirm.disabled).toBe(true);
    type('Reason', 'A supplier invoice was missing');
    fireEvent.click(confirm);
    const history = await screen.findByRole('list', { name: 'Filing history' });
    await waitFor(() => {
      expect(history.textContent).toContain('A supplier invoice was missing');
    });
  });

  it('[VQ-3] a member sees no button to file, unlock or change the cycle', async () => {
    app.companyId = 'co_1';
    app.admin = false;
    show(VatPage);
    await screen.findByRole('table', { name: 'VAT settlement' });
    for (const name of ['Mark as filed', 'Unlock', 'Change', 'Confirm'])
      expect(screen.queryByRole('button', { name }), name).toBeNull();
  });

  it('[VQ-4] [EBAY-11] accounts are a plain table by name: no share, rank or total beside them', async () => {
    app.companyId = 'co_1';
    show(VatPage);
    const table = await screen.findByRole('table', { name: 'VAT by channel account' });
    const names = within(table)
      .getAllByRole('row')
      .slice(1)
      .map((r) => r.querySelector('td')?.textContent);
    expect(names).toEqual([
      expect.stringMatching(/Amazon one$/),
      expect.stringMatching(/eBay one$/),
    ]);
    const cells = [...table.querySelectorAll('tbody td')].map((c) => c.textContent);
    expect(cells.some((c) => c.includes('%'))).toBe(false);
    expect(table.querySelectorAll('svg.recharts-surface')).toHaveLength(0);
  });

  it('[VQ-2] a repayment says so, without a minus sign', async () => {
    const { items } = await mock<VatPeriods>('/vat/companies/co_3/periods');
    const back = items.find((p) => p.settlement_pence < 0);
    const s = await mock<VatSettlement>(
      `/vat/companies/co_3/settlement?from=${back?.from ?? ''}&to=${back?.to ?? ''}`,
    );
    expect(s.settlement_pence).toBeLessThan(0);
    app.companyId = 'co_3';
    url.search = { from: back?.from, to: back?.to };
    show(VatPage);
    expect((await screen.findAllByText('To get back from HMRC')).length).toBeGreaterThan(0);
    expect(screen.queryByText('To pay to HMRC')).toBeNull();
  });
});

describe('fees', () => {
  it('[FEE-2] an undecided type asks about the VAT inside, and warns about past fees', async () => {
    url.search = { view: 'types' };
    show(FeesPage);
    expect(await screen.findByRole('tab', { name: /Fee types to decide/ })).toBeTruthy();
    const decide = await screen.findAllByRole('button', { name: /^Decide / });
    expect(decide).toHaveLength(3);
    fireEvent.click(decide[0] as HTMLElement);
    const dialog = await screen.findByRole('dialog');
    const save = within(dialog).getByRole<HTMLButtonElement>('button', { name: 'Save' });
    expect(save.disabled).toBe(true);
    fireEvent.click(within(dialog).getByLabelText(/^UK VAT at 20%/));
    expect(within(dialog).getByText(/include the VAT\?/)).toBeTruthy();
    expect(save.disabled).toBe(true);
    fireEvent.click(within(dialog).getByLabelText(/^Yes/));
    expect(dialog.textContent).toMatch(/also changes past fees/);
    fireEvent.click(save);
    await waitFor(() => {
      expect(sent.at(-1)?.body).toEqual({ treatment: 'uk_vat', amount_includes_vat: true });
    });
  });
});

describe('payouts', () => {
  it('[FEE-4] an account of another company does not filter the list behind the user’s back', async () => {
    const asked: string[] = [];
    answer = (_, path) => {
      asked.push(path);
      return undefined;
    };
    url.search = { account: 'ca_1' };
    app.companyId = 'co_2';
    const { items } = await mock<{ items: unknown[] }>('/payouts?company_id=co_2');
    expect(items.length).toBeGreaterThan(0);
    show(PayoutsPage);
    await waitFor(() => {
      expect(asked).toContain('/api/finance/payouts');
    });
    await waitFor(() => {
      expect(screen.getAllByRole('row').length).toBeGreaterThan(1);
    });
    expect(screen.queryByText('No payouts match')).toBeNull();
  });
});

describe('transfers', () => {
  const posted = async () => {
    const { items } = await mock<{ items: Array<{ id: string; state: string; version: number }> }>(
      '/transfers?state=posted',
    );
    return items[0] as { id: string; version: number };
  };

  it('[ICT-4] somebody else’s change keeps what was typed, and saving again goes over it', async () => {
    const t = await posted();
    url.params = { transferId: t.id };
    show(TransferDetailPage);
    await click('Change');
    const sheet = await screen.findByRole('dialog');
    type(/What it is for/, 'My own words');
    type('Reason for the change', 'The first text was wrong');
    await mock(`/transfers/${t.id}`, {
      method: 'PATCH',
      body: {
        expected_version: t.version,
        reason: 'Changed by a colleague',
        description: 'Theirs',
      },
    });
    fireEvent.click(within(sheet).getByRole('button', { name: 'Save change' }));
    expect(await within(sheet).findByText(/What you typed is still here/)).toBeTruthy();
    expect(within(sheet).getByLabelText<HTMLInputElement>(/What it is for/).value).toBe(
      'My own words',
    );
    fireEvent.click(within(sheet).getByRole('button', { name: 'Save change' }));
    await waitFor(() => {
      expect(toast).toHaveBeenCalled();
    });
    expect(sent.map((s) => s.body.expected_version)).toEqual([t.version, t.version + 1]);
    expect(screen.getByRole('list', { name: 'History' }).textContent).toMatch(
      /The first text was wrong[\s\S]*Changed by a colleague/,
    );
  });

  it('[ICT-4] deleting needs a reason; a member can neither change nor delete', async () => {
    const t = await posted();
    url.params = { transferId: t.id };
    const { unmount } = show(TransferDetailPage);
    await click('Delete');
    const dialog = await screen.findByRole('dialog');
    const ok = within(dialog).getByRole<HTMLButtonElement>('button', { name: 'Delete transfer' });
    expect(ok.disabled).toBe(true);
    type('Reason', 'Written twice by mistake');
    fireEvent.click(ok);
    await screen.findByText('It counts nowhere.');
    expect(sent.at(-1)?.body).toEqual({
      expected_version: t.version,
      reason: 'Written twice by mistake',
    });
    unmount();
    resetFinanceFigures();
    app.admin = false;
    show(TransferDetailPage);
    await screen.findByRole('list', { name: 'History' });
    expect(screen.queryByRole('button', { name: 'Change' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Delete' })).toBeNull();
  });

  it('[ICT-5] a suggestion changed by somebody else can be confirmed after it is read again', async () => {
    const { items } = await mock<{
      items: Array<{ id: string; version: number; description: string }>;
    }>('/transfers?state=draft');
    const t = items[0] as (typeof items)[number];
    url.search = { state: 'draft' };
    show(TransfersPage);
    await button(`Confirm ${t.description}`);
    await mock(`/transfers/${t.id}`, {
      method: 'PATCH',
      body: { expected_version: t.version, reason: 'Changed by a colleague' },
    });
    await click(`Confirm ${t.description}`);
    expect(await screen.findByText(/Somebody else changed this first/)).toBeTruthy();
    await waitFor(async () => {
      await click(`Confirm ${t.description}`);
      expect(toast).toHaveBeenCalled();
    });
    expect(sent.at(-1)?.body.expected_version).toBe(t.version + 1);
  });

  it('[ICT-1] lines above £10,000,000 together say so, and an earlier try is never taken for this one', () => {
    const line = { description: 'Unit', net: '6,000,000', vat: 'standard' } as const;
    const form = {
      type: 'other',
      date: '2026-12-01',
      from: 'co_1',
      to: 'co_2',
      description: 'Rent',
    } as const;
    expect(transferBody({ ...form, lines: [line, line] })).toMatchObject({
      ok: false,
      errors: { lines: expect.stringMatching(/10,000,000/) as string },
    });
    const r = transferBody({ ...form, lines: [line] });
    if (!r.ok) throw new Error('the form is complete');
    const saved = { ...r.body } as unknown as TransferDetail;
    expect(isAsSent(saved, r.body)).toBe(true);
    const lines = [{ ...(r.body.lines[0] as (typeof r.body.lines)[number]), net_pence: 21_000 }];
    expect(isAsSent(saved, { ...r.body, lines })).toBe(false);
    expect(isAsSent(saved, { ...r.body, transfer_date: '2026-12-02' })).toBe(false);
  });

  it('[ICT-1] a change after a lost answer is not called recorded: the first try is named', async () => {
    show(TransfersPage);
    await click('New transfer');
    const sheet = await screen.findByRole('dialog');
    for (const label of [/Charged by/, /Paid by/]) {
      fireEvent.click(within(sheet).getByLabelText(label));
      fireEvent.click((await screen.findAllByRole('option'))[0] as HTMLElement);
    }
    type(/What it is for/, 'Rent');
    fireEvent.change(within(sheet).getByRole('textbox', { name: 'Line 1' }), {
      target: { value: 'Unit' },
    });
    type('Net (£)', '120');
    lose = true;
    fireEvent.click(within(sheet).getByRole('button', { name: 'Save transfer' }));
    await within(sheet).findByRole('alert');
    type('Net (£)', '210');
    fireEvent.click(within(sheet).getByRole('button', { name: 'Save transfer' }));
    expect(
      await within(sheet).findByText(/first try was saved after all.*£120\.00 net/),
    ).toBeTruthy();
    expect(within(sheet).queryByRole('button', { name: 'Save transfer' })).toBeNull();
    expect(toast).not.toHaveBeenCalled();
  }, 20_000);

  it('[ICT-1] a lost answer is tried again with the same reference, a new transfer gets another', async () => {
    const refs: unknown[] = [];
    for (const lost of [true, false]) {
      const { unmount } = show(TransfersPage);
      await click('New transfer');
      const sheet = await screen.findByRole('dialog');
      for (const [label, option] of [
        [/Charged by/, 0],
        [/Paid by/, 0],
      ] as const) {
        fireEvent.click(within(sheet).getByLabelText(label));
        const options = await screen.findAllByRole('option');
        fireEvent.click(options[option] as HTMLElement);
      }
      type(/What it is for/, 'Rent');
      fireEvent.change(within(sheet).getByRole('textbox', { name: 'Line 1' }), {
        target: { value: 'Unit' },
      });
      type('Net (£)', '120');
      if (lost) answer = (m) => (m === 'POST' ? Response.error() : undefined);
      fireEvent.click(within(sheet).getByRole('button', { name: 'Save transfer' }));
      if (lost) {
        expect(await within(sheet).findByRole('alert')).toBeTruthy();
        answer = () => undefined;
        fireEvent.click(within(sheet).getByRole('button', { name: 'Save transfer' }));
      }
      await waitFor(() => {
        expect(toast).toHaveBeenCalledTimes(lost ? 1 : 2);
      });
      unmount();
    }
    refs.push(...sent.map((s) => s.body.client_ref));
    expect(refs).toHaveLength(3);
    expect(refs[0]).toBe(refs[1]);
    expect(refs[2]).not.toBe(refs[1]);
    expect(sent[0]?.body).not.toHaveProperty('vat_pence');
    // Two whole forms filled in: slower than the usual limit on a busy computer.
  }, 20_000);
});

describe('reports', () => {
  it('[XP-1] a report downloads for the dates; a ZIP says too big or empty in plain words', async () => {
    app.companyId = 'co_1';
    url.search = { range: 'custom', from: '2026-10-01', to: '2026-12-31' };
    show(ReportsPage);
    await click('Download VAT, CSV');
    await waitFor(() => {
      expect(saveFile).toHaveBeenCalledWith(
        expect.anything(),
        'finance-vat-2026-10-01-2026-12-31.csv',
      );
    });
    answer = (_, path) =>
      path.endsWith('/expense-attachments')
        ? refuse(
            413,
            'too_large',
            'These files are more than 200 MB together. Choose a shorter range.',
          )
        : undefined;
    await click(/Files of the expenses/);
    expect(await screen.findByText(/Choose a shorter range/)).toBeTruthy();
    answer = (_, path) =>
      path.endsWith('/expense-attachments') ? refuse(404, 'not_found', '') : undefined;
    await click(/Files of the expenses/);
    expect(await screen.findByText('No files in these dates.')).toBeTruthy();
  });

  it('[XP-2] codes being typed stay when the codes are read again, and take a dot or hyphen', async () => {
    app.companyId = 'co_1';
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={client}>
        <ReportsPage />
      </QueryClientProvider>,
    );
    await click('Show');
    fireEvent.change(await screen.findByLabelText('Expenses: Other'), {
      target: { value: '4000.1-a' },
    });
    await mock('/xero/companies/co_1/accounts', {
      method: 'PATCH',
      body: { lines: [{ line: 'sales', code: '777' }] },
    });
    await client.invalidateQueries({ queryKey: ['finance'] });
    expect(await screen.findByDisplayValue('777')).toBeTruthy();
    expect(screen.getByLabelText<HTMLInputElement>('Expenses: Other').value).toBe('4000.1-a');
    await click('Save codes');
    expect(await screen.findByText('All set')).toBeTruthy();
    expect(sent.at(-1)?.body).toMatchObject({ lines: [], categories: [{ code: '4000.1-a' }] });
  });

  it('[XP-2] missing codes lead to the codes; Xero is hidden while it is off', async () => {
    app.companyId = 'co_1';
    const { unmount } = show(ReportsPage);
    await click('Download Manual journals, CSV');
    expect(await screen.findByText(/Set the account code for: Other/)).toBeTruthy();
    const field = await screen.findByLabelText('Expenses: Other');
    fireEvent.change(field, { target: { value: '499' } });
    await click('Save codes');
    expect(await screen.findByText('All set')).toBeTruthy();
    unmount();
    await mock('/settings', { method: 'PATCH', body: { xero_journals: false } });
    show(ReportsPage);
    await screen.findByRole('list', { name: 'Reports' });
    expect(screen.queryByText('Manual journals')).toBeNull();
  });
});
