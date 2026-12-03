// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, render as rtlRender, screen } from '@testing-library/react';
import type { ReactElement } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { OrderShipment, StockListing } from '../../auth/api.ts';
import { ListingSignals } from '../stock/parts.tsx';
import { OrderLabels } from './orderParts.tsx';

const tabs = vi.hoisted(() => ({ value: ['orders', 'shipping'] }));
vi.mock('../../app/session.tsx', () => ({
  useAppState: () => ({ session: { tabs: tabs.value }, persona: 'test' }),
}));
vi.mock('../../kit/Toast.tsx', () => ({ useToast: () => vi.fn() }));

vi.mock('../../auth/api.ts', async (real) => ({
  ...(await real<typeof import('../../auth/api.ts')>()),
  shippingApi: { carriers: () => Promise.resolve([]) },
}));

const render = (ui: ReactElement) =>
  rtlRender(<QueryClientProvider client={new QueryClient()}>{ui}</QueryClientProvider>);

afterEach(() => {
  cleanup();
  tabs.value = ['orders', 'shipping'];
});

function label(over: Partial<OrderShipment> = {}): OrderShipment {
  return {
    id: '0c0a1e9d-0000-4000-8000-000000000501',
    status: 'created',
    tracking_number: 'H00YDA0000900001',
    provider: 'evri',
    service_code: 'standard',
    created_at: '2026-12-04T09:00:00.000Z',
    ...over,
  };
}

describe('labels on the order page', () => {
  it('[SHP-5] offers Reprint and Void on created labels only, voided ones still listed', () => {
    render(
      <OrderLabels
        orderRef="E-1001"
        shipments={[
          label(),
          label({ id: '0c0a1e9d-0000-4000-8000-000000000502', status: 'voided' }),
        ]}
      />,
    );
    const list = screen.getByRole('list', { name: 'Labels on this order' });
    expect(list.querySelectorAll('li')).toHaveLength(2);
    expect(screen.getAllByRole('button', { name: 'Reprint' })).toHaveLength(1);
    expect(screen.getAllByRole('button', { name: 'Void' })).toHaveLength(1);
    expect(screen.getByText('Voided')).toBeTruthy();
  });

  it('[SHP-5] without the Shipping tab the labels show with no actions', () => {
    tabs.value = ['orders'];
    render(<OrderLabels orderRef="E-1001" shipments={[label()]} />);
    expect(screen.getByText('Created')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Reprint' })).toBeNull();
  });

  it('[SHP-5] an order with no labels shows nothing', () => {
    const { container } = render(<OrderLabels orderRef="E-1001" shipments={[]} />);
    expect(container.textContent).toBe('');
  });
});

describe('listing signals on the stock page', () => {
  const base: Pick<StockListing, 'provider' | 'revision_hold' | 'channel_read_at'> = {
    provider: 'ebay',
    revision_hold: null,
    channel_read_at: new Date().toISOString(),
  };

  it('[EBAY-9] a held listing says its stock may be stale until midnight', () => {
    const until = new Date(Date.now() + 3_600_000).toISOString();
    render(<ListingSignals l={{ ...base, revision_hold: { revisions_today: 240, until } }} />);
    expect(screen.getByText('Stock may be stale until midnight')).toBeTruthy();
  });

  it("[EBAY-9] the badge goes once eBay's reset has passed", () => {
    const until = new Date(Date.now() - 60_000).toISOString();
    const { container } = render(
      <ListingSignals l={{ ...base, revision_hold: { revisions_today: 240, until } }} />,
    );
    expect(container.textContent).toBe('');
  });

  it('[EBAY-10] an eBay listing read 9 hours ago shows its age', () => {
    const at = new Date(Date.now() - 9 * 3_600_000).toISOString();
    render(<ListingSignals l={{ ...base, channel_read_at: at }} />);
    expect(screen.getByText('Read 9 h ago')).toBeTruthy();
  });
});
