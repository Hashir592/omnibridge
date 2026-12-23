// @vitest-environment jsdom
import { cleanup, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { EbayHealthCard, EbayMetric, EbayStandards } from '../../auth/api.ts';
import { EbayCard } from './ebay-health.tsx';

vi.mock('../../app/session.tsx', () => ({
  useAppState: () => ({
    session: {
      user: { isAdmin: true },
      tabs: ['account-health'],
      channelAccounts: [{ id: 'acc-1', channel: 'ebay', name: 'eBay One', companyId: 'c-1' }],
    },
    company: () => ({ id: 'c-1', tradingName: 'Example One', badgeColour: '#2F7F7A' }),
  }),
}));

const ago = (hours: number) => new Date(Date.now() - hours * 3_600_000).toISOString();
const metric = (over: Partial<EbayMetric>): EbayMetric => ({
  key: 'transaction_defect_rate',
  value: 0.21,
  count: 9,
  of: 4286,
  level: 'top_rated',
  period: { from: '2025-12-01', to: '2026-11-30' },
  ...over,
});
const standards = (over: Partial<EbayStandards> = {}): EbayStandards => ({
  level: 'above_standard',
  evaluated_at: '2026-12-20T08:00:00.000Z',
  // Not in the order of the screen, on purpose.
  metrics: [
    metric({
      key: 'late_delivery_rate',
      value: null,
      count: null,
      of: null,
      level: null,
      period: null,
    }),
    metric({ key: 'cases_without_resolution', value: 0, count: 0 }),
    metric({}),
  ],
  ...over,
});
const card = (over: Partial<EbayHealthCard> = {}): EbayHealthCard => ({
  channel_account_id: 'acc-1',
  company_id: 'c-1',
  current: standards(),
  projected: standards({ level: 'below_standard', evaluated_at: null }),
  next_evaluation: '2027-01-20',
  updated_at: ago(3),
  read_failed_at: null,
  ...over,
});

afterEach(cleanup);

describe('the eBay health card', () => {
  it('[HLT-2] shows both cycles with eBay’s own levels, and around when it evaluates next', () => {
    render(<EbayCard h={card()} />);
    expect(screen.getByText('Seller level now').parentElement?.textContent).toContain(
      'Above Standard',
    );
    expect(screen.getByText('Projected level').parentElement?.textContent).toContain(
      'Below Standard',
    );
    expect(screen.getByText('Around 20 January')).toBeTruthy();
    const names = screen.getAllByRole('rowheader').map((h) => h.textContent);
    expect(names).toEqual([
      'Transaction defect rate',
      'Cases closed without seller resolution',
      'Late delivery rate',
    ]);
    const row = screen.getByRole('row', { name: /Transaction defect rate/ });
    expect(row.textContent).toContain('0.21%');
    expect(row.textContent).toContain('9 of 4,286');
    expect(row.textContent).toContain('01/12/2025 to 30/11/2026');
  });

  it('[HLT-2] a figure eBay does not give is a dash; one that is really 0 is 0%', () => {
    render(<EbayCard h={card({ projected: null })} />);
    const late = screen.getByRole('row', { name: /Late delivery rate/ });
    expect(within(late).getAllByLabelText('No figure from eBay')).toHaveLength(2);
    expect(late.textContent).not.toMatch(/\d/);
    const cases = screen.getByRole('row', { name: /Cases closed/ });
    expect(cases.textContent).toContain('0%');
    expect(within(cases).getAllByLabelText('No figure from eBay')).toHaveLength(1);
  });

  it('[HLT-2] [HLT-3] has no threshold, band or score of ours and no Amazon figure', () => {
    const { container } = render(<EbayCard h={card()} />);
    expect(container.textContent).not.toMatch(
      /threshold|at risk|critical|amazon|order defect|late shipment|valid tracking/i,
    );
  });

  it('[HLT-5] [HLT-4] shows the age, which stands out after a day, and a failed read', () => {
    render(<EbayCard h={card()} />);
    expect(screen.getByText('Updated 3 h ago').closest('.text-ink-muted')).toBeTruthy();
    cleanup();
    const { container } = render(
      <EbayCard h={card({ updated_at: ago(26), read_failed_at: ago(2) })} />,
    );
    expect(screen.getByText('Updated 26 h ago').closest('.text-ink-muted')).toBeNull();
    expect(container.textContent).toContain('could not be read, so these figures are older');
  });

  it('[HLT-2] before the first read it says so and shows no figures', () => {
    render(
      <EbayCard
        h={card({ current: null, projected: null, next_evaluation: null, updated_at: null })}
      />,
    );
    expect(screen.getByText('The first read is on its way')).toBeTruthy();
    expect(screen.queryByRole('table')).toBeNull();
  });
});
