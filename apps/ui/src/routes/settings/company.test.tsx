// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render as rtlRender, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EditCompany } from './company.tsx';

const api = vi.hoisted(() => ({ get: vi.fn(), update: vi.fn() }));
vi.mock('../../kit/Toast.tsx', () => ({ useToast: () => vi.fn() }));
vi.mock('../../auth/api.ts', async (real) => {
  const actual = await real<typeof import('../../auth/api.ts')>();
  return { ...actual, companiesApi: { ...actual.companiesApi, ...api } };
});

const ID = '7b0c2f0e-1d4a-4c1b-9a51-0000000000c1';
const stored = {
  id: ID,
  legal_name: 'Example One Ltd',
  trading_name: 'Example One',
  company_number: '01234567',
  vat_number: 'GB123456789',
  vat_period: 'stagger_2',
  is_fulfilment_provider: true,
  is_purchasing_company: true,
  badge_colour: '#0F6B66',
  registered_address: { line1: '1 Example Street', city: 'Dublin', postcode: 'D01', country: 'IE' },
};
const answer = (status: number, body?: unknown) => ({
  ok: status < 400,
  status,
  body,
  retryAfter: undefined,
});
const closed = vi.fn();
const render = () =>
  rtlRender(
    <QueryClientProvider
      client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
    >
      <EditCompany companyId={ID} onClose={closed} />
    </QueryClientProvider>,
  );
const save = async () => {
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));
    await Promise.resolve();
  });
};

beforeEach(() => {
  api.get.mockResolvedValue(stored);
});
afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

describe('Settings, Edit company', () => {
  it('[TEN-2] changes one field and sends the others back as they are stored', async () => {
    api.update.mockResolvedValue(answer(200, stored));
    render();
    await screen.findByRole('heading', { name: 'Edit Example One' });
    expect(screen.getByText('Quarters end Jan, Apr, Jul, Oct')).toBeTruthy();
    // A colour that is none of the swatches stays chosen.
    expect(screen.getByRole<HTMLInputElement>('radio', { name: 'Current colour' }).checked).toBe(
      true,
    );
    fireEvent.change(screen.getByLabelText(/^Trading name/), { target: { value: 'Example Two' } });
    await save();
    expect(api.update).toHaveBeenCalledWith(ID, {
      legal_name: 'Example One Ltd',
      trading_name: 'Example Two',
      company_number: '01234567',
      vat_number: 'GB123456789',
      registered_address: stored.registered_address,
      badge_colour: '#0F6B66',
    });
    expect(closed).toHaveBeenCalled();
  });

  it('[TEN-2] [NFR-8] a wrong field is named and nothing is sent', async () => {
    render();
    await screen.findByRole('heading', { name: 'Edit Example One' });
    fireEvent.change(screen.getByLabelText(/^VAT number/), { target: { value: 'GB12' } });
    await save();
    expect(screen.getByText('It has GB and then 9 or 12 digits.')).toBeTruthy();
    expect(api.update).not.toHaveBeenCalled();
  });

  it('[PERM-5] [NFR-8] each refusal says what it means, and the form stays filled', async () => {
    render();
    await screen.findByRole('heading', { name: 'Edit Example One' });
    fireEvent.change(screen.getByLabelText(/^Trading name/), { target: { value: 'Example Two' } });
    api.update.mockResolvedValue(answer(403, { code: 'forbidden' }));
    await save();
    expect(screen.getByRole('alert').textContent).toContain('Only an admin');
    api.update.mockRejectedValue(new TypeError('network'));
    await save();
    expect(screen.getByRole('alert').textContent).toContain('may not be saved');
    expect(screen.getByLabelText<HTMLInputElement>(/^Trading name/).value).toBe('Example Two');
    expect(closed).not.toHaveBeenCalled();
  });

  it('[TEN-5] a company that is not theirs, and a failed read, each say what to do', async () => {
    api.get.mockResolvedValue(null);
    render();
    expect(await screen.findByText('This company is not here')).toBeTruthy();
    cleanup();
    api.get.mockRejectedValue(new Error('500'));
    render();
    expect(await screen.findByText('This company could not load')).toBeTruthy();
  });
});
