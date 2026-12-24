// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { ReturnToStock } from './ReturnToStock.tsx';

const { returnToStock, toast } = vi.hoisted(() => ({ returnToStock: vi.fn(), toast: vi.fn() }));
vi.mock('../kit/Toast.tsx', () => ({ useToast: () => toast }));
vi.mock('../auth/api.ts', () => ({ ordersApi: { returnToStock } }));

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

const ask = () => {
  const view = render(
    <QueryClientProvider client={new QueryClient()}>
      <ReturnToStock orderId="o1" refundId="r1" orderRef="REF-1" />
    </QueryClientProvider>,
  );
  fireEvent.click(screen.getByRole('button', { name: 'Return to stock, order REF-1' }));
  fireEvent.click(screen.getByRole('button', { name: 'Return to stock' }));
  return view;
};
const settle = () => act(() => new Promise((resolve) => setTimeout(resolve, 0)));

it('[INV-3] says "Back in stock" also to someone who left the page meanwhile', async () => {
  let answer: (r: object) => void = () => undefined;
  returnToStock.mockReturnValue(new Promise((resolve) => (answer = resolve)));
  const view = ask();
  view.unmount();
  answer({ ok: true, status: 200, body: { return_to_stock: true } });
  await settle();
  expect(toast.mock.calls).toEqual([
    [{ title: 'Back in stock', description: 'Order REF-1', tone: 'success' }],
  ]);
});

it('[INV-3] no answer is never called a success or a refusal', async () => {
  returnToStock.mockRejectedValue(new Error('offline'));
  ask();
  await settle();
  expect(toast.mock.calls).toEqual([
    [
      {
        title: 'No answer from the server',
        description: 'It may be back in stock or not. Look again before you try again.',
        tone: 'error',
      },
    ],
  ]);
});
