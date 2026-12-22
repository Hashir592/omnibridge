// @vitest-environment jsdom
import { QueryClient, QueryClientProvider, useQuery } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { useSignOut } from './parts.tsx';

const mock = vi.hoisted(() => ({ signOutEverywhere: vi.fn(), navigate: vi.fn() }));
vi.mock('@tanstack/react-router', async (real) => ({
  ...(await real<typeof import('@tanstack/react-router')>()),
  useNavigate: () => mock.navigate,
}));
vi.mock('../../auth/api.ts', async (real) => {
  const actual = await real<typeof import('../../auth/api.ts')>();
  return {
    ...actual,
    authApi: { ...actual.authApi, signOutEverywhere: mock.signOutEverywhere },
  };
});

afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

/** The app as it is when somebody goes back to it before the sign-in page has opened. */
function StillOpen({ readSession }: { readSession: () => Promise<string> }) {
  const session = useQuery({
    queryKey: ['auth-session'],
    queryFn: readSession,
    staleTime: Infinity,
  });
  const signOut = useSignOut();
  return (
    <>
      <p>{session.data ?? 'reading'}</p>
      <button type="button" onClick={() => void signOut(true)}>
        Sign out everywhere
      </button>
    </>
  );
}

describe('signing out', () => {
  it('[USR-6] a page of the app that is still open reads the session again and shows nothing from before', async () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    qc.setQueryData(['orders'], ['an order']);
    const readSession = vi.fn().mockResolvedValueOnce('signed in').mockResolvedValue('signed out');
    mock.signOutEverywhere.mockResolvedValue({ ok: true, status: 204 });
    mock.navigate.mockResolvedValue(undefined);
    render(
      <QueryClientProvider client={qc}>
        <StillOpen readSession={readSession} />
      </QueryClientProvider>,
    );
    expect(await screen.findByText('signed in')).toBeTruthy();
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Sign out everywhere' }));
      await Promise.resolve();
    });
    expect(mock.navigate).toHaveBeenCalledWith({ to: '/sign-in' });
    await waitFor(() => {
      expect(screen.getByText('signed out')).toBeTruthy();
    });
    expect(qc.getQueryData(['orders'])).toBeUndefined();
  });
});
