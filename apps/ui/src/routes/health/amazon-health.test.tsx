// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import {
  act,
  cleanup,
  fireEvent,
  render as rtlRender,
  screen,
  within,
} from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  AmazonFeedbackSummary,
  AmazonHealthCard,
  AmazonMetric,
  AmazonThresholds,
  ReviewRequestAccount,
} from '../../auth/api.ts';
import { AccountRow } from '../service/review-requests.tsx';
import { HealthCard } from './amazon-health.tsx';
import { ThresholdsForm } from './thresholds.tsx';

const api = vi.hoisted(() => ({ setThresholds: vi.fn(), setReviewRequests: vi.fn() }));
const state = vi.hoisted(() => ({ tabs: ['orders', 'customer-service'] }));
vi.mock('../../kit/Toast.tsx', () => ({ useToast: () => vi.fn() }));
vi.mock('../../auth/api.ts', async (real) => {
  const actual = await real<typeof import('../../auth/api.ts')>();
  return { ...actual, amazonHealthApi: { ...actual.amazonHealthApi, ...api } };
});
vi.mock('../../app/session.tsx', () => ({
  useAppState: () => ({
    session: {
      user: { isAdmin: true },
      tabs: state.tabs,
      channelAccounts: [{ id: 'acc-1', channel: 'amazon', name: 'Amazon One', companyId: 'c-1' }],
    },
    company: () => ({ id: 'c-1', tradingName: 'Example One', badgeColour: '#2F7F7A' }),
  }),
}));
vi.mock('@tanstack/react-router', async (real) => ({
  ...(await real<typeof import('@tanstack/react-router')>()),
  Link: ({ to, search, children }: { to: string; search?: object; children: ReactNode }) => (
    <a href={`${to}${search ? `?${JSON.stringify(search)}` : ''}`}>{children}</a>
  ),
}));

let qc = new QueryClient();
const render = (ui: ReactNode) => {
  qc = new QueryClient();
  return rtlRender(<QueryClientProvider client={qc}>{ui}</QueryClientProvider>);
};
const answer = (status: number, body?: unknown) => ({
  ok: status < 400,
  status,
  body,
  retryAfter: undefined,
});
const click = async (el: HTMLElement) => {
  await act(async () => {
    fireEvent.click(el);
    await Promise.resolve();
  });
};

const metric = (over: Partial<AmazonMetric>): AmazonMetric => ({
  key: 'late_shipment_rate',
  unit: 'percent',
  value: 3.6,
  period: { from: '2026-11-22', to: '2026-12-21' },
  band: 'at_risk',
  thresholds: { at_risk: 3, critical: 4 },
  recovery: null,
  ...over,
});
const NO_FEEDBACK: AmazonFeedbackSummary = {
  average_12m: null,
  count_12m: 0,
  periods: [],
  recent: [],
  updated_at: null,
};
const card = (over: Partial<AmazonHealthCard> = {}): AmazonHealthCard => ({
  channel_account_id: 'acc-1',
  company_id: 'c-1',
  account_status: 'normal',
  rating: 'good',
  metrics: [metric({})],
  updated_at: new Date(Date.now() - 3 * 3_600_000).toISOString(),
  report_failed_at: null,
  feedback: NO_FEEDBACK,
  ...over,
});

beforeEach(() => {
  state.tabs = ['orders', 'customer-service'];
});
afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

describe('the Amazon health card', () => {
  it('[HLT-1] [HLT-5] shows status, rating band, figures and age, and no score', () => {
    render(<HealthCard h={card()} />);
    expect(screen.getByText('Account health rating').parentElement?.textContent).toBe(
      'Account health ratingHealthy',
    );
    const row = screen.getByRole('row', { name: /Late Shipment Rate/ });
    expect(row.textContent).toContain('3.6%');
    expect(row.textContent).toContain('22/11/2026 to 21/12/2026');
    expect(row.textContent).toContain('At risk');
    expect(screen.getByText('Updated 3 h ago')).toBeTruthy();
  });

  it('[HLT-1] a figure Amazon does not give is a dash, never 0', () => {
    render(
      <HealthCard h={card({ metrics: [metric({ value: null, band: null })], rating: null })} />,
    );
    const row = screen.getByRole('row', { name: /Late Shipment Rate/ });
    expect(within(row).getByLabelText('No figure from Amazon').textContent).toBe('-');
    expect(row.textContent).not.toMatch(/\b0%/);
    expect(screen.queryByText('Account health rating')).toBeNull();
  });

  it('[HLT-1] before the first report it says so and shows no figures', () => {
    render(
      <HealthCard
        h={card({ account_status: null, rating: null, metrics: [], updated_at: null })}
      />,
    );
    expect(screen.getByText('The first health report is on its way')).toBeTruthy();
    expect(screen.queryByRole('table', { name: 'Amazon metrics' })).toBeNull();
    expect(screen.queryByText(/^Updated/)).toBeNull();
  });

  it('[HLT-5] a report that could not be read is named beside the age', () => {
    render(<HealthCard h={card({ report_failed_at: '2026-12-22T06:00:00Z' })} />);
    expect(screen.getByText(/could not be read, so these figures are older/)).toBeTruthy();
    expect(screen.getByText('Updated 3 h ago')).toBeTruthy();
  });

  it('[HLT-7] the recovery line is marked Estimate, and nothing shows without one', () => {
    render(
      <HealthCard
        h={card({ metrics: [metric({ recovery: { leaving: 3, on: '2026-12-24' } })] })}
      />,
    );
    const line = screen.getByText(/3 late shipments leave the 30-day window by 24\/12\/2026/);
    expect(line.parentElement?.textContent).toMatch(/^Estimate/);
    cleanup();
    render(<HealthCard h={card()} />);
    expect(screen.queryByText('Estimate')).toBeNull();
  });

  const feedback: AmazonFeedbackSummary = {
    average_12m: 4.8,
    count_12m: 214,
    periods: [{ period: '30d', positive: 21, neutral: 1, negative: 2 }],
    recent: [
      {
        id: 'f-1',
        channel_account_id: 'acc-1',
        company_id: 'c-1',
        stars: 2,
        left_on: '2026-12-20',
        comment: 'Box was damaged.',
        comment_removed: false,
        order_ref: '204-0000001-0000001',
        order_id: 'o-1',
      },
      {
        id: 'f-2',
        channel_account_id: 'acc-1',
        company_id: 'c-1',
        stars: 5,
        left_on: '2026-03-01',
        comment: null,
        comment_removed: false,
        order_ref: '204-0000002-0000002',
        order_id: null,
      },
      {
        id: 'f-3',
        channel_account_id: 'acc-1',
        company_id: 'c-1',
        stars: 1,
        left_on: '2026-02-01',
        comment: null,
        comment_removed: true,
        order_ref: '204-0000003-0000003',
        order_id: null,
      },
    ],
    updated_at: '2026-12-22T06:00:00Z',
  };

  it('[HLT-6] shows the average, the counts with their share, and an old order without a link', () => {
    render(<HealthCard h={card({ feedback })} />);
    expect(screen.getByText('4.8 out of 5')).toBeTruthy();
    expect(screen.getByText(/Based on 214 ratings/)).toBeTruthy();
    expect(screen.getByRole('row', { name: /^Negative/ }).textContent).toContain('28%');
    const list = screen.getByRole('list', { name: 'Newest feedback' });
    expect(within(list).getByRole('link').textContent).toBe('204-0000001-0000001');
    expect(within(list).getByText('204-0000002-0000002').tagName).toBe('SPAN');
    expect(within(list).getAllByText('No comment')).toHaveLength(1);
    expect(within(list).getAllByText('Comment removed')).toHaveLength(1);
    expect(screen.getByText(/Reply or ask for removal in Seller Central/)).toBeTruthy();
    expect(screen.getByRole('link', { name: 'View all' }).getAttribute('href')).toContain(
      '"account":"acc-1"',
    );
  });

  it('[HLT-6] unknown positives are a dash with no percentages, and the average is not called zero', () => {
    render(
      <HealthCard
        h={card({
          feedback: {
            ...feedback,
            average_12m: null,
            count_12m: 3,
            periods: [{ period: '12m', positive: null, neutral: 1, negative: 2 }],
          },
        })}
      />,
    );
    const table = screen.getByRole('table', { name: 'Feedback by period' });
    expect(within(table).getByLabelText('Not in Amazon’s report').textContent).toBe('-');
    expect(table.textContent).not.toContain('%');
    expect(within(table).getByRole('row', { name: /^Negative/ }).textContent).toContain('2');
    expect(screen.getByText('3 neutral or negative')).toBeTruthy();
    expect(
      screen.getByText(
        /leaves out 4 and 5 star ratings. See the full star rating in Seller Central/,
      ),
    ).toBeTruthy();
    expect(screen.queryByText(/No ratings|out of 5$/)).toBeNull();
  });

  it('[HLT-6] a report with no rows says nothing neutral or negative came in', () => {
    render(
      <HealthCard h={card({ feedback: { ...NO_FEEDBACK, updated_at: feedback.updated_at } })} />,
    );
    expect(screen.getByText('None neutral or negative')).toBeTruthy();
  });

  it('[PERM-3] links only to tabs the user has', () => {
    state.tabs = ['account-health'];
    render(<HealthCard h={card({ feedback })} />);
    expect(screen.queryAllByRole('link')).toEqual([]);
    expect(screen.getByText('204-0000001-0000001')).toBeTruthy();
  });
});

describe('the thresholds form', () => {
  const STORED: AmazonThresholds = {
    order_defect_rate: { at_risk: 0.75, critical: 1 },
    late_shipment_rate: { at_risk: 3.5, critical: 4 },
    cancel_rate: { at_risk: 2, critical: 2.5 },
    valid_tracking_rate: { at_risk: 97, critical: 95 },
    policy_violations: { at_risk: 1, critical: 5 },
  };
  const defaults = { ...STORED, late_shipment_rate: { at_risk: 3, critical: 4 } };
  const closed = vi.fn();
  const form = () => {
    render(
      <>
        <ThresholdsForm
          id="t"
          settings={{ thresholds: STORED, defaults }}
          onBusy={vi.fn()}
          onClose={closed}
        />
        <button type="submit" form="t">
          Save
        </button>
      </>,
    );
  };
  const amber = () =>
    screen.getByLabelText<HTMLInputElement>('Late Shipment Rate, at risk, percent');
  const save = () => click(screen.getByRole('button', { name: 'Save' }));

  it('[HLT-1] sends the whole form, and the defaults come back with one button', async () => {
    api.setThresholds.mockResolvedValue(answer(200, defaults));
    form();
    expect(amber().value).toBe('3.5');
    await click(screen.getByRole('button', { name: 'Reset to defaults' }));
    expect(amber().value).toBe('3');
    await save();
    expect(api.setThresholds).toHaveBeenCalledWith(defaults);
    expect(closed).toHaveBeenCalled();
  });

  it('[HLT-1] a wrong figure is named, gets the focus and is not sent', async () => {
    form();
    fireEvent.change(amber(), { target: { value: '5' } });
    await save();
    expect(screen.getByText('At risk cannot be higher than critical.')).toBeTruthy();
    expect(document.activeElement).toBe(amber());
    expect(api.setThresholds).not.toHaveBeenCalled();
  });

  it('[HLT-1] the cards follow a save even when the dialog was closed before the answer', async () => {
    let settle: (r: unknown) => void = () => undefined;
    api.setThresholds.mockReturnValue(new Promise((r) => (settle = r)));
    form();
    const refresh = vi.spyOn(qc, 'invalidateQueries');
    await save();
    cleanup();
    await act(async () => {
      settle(answer(200, defaults));
      await Promise.resolve();
    });
    expect(refresh).toHaveBeenCalledWith({ queryKey: ['amazon-health'] });
  });

  it('[PERM-2] each refusal says what it means, and the form stays filled', async () => {
    form();
    fireEvent.change(amber(), { target: { value: '2' } });
    api.setThresholds.mockResolvedValue(answer(403, { code: 'forbidden' }));
    await save();
    expect(screen.getByRole('alert').textContent).toContain('Only an admin');
    api.setThresholds.mockRejectedValue(new TypeError('network'));
    await save();
    expect(screen.getByRole('alert').textContent).toContain('may not be saved');
    api.setThresholds.mockResolvedValue(
      answer(400, {
        code: 'validation_failed',
        errors: [{ path: 'late_shipment_rate.at_risk', message: 'x' }],
      }),
    );
    await save();
    expect(amber().getAttribute('aria-invalid')).toBe('true');
    expect(amber().value).toBe('2');
    expect(closed).not.toHaveBeenCalled();
  });
});

describe('review requests of one account', () => {
  const account: ReviewRequestAccount = {
    channel_account_id: 'acc-1',
    company_id: 'c-1',
    enabled: false,
    excluded_skus: ['JAR-1'],
    last_30_days: { sent: 0, not_eligible: 0, error: 0 },
  };
  const row = (over: Partial<ReviewRequestAccount> = {}, admin = true) =>
    render(<AccountRow a={{ ...account, ...over }} admin={admin} />);

  it('[CS-5] turning it on asks first, then sends the switch with the SKUs left out', async () => {
    api.setReviewRequests.mockResolvedValue(answer(200, account));
    row();
    await click(screen.getByRole('switch', { name: 'Review requests for Amazon One' }));
    expect(api.setReviewRequests).not.toHaveBeenCalled();
    await click(screen.getByRole('button', { name: 'Turn on' }));
    expect(api.setReviewRequests).toHaveBeenCalledWith('acc-1', {
      enabled: true,
      excluded_skus: ['JAR-1'],
    });
  });

  it('[CS-5] turning it off is sent at once', async () => {
    api.setReviewRequests.mockResolvedValue(answer(200, account));
    row({ enabled: true });
    await click(screen.getByRole('switch'));
    expect(api.setReviewRequests).toHaveBeenCalledWith('acc-1', {
      enabled: false,
      excluded_skus: ['JAR-1'],
    });
  });

  it('[CS-5] saving the SKUs keeps the switch as it is', async () => {
    api.setReviewRequests.mockResolvedValue(answer(200, account));
    row({ enabled: true });
    await click(screen.getByRole('button', { name: 'Edit SKUs left out' }));
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'JAR-1\nJAR-2\n' } });
    await click(screen.getByRole('button', { name: 'Save SKUs' }));
    expect(api.setReviewRequests).toHaveBeenCalledWith('acc-1', {
      enabled: true,
      excluded_skus: ['JAR-1', 'JAR-2'],
    });
  });

  it('[CS-5] the answer replaces the stored settings at once, so the next save cannot undo it', async () => {
    const saved = { ...account, enabled: false, excluded_skus: ['JAR-9'] };
    api.setReviewRequests.mockResolvedValue(answer(200, saved));
    row({ enabled: true });
    qc.setQueryData(['review-requests', 'p', 'all'], {
      accounts: [{ ...account, enabled: true }],
      recent: [],
    });
    await click(screen.getByRole('switch'));
    expect(qc.getQueryData(['review-requests', 'p', 'all'])).toEqual({
      accounts: [saved],
      recent: [],
    });
  });

  it('[CS-5] the SKU dialog stays open while its save is running', async () => {
    let settle: (r: unknown) => void = () => undefined;
    api.setReviewRequests.mockReturnValue(new Promise((r) => (settle = r)));
    row();
    await click(screen.getByRole('button', { name: 'Edit SKUs left out' }));
    await click(screen.getByRole('button', { name: 'Save SKUs' }));
    fireEvent.keyDown(screen.getByRole('textbox'), { key: 'Escape' });
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Cancel' }).disabled).toBe(true);
    expect(screen.getByRole('dialog')).toBeTruthy();
    await act(async () => {
      settle(answer(200, account));
      await Promise.resolve();
    });
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('[PERM-2] a user who is no admin sees the state and has nothing to press', () => {
    row({}, false);
    expect(screen.getByText('Off')).toBeTruthy();
    expect(screen.queryByRole('switch')).toBeNull();
    expect(screen.queryByRole('button')).toBeNull();
  });
});
