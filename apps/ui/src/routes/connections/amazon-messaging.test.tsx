// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ConsoleError, type AmazonMessaging, type Connection } from '../../auth/api.ts';
import { BuyerMessages, TEST_POLL_MS } from './amazon-messaging.tsx';

const api = vi.hoisted(() => ({ setup: vi.fn(), start: vi.fn(), test: vi.fn() }));
vi.mock('../../auth/api.ts', async (real) => {
  const actual = await real<typeof import('../../auth/api.ts')>();
  return { ...actual, amazonMessagesApi: { ...actual.amazonMessagesApi, ...api } };
});

const NOW = '2026-12-22T12:00:00.000Z';
const INBOUND = 'amazon-msg+demo0123456789@omnibridge.example';
const SENDER = 'amazon-msg@omnibridge.example';
const setup = (over: Partial<AmazonMessaging> = {}): AmazonMessaging => ({
  state: 'waiting',
  inbound_address: INBOUND,
  approved_sender: SENDER,
  last_received_at: null,
  test: null,
  ...over,
});
const answer = (status: number, body?: unknown) => ({ ok: status < 400, status, body });
const wait = (ms = 5) => act(() => vi.advanceTimersByTimeAsync(ms));
const press = async (name: string) => {
  fireEvent.click(screen.getByRole('button', { name }));
  await wait();
};
const show = async (status: Connection['status'] = 'active') => {
  render(
    <QueryClientProvider client={new QueryClient()}>
      <BuyerMessages c={{ id: 'acc-1', display_name: 'Amazon One', status }} />
    </QueryClientProvider>,
  );
  await wait();
};
const dialog = () => screen.getByRole('dialog', { name: 'Buyer messages' });

const copied = vi.fn();
beforeEach(() => {
  vi.useFakeTimers({ shouldAdvanceTime: true, now: new Date(NOW) });
  copied.mockResolvedValue(undefined);
  Object.defineProperty(navigator, 'clipboard', {
    configurable: true,
    value: { writeText: copied },
  });
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.resetAllMocks();
});

describe('the set-up of Amazon buyer messages', () => {
  it('[CS-6] off: one button makes the address, then both steps can be copied', async () => {
    api.setup.mockResolvedValue(setup({ state: 'off', inbound_address: null }));
    await show();
    expect(screen.getAllByRole('button')).toHaveLength(1);
    api.start.mockResolvedValue(answer(200, setup()));
    await press('Set up buyer messages');
    expect(api.start).toHaveBeenCalledWith('acc-1');
    expect(dialog().textContent).toContain('Buyer Messages');
    expect(dialog().textContent).toContain('Messaging Permissions');
    expect(dialog().textContent).toContain('Keep your own email address there too');
    await press('Copy address for buyer messages');
    await press('Copy approved sender');
    expect(copied.mock.calls).toEqual([[INBOUND], [SENDER]]);
    expect(screen.getByRole('button', { name: 'Approved sender copied' })).toBeTruthy();
  });

  it('[CS-6] waiting and working say different things, and working has its last message', async () => {
    api.setup.mockResolvedValue(setup());
    await show();
    await press('View set-up');
    expect(dialog().textContent).toContain('Nothing has come from Amazon yet');
    cleanup();
    api.setup.mockResolvedValue(
      setup({ state: 'working', last_received_at: '2026-12-22T09:30:00.000Z' }),
    );
    await show();
    await press('View set-up');
    expect(dialog().textContent).toContain('Last one from Amazon: 22/12/2026 09:30');
  });

  it('[CS-6] a test is looked for every 5 seconds until it arrives, and proves the address only', async () => {
    api.setup.mockResolvedValue(setup());
    await show();
    await press('View set-up');
    expect(dialog().textContent).toContain('cannot show that Seller Central has it');
    const sending = setup({ test: { state: 'sending', sent_at: NOW } });
    api.test.mockResolvedValue(answer(202, sending));
    api.setup.mockResolvedValue(sending);
    await press('Send test');
    expect(dialog().textContent).toContain('The test is on its way');
    const before = api.setup.mock.calls.length;
    await wait(TEST_POLL_MS + 50);
    expect(api.setup.mock.calls.length).toBe(before + 1);
    api.setup.mockResolvedValue(setup({ test: { state: 'arrived', sent_at: NOW } }));
    await wait(TEST_POLL_MS + 50);
    expect(dialog().textContent).toContain('The test arrived');
    const after = api.setup.mock.calls.length;
    await wait(10 * TEST_POLL_MS);
    expect(api.setup.mock.calls.length).toBe(after);
  });

  it('[CS-6] it stops looking after 5 minutes and offers to look again', async () => {
    api.setup.mockResolvedValue(setup({ test: { state: 'sending', sent_at: NOW } }));
    await show();
    await press('View set-up');
    await wait(5 * 60_000 + TEST_POLL_MS);
    const n = api.setup.mock.calls.length;
    expect(n).toBeLessThanOrEqual(62);
    await wait(60_000);
    expect(api.setup.mock.calls.length).toBe(n);
    expect(dialog().textContent).toContain('has not arrived yet');
    await press('Look again');
    expect(api.setup.mock.calls.length).toBe(n + 1);
  });

  it('[CS-6] a failed test says so; a 409 reads the set-up again', async () => {
    api.setup.mockResolvedValue(setup({ test: { state: 'failed', sent_at: NOW } }));
    await show();
    await press('View set-up');
    expect(dialog().textContent).toContain('The test did not arrive');
    api.test.mockResolvedValue(answer(409, { code: 'conflict' }));
    const n = api.setup.mock.calls.length;
    await press('Send test');
    expect(api.setup.mock.calls.length).toBe(n + 1);
    expect(screen.getByRole('alert').textContent).toContain('The test was not sent');
  });

  it('[CS-6] nothing shows for a disconnected account, or where there is nothing to set up', async () => {
    await show('disconnected');
    expect(api.setup).not.toHaveBeenCalled();
    expect(document.body.textContent).toBe('');
    cleanup();
    api.setup.mockRejectedValue(new ConsoleError(404));
    await show();
    expect(document.body.textContent).toBe('');
  });
});
