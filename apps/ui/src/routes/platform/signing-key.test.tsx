// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { EbaySigningKey } from '../../auth/api.ts';
import { SecretsSection } from './secrets.tsx';

const api = vi.hoisted(() => ({
  appSecrets: vi.fn(),
  ebaySigningKey: vi.fn(),
  requestEbaySigningKey: vi.fn(),
}));
vi.mock('../../kit/Toast.tsx', () => ({ useToast: () => vi.fn() }));
vi.mock('@tanstack/react-router', () => ({ useNavigate: () => vi.fn() }));
vi.mock('../../auth/api.ts', async (real) => {
  const actual = await real<typeof import('../../auth/api.ts')>();
  return { ...actual, platformApi: { ...actual.platformApi, ...api } };
});

const key = (over: Partial<EbaySigningKey> = {}): EbaySigningKey => ({
  state: 'none',
  requested_at: null,
  error_code: null,
  current: null,
  next: null,
  ...over,
});

/** The row of one secret, once the list is there. */
const row = async (name: string) => {
  const cell = await screen.findByText(name);
  const found = cell.closest('tr');
  if (found === null) throw new Error(`no row ${name}`);
  return within(found);
};

const show = () => {
  api.appSecrets.mockResolvedValue([
    { name: 'ebay.client_id', current: null, next: null },
    { name: 'ebay.signing_key', current: null, next: null },
  ]);
  render(
    <QueryClientProvider
      client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
    >
      <SecretsSection />
    </QueryClientProvider>,
  );
};

afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

describe('the eBay signing key in the console (EBAY-6, PLAT-4)', () => {
  it('[EBAY-6][PLAT-4] it is made, never typed in: its row has one button', async () => {
    api.ebaySigningKey.mockResolvedValue(key());
    api.requestEbaySigningKey.mockResolvedValue({ ok: true, status: 202 });
    show();
    const mine = await row('eBay signing key');
    expect(mine.queryByRole('button', { name: /Set the/ })).toBeNull();
    const other = await row('eBay client ID (App ID)');
    expect(other.getAllByRole('button', { name: /Set the/ })).toHaveLength(2);

    const button = mine.getByRole<HTMLButtonElement>('button', { name: 'Make a new key' });
    await waitFor(() => {
      expect(button.disabled).toBe(false);
    });
    api.ebaySigningKey.mockResolvedValue(key({ state: 'waiting' }));
    fireEvent.click(button);
    expect(await mine.findByText('Being made. This takes up to 2 minutes.')).toBeTruthy();
    expect(button.disabled).toBe(true);
    expect(api.requestEbaySigningKey).toHaveBeenCalledOnce();
  });

  it('[EBAY-6] a failure says what to do about it', async () => {
    api.ebaySigningKey.mockResolvedValue(key({ state: 'failed', error_code: 'app_keys_missing' }));
    show();
    const mine = await row('eBay signing key');
    expect(await mine.findByText('Set the eBay client ID and client secret first.')).toBeTruthy();
  });
});
