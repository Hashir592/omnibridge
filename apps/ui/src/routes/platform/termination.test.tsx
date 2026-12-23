// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render as rtlRender, screen } from '@testing-library/react';
import type { ReactElement } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { EbayTermination } from '../../auth/api.ts';
import { confirmsTermination, TERMINATION_PHRASE } from './rules.ts';
import { EbayTerminationSection } from './termination.tsx';

const api = vi.hoisted(() => ({
  ebayTermination: vi.fn(),
  startEbayTermination: vi.fn(),
  ebayTerminationCertificate: vi.fn(),
  saveFile: vi.fn(),
}));
vi.mock('../../kit/Toast.tsx', () => ({ useToast: () => vi.fn() }));
vi.mock('@tanstack/react-router', () => ({ useNavigate: () => vi.fn() }));
vi.mock('../../auth/api.ts', async (real) => {
  const actual = await real<typeof import('../../auth/api.ts')>();
  return {
    ...actual,
    saveFile: api.saveFile,
    platformApi: {
      ...actual.platformApi,
      ebayTermination: api.ebayTermination,
      startEbayTermination: api.startEbayTermination,
      ebayTerminationCertificate: api.ebayTerminationCertificate,
    },
  };
});

const render = (ui: ReactElement) =>
  rtlRender(
    <QueryClientProvider
      client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
    >
      {ui}
    </QueryClientProvider>,
  );

afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

function run(over: Partial<EbayTermination> = {}): EbayTermination {
  return {
    id: '3f6b1c2a-0000-4000-8000-000000000901',
    started_at: '2026-12-04T09:30:00.000Z',
    deadline_at: '2026-12-14T09:30:00.000Z',
    completed_at: null,
    accounts_total: 5,
    accounts_done: 2,
    records_deleted: 1840,
    ...over,
  };
}

const startButton = () => screen.getByRole('button', { name: 'Start eBay termination' });

async function openDialog() {
  fireEvent.click(await screen.findByRole('button', { name: 'Start eBay termination' }));
  return screen.getByRole('dialog');
}

describe('typed confirmation', () => {
  it('[EBAY-11] only the exact phrase confirms', () => {
    expect(confirmsTermination(TERMINATION_PHRASE)).toBe(true);
    expect(TERMINATION_PHRASE).toBe('TERMINATE EBAY');
    expect(confirmsTermination('terminate ebay')).toBe(false);
    expect(confirmsTermination('TERMINATE EBAY ')).toBe(false);
    expect(confirmsTermination('TERMINATE')).toBe(false);
    expect(confirmsTermination('')).toBe(false);
  });

  it('[EBAY-11] [DEL-1] the confirm button stays disabled until the phrase matches', async () => {
    api.ebayTermination.mockResolvedValue(null);
    render(<EbayTerminationSection />);
    const dialog = await openDialog();
    // It says everything that goes, not the buyer data alone.
    expect(dialog.textContent).toMatch(/disconnected and its data deleted/);
    const confirm = () =>
      screen.getByRole<HTMLButtonElement>('button', { name: 'Terminate eBay data' });
    expect(confirm().disabled).toBe(true);
    const field = screen.getByLabelText('Type TERMINATE EBAY to confirm');
    fireEvent.change(field, { target: { value: 'terminate ebay' } });
    expect(confirm().disabled).toBe(true);
    fireEvent.click(confirm());
    expect(api.startEbayTermination).not.toHaveBeenCalled();
    fireEvent.change(field, { target: { value: 'TERMINATE EBAY' } });
    expect(confirm().disabled).toBe(false);
    expect(dialog).toBeTruthy();
  });

  it('[EBAY-11] confirming sends the phrase once', async () => {
    api.ebayTermination.mockResolvedValueOnce(null).mockResolvedValue(run({ accounts_done: 0 }));
    api.startEbayTermination.mockResolvedValue({
      ok: true,
      status: 202,
      body: { termination: run({ accounts_done: 0 }) },
      retryAfter: undefined,
    });
    render(<EbayTerminationSection />);
    await openDialog();
    fireEvent.change(screen.getByLabelText('Type TERMINATE EBAY to confirm'), {
      target: { value: 'TERMINATE EBAY' },
    });
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Terminate eBay data' }));
      await Promise.resolve();
    });
    expect(api.startEbayTermination).toHaveBeenCalledTimes(1);
    expect(api.startEbayTermination).toHaveBeenCalledWith('TERMINATE EBAY');
    expect(await screen.findByText('0 of 5 accounts')).toBeTruthy();
  });

  it('[EBAY-11] a 409 shows the server’s detail inline, as icon and text', async () => {
    api.ebayTermination.mockResolvedValue(null);
    api.startEbayTermination.mockResolvedValue({
      ok: false,
      status: 409,
      body: { code: 'conflict', detail: 'The eBay termination was already started' },
      retryAfter: undefined,
    });
    render(<EbayTerminationSection />);
    await openDialog();
    fireEvent.change(screen.getByLabelText('Type TERMINATE EBAY to confirm'), {
      target: { value: 'TERMINATE EBAY' },
    });
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Terminate eBay data' }));
      await Promise.resolve();
    });
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain('The eBay termination was already started');
    expect(alert.querySelector('svg')).not.toBeNull();
    expect(alert.className).not.toMatch(/bg-/);
  });
  it('[EBAY-11] any other refusal still says so inline', async () => {
    api.ebayTermination.mockResolvedValue(null);
    api.startEbayTermination.mockResolvedValue({
      ok: false,
      status: 500,
      body: undefined,
      retryAfter: undefined,
    });
    render(<EbayTerminationSection />);
    await openDialog();
    fireEvent.change(screen.getByLabelText('Type TERMINATE EBAY to confirm'), {
      target: { value: 'TERMINATE EBAY' },
    });
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Terminate eBay data' }));
      await Promise.resolve();
    });
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain('The eBay termination could not be started. Try again.');
  });
});

describe('the three states', () => {
  it('[EBAY-11] not started: the plain warning and the danger button', async () => {
    api.ebayTermination.mockResolvedValue(null);
    render(<EbayTerminationSection />);
    expect(await screen.findByText(/It cannot be undone\./)).toBeTruthy();
    expect(startButton().className).toMatch(/danger/);
    expect(screen.queryByRole('button', { name: 'Download certificate' })).toBeNull();
  });

  it('[EBAY-11] [DEL-1] started: London dates, progress and records, no start button', async () => {
    api.ebayTermination.mockResolvedValue(run());
    render(<EbayTerminationSection />);
    expect(await screen.findByText('2 of 5 accounts')).toBeTruthy();
    // 09:30 UTC in December is 09:30 in London.
    expect(screen.getByText('04/12/2026 09:30')).toBeTruthy();
    expect(screen.getByText('14/12/2026 09:30')).toBeTruthy();
    expect(screen.getByText('1,840')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Start eBay termination' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Download certificate' })).toBeNull();
  });

  it('[DEL-3] completed: the date and the certificate download', async () => {
    api.ebayTermination.mockResolvedValue(
      run({ accounts_done: 5, completed_at: '2026-12-06T15:05:00.000Z' }),
    );
    const blob = new Blob(['certificate'], { type: 'text/plain' });
    api.ebayTerminationCertificate.mockResolvedValue({
      ok: true,
      status: 200,
      body: blob,
      retryAfter: undefined,
    });
    render(<EbayTerminationSection />);
    expect(await screen.findByText('Completed on 06/12/2026 15:05')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Start eBay termination' })).toBeNull();
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Download certificate' }));
      await Promise.resolve();
    });
    expect(api.saveFile).toHaveBeenCalledWith(
      blob,
      expect.stringMatching(/^ebay-termination-certificate-\d{4}-\d{2}-\d{2}\.txt$/),
    );
  });

  it('[DEL-3] a failed download says so inline', async () => {
    api.ebayTermination.mockResolvedValue(
      run({ accounts_done: 5, completed_at: '2026-12-06T15:05:00.000Z' }),
    );
    api.ebayTerminationCertificate.mockResolvedValue({
      ok: false,
      status: 409,
      body: { code: 'conflict', detail: 'The eBay termination has not completed yet' },
      retryAfter: undefined,
    });
    render(<EbayTerminationSection />);
    fireEvent.click(await screen.findByRole('button', { name: 'Download certificate' }));
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain('The eBay termination has not completed yet');
    expect(api.saveFile).not.toHaveBeenCalled();
  });
});
