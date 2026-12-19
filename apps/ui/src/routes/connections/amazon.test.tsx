// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AmazonApp, AmazonConnection } from '../../auth/api.ts';
import { AmazonAppBody } from '../platform/amazon.tsx';
import { AmazonDetails } from './amazon.tsx';
import {
  AMAZON_AUTH_LIMIT,
  amazonAuthoriseLabel,
  amazonConnectError,
  amazonDeletionText,
  oauthReturn,
} from './rules.ts';

afterEach(cleanup);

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
  render(<AmazonDetails a={a} lastErrorCode={code} onCertificate={onCertificate} now={NOW} />);
  return onCertificate;
};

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

  it('[AMZ-10] warns from 20 of 25 authorisations', () => {
    render(<AmazonAppBody app={app(21)} now={NOW} />);
    expect(document.body.textContent).toContain('21 of 25');
    expect(screen.getByRole('status').textContent).toContain('4 authorisations left');
    cleanup();
    render(<AmazonAppBody app={app(25)} now={NOW} />);
    expect(screen.getByRole('status').textContent).toContain('Every authorisation is used');
  });
});
