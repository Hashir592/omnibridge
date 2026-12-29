// @vitest-environment jsdom
import { QueryClient, QueryClientProvider, useQuery } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AmazonApp, AmazonConnection, Connection } from '../../auth/api.ts';
import { AmazonAppBody, AmazonAppSection } from '../platform/amazon.tsx';
import { SecretsSection } from '../platform/secrets.tsx';
import { AmazonDetails } from './amazon.tsx';
import { AccountCard } from './page.tsx';
import {
  AMAZON_AUTH_LIMIT,
  amazonAuthoriseLabel,
  amazonConnectError,
  amazonDeletionText,
  authoriseError,
  oauthReturn,
} from './rules.ts';

const api = vi.hoisted(() => ({
  list: vi.fn(),
  connection: vi.fn(),
  amazon: vi.fn(),
  app: vi.fn(),
  secrets: vi.fn(),
  setSecret: vi.fn(),
  promote: vi.fn(),
}));
vi.mock('../../kit/Toast.tsx', () => ({ useToast: () => vi.fn() }));
vi.mock('../../auth/api.ts', async (real) => {
  const actual = await real<typeof import('../../auth/api.ts')>();
  return {
    ...actual,
    connectionsApi: { ...actual.connectionsApi, list: api.list, get: api.connection },
    amazonApi: { ...actual.amazonApi, get: api.amazon },
    platformApi: {
      ...actual.platformApi,
      amazonApp: api.app,
      appSecrets: api.secrets,
      setAppSecret: api.setSecret,
      promoteAppSecret: api.promote,
    },
  };
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.resetAllMocks();
});

const NOW = new Date('2026-12-20T10:00:00Z');

function account(over: Partial<AmazonConnection> = {}): AmazonConnection {
  return {
    selling_partner_id: 'A1EXAMPLE00000',
    authorised_at: '2026-08-01T09:00:00Z',
    reauthorise_by: '2027-06-27T09:00:00Z',
    previous_token_until: null,
    uk_confirmed_at: '2026-08-01T09:01:00Z',
    deletion: null,
    ...over,
  };
}

const details = (a: AmazonConnection, code?: string, onCertificate = vi.fn()) => {
  render(
    <AmazonDetails
      a={a}
      status={code === undefined ? 'active' : 'error'}
      lastErrorCode={code}
      onCertificate={onCertificate}
      now={NOW}
    />,
  );
  return onCertificate;
};

/** The list and its one card, as on the page. */
function Listed() {
  const list = useQuery<{ items: Connection[] }>({
    queryKey: ['connections', 'admin'],
    queryFn: api.list,
  });
  return list.data?.items.map((c) => (
    <AccountCard
      key={c.id}
      c={c}
      company={{ name: 'Northfield Trading', colour: '#2F7F7A' }}
      onKill={vi.fn()}
      onAuthorise={vi.fn()}
      onDetails={vi.fn()}
      onCertificate={vi.fn()}
      busy={false}
    />
  ));
}

const connection = (status: Connection['status']): Connection => ({
  id: '5a1e9d3c-7f20-4e8a-b1c4-000000000013',
  provider: 'amazon',
  display_name: 'Amazon UK',
  company_id: '7b0c2f0e-1d4a-4c1b-9a51-0000000000c1',
  status,
  last_success_at: null,
  last_token_refresh_at: null,
  consecutive_auth_failures: 0,
  usage_today: [],
  kill_switch: { paused: false, paused_at: null },
  ebay_sign_in: null,
});

describe('Connect Amazon', () => {
  it('[AMZ-6] the four Amazon returns each say what happened in plain words', () => {
    const text = (error: string) => {
      const r = oauthReturn({ error });
      return r && !r.ok ? r.text : '';
    };
    expect(text('already_connected')).toBe(
      'This Amazon account is already connected to OmniBridge. If it is in your list, use Re-authorise there.',
    );
    expect(text('account_mismatch')).toContain('different Amazon account');
    expect(text('account_mismatch')).toContain('Nothing changed');
    expect(text('start_in_app')).toContain('Connect Amazon');
    expect(text('account_limit')).toContain('plan allows');
  });

  it('[AMZ-6] already_connected says nothing about another workspace (AMZ-7)', () => {
    const r = oauthReturn({ error: 'already_connected' });
    expect(r && !r.ok && /workspace|someone|another/i.test(r.text)).toBe(false);
  });

  it('[AMZ-6] the 409 amazon_auth_limit says no more Amazon accounts can connect now', () => {
    expect(amazonConnectError(409, 'amazon_auth_limit')).toBe(AMAZON_AUTH_LIMIT);
    expect(AMAZON_AUTH_LIMIT).toContain('Contact support');
    expect(amazonConnectError(500, undefined)).toBe('Connecting could not start. Try again.');
  });
});

describe('Amazon account details', () => {
  it('[AMZ-6] shows the checking state until the first call confirms Amazon UK', () => {
    details(account({ uk_confirmed_at: null }));
    expect(screen.getByRole('status').textContent).toContain('Checking the account with Amazon');
    expect(document.body.textContent).not.toContain('Confirmed');
  });

  it('[AMZ-6] says when the seller does not sell on Amazon UK, and a seller mismatch', () => {
    details(account({ uk_confirmed_at: null }), 'amazon.no_uk_marketplace');
    expect(screen.getByRole('status').textContent).toContain('does not sell on Amazon UK');
    cleanup();
    details(account({ selling_partner_id: null }), 'amazon.seller_mismatch');
    expect(screen.getByRole('status').textContent).toContain('Re-authorise as this seller');
    expect(screen.queryByText('Seller ID')).toBeNull();
  });

  it('[AMZ-6][NFR-8] an open page learns that the check failed, and stops asking', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    api.list.mockResolvedValue({ items: [connection('active')] });
    api.amazon.mockResolvedValue(account({ uk_confirmed_at: null }));
    api.connection.mockResolvedValue({ last_error: { code: 'amazon.no_uk_marketplace' } });
    render(
      <QueryClientProvider client={new QueryClient()}>
        <Listed />
      </QueryClientProvider>,
    );
    expect(await screen.findByText(/Checking the account with Amazon/)).toBeTruthy();
    api.list.mockResolvedValue({ items: [connection('error')] });
    await act(() => vi.advanceTimersByTimeAsync(6_000));
    expect(await screen.findByText(/does not sell on Amazon UK/)).toBeTruthy();
    expect(screen.queryByText(/Checking the account/)).toBeNull();
    const asked = api.list.mock.calls.length;
    await act(() => vi.advanceTimersByTimeAsync(60_000));
    expect(api.list.mock.calls.length).toBe(asked);
  });

  it('[AMZ-6][NFR-8] a refused token has its own sentence, and no other failed check says "Checking"', () => {
    details(account({ uk_confirmed_at: null }), 'provider.auth_failed');
    expect(screen.getByRole('status').textContent).toContain('Amazon refused the sign-in');
    cleanup();
    details(account({ uk_confirmed_at: null }), 'provider.unavailable');
    expect(document.body.textContent).not.toContain('Checking');
  });

  it('[AMZ-2] Re-authorise says so when Amazon has no authorisation left', () => {
    expect(authoriseError(409, 'amazon_auth_limit')).toBe(AMAZON_AUTH_LIMIT);
    expect(authoriseError(409, 'conflict')).toContain('API key');
    // EBAY-1, AMZ-2: OmniBridge's own keys are not saved yet, so trying again does not help.
    for (const say of [authoriseError, amazonConnectError])
      expect(say(409, 'not_set_up')).toContain('Ask OmniBridge support');
  });

  it('[AMZ-12] shows the authorised and re-authorise-by dates, warned from 30 days before', () => {
    details(account());
    expect(screen.getByText('A1EXAMPLE00000')).toBeTruthy();
    expect(document.body.textContent).toContain('01/08/2026');
    expect(document.body.textContent).toContain('27/06/2027');
    cleanup();
    details(account({ reauthorise_by: '2027-01-09T09:00:00Z' }));
    expect(document.body.textContent).toContain('09/01/2027, 20 days');
  });

  it('[AMZ-13] shows the countdown with its date and how to stop it', () => {
    details(
      account({
        deletion: {
          cause: 'disconnected',
          started_at: '2026-12-17T10:00:00Z',
          delete_at: '2026-12-27T10:00:00Z',
          deleted_at: null,
        },
      }),
    );
    const line = screen.getByRole('status').textContent;
    expect(line).toContain('The account was disconnected');
    expect(line).toContain('deleted in 7 days');
    expect(line).toContain('Re-authorise before then');
    expect(line).toContain('27/12/2026');
  });

  it('[AMZ-13] once deleted: the certificate, no countdown and no re-authorise date', () => {
    const onCertificate = details(
      account({
        selling_partner_id: null,
        deletion: {
          cause: 'revoked',
          started_at: '2026-12-01T10:00:00Z',
          delete_at: '2026-12-11T10:00:00Z',
          deleted_at: '2026-12-11T10:05:00Z',
        },
      }),
    );
    expect(document.body.textContent).toContain('was deleted on 11/12/2026');
    expect(document.body.textContent).not.toContain('Re-authorise by');
    expect(screen.queryByRole('status')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /deletion certificate/i }));
    expect(onCertificate).toHaveBeenCalledOnce();
  });

  it('[AMZ-13] the countdown in words, by cause and days left', () => {
    const d = { cause: 'revoked' as const, delete_at: '2026-12-21T10:00:00Z', deleted_at: null };
    expect(amazonDeletionText(d, 1)).toContain('Amazon access was withdrawn');
    expect(amazonDeletionText(d, 1)).toContain('deleted in 1 day,');
    expect(amazonDeletionText(d, 0)).toContain('deleted today');
  });

  it('[AMZ-13] Re-authorise stops a running clock and is gone once the data is deleted', () => {
    const clock = { deleted_at: null };
    expect(amazonAuthoriseLabel({ status: 'disconnected' }, clock)).toBe('Re-authorise');
    expect(amazonAuthoriseLabel({ status: 'needs_reauth' }, clock)).toBe('Re-authorise');
    expect(
      amazonAuthoriseLabel({ status: 'disconnected' }, { deleted_at: NOW.toISOString() }),
    ).toBe(null);
    expect(amazonAuthoriseLabel({ status: 'active' }, null)).toBe(null);
    expect(amazonAuthoriseLabel({ status: 'needs_reauth' }, null)).toBe('Re-authorise');
    expect(amazonAuthoriseLabel({ status: 'error' }, null, 'amazon.seller_mismatch')).toBe(
      'Re-authorise',
    );
    expect(amazonAuthoriseLabel({ status: 'error' }, null, 'amazon.no_uk_marketplace')).toBe(null);
  });
});

describe('Console: Amazon app', () => {
  const app = (used: number): AmazonApp => ({
    authorisations: { used, limit: 25, warn_at: 20 },
    lwa_secret: {
      current: {
        set_at: '2026-07-01T09:00:00Z',
        expires_at: '2026-12-28T09:00:00Z',
        reminders_at: ['2026-11-28T09:00:00Z', '2026-12-13T09:00:00Z', '2026-12-21T09:00:00Z'],
      },
      next: null,
    },
  });

  it('[AMZ-10] shows the secret dates and the next reminder still to come', () => {
    render(<AmazonAppBody app={app(3)} now={NOW} />);
    expect(document.body.textContent).toContain('Set 01/07/2026, expires 28/12/2026');
    expect(document.body.textContent).toContain('Next reminder 21/12/2026');
    expect(document.body.textContent).toContain('Empty');
    expect(screen.queryByRole('status')).toBeNull();
  });

  it('[AMZ-10][PLAT-4] the card follows a secret that is saved, and one that is promoted', async () => {
    const empty = { ...app(3), lwa_secret: { current: null, next: null } };
    const slot = { set_at: '2026-07-01T09:00:00Z' };
    api.app.mockResolvedValue(empty);
    api.secrets.mockResolvedValue([
      { name: 'amazon.lwa_client_secret', current: null, next: slot },
    ]);
    api.setSecret.mockResolvedValue({ ok: true, status: 200 });
    api.promote.mockResolvedValue({ ok: true, status: 200 });
    render(
      <QueryClientProvider client={new QueryClient()}>
        <AmazonAppSection now={NOW} />
        <SecretsSection />
      </QueryClientProvider>,
    );
    fireEvent.click(await screen.findByRole('button', { name: /^Set the current value/ }));
    fireEvent.change(screen.getByLabelText(/^Value/), { target: { value: 'not-a-real-secret' } });
    api.app.mockResolvedValue(app(3));
    fireEvent.click(screen.getByRole('button', { name: 'Save value' }));
    await vi.waitFor(() => {
      expect(document.body.textContent).toContain('expires 28/12/2026');
    });
    api.app.mockResolvedValue(empty);
    fireEvent.click(screen.getByRole('button', { name: /^Promote the next value/ }));
    fireEvent.click(await screen.findByRole('button', { name: 'Promote next value' }));
    await vi.waitFor(() => {
      expect(document.body.textContent).not.toContain('expires 28/12/2026');
    });
  });

  it('[AMZ-10] warns from 20 of 25 authorisations', () => {
    render(<AmazonAppBody app={app(21)} now={NOW} />);
    expect(document.body.textContent).toContain('21 of 25');
    expect(screen.getByRole('status').textContent).toContain('4 authorisations left');
    cleanup();
    render(<AmazonAppBody app={app(25)} now={NOW} />);
    expect(screen.getByRole('status').textContent).toContain('Every authorisation is used');
  });
});
