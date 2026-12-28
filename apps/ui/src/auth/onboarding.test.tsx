// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { useSignupOpen } from './onboarding.ts';

const mock = vi.hoisted(() => ({ get: vi.fn() }));
vi.mock('./api.ts', async (real) => {
  const actual = await real<typeof import('./api.ts')>();
  return { ...actual, api: { ...actual.api, GET: mock.get } };
});

afterEach(cleanup);

function Shown() {
  const q = useSignupOpen();
  return <p>{q.isError ? 'failed' : q.data === undefined ? 'asking' : q.data ? 'open' : 'shut'}</p>;
}

describe('whether sign-up is open', () => {
  it.each([
    ['open', { data: { open: true }, response: new Response(null, { status: 200 }) }],
    ['shut', { data: { open: false }, response: new Response(null, { status: 200 }) }],
    ['failed', { response: new Response(null, { status: 503 }) }],
  ])('[TEN-8][USR-4] the page shows it as %s', async (shown, answer) => {
    mock.get.mockResolvedValue(answer);
    render(
      <QueryClientProvider client={new QueryClient()}>
        <Shown />
      </QueryClientProvider>,
    );
    expect(await screen.findByText(shown)).toBeTruthy();
  });
});
