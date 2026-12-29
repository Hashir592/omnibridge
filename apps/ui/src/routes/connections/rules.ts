/**
 * Connections rules that need no server (T-0314), kept apart so unit tests can prove them. The
 * server works out each status (disconnected, then needs_reauth, then paused, then error) and
 * checks every write again.
 */
import type { ApiUsageToday, Connection, Provider } from '../../auth/api.ts';
import { formatInt } from '../../lib/format.ts';

export type Kind = 'channel' | 'ads' | 'carrier';

export function kindOf(provider: Provider): Kind {
  if (provider === 'amazon_ads') return 'ads';
  if (provider === 'evri' || provider === 'dpd') return 'carrier';
  return 'channel';
}

/** Accounts connected with OAuth; the others take an API key, and authorise answers 409. */
const OAUTH: ReadonlySet<Provider> = new Set(['amazon', 'amazon_ads', 'ebay']);

/** Re-authorise (or connect again) is offered for an OAuth account that needs it. */
export const canAuthorise = (c: Pick<Connection, 'provider' | 'status'>): boolean =>
  OAUTH.has(c.provider) && (c.status === 'needs_reauth' || c.status === 'disconnected');

/** Calls today against the cap, in the provider's own day (RL-5). */
export function usageLine(u: ApiUsageToday): string {
  return u.cap === null
    ? `${formatInt(u.calls)} calls, no daily cap`
    : `${formatInt(u.calls)} of ${formatInt(u.cap)}`;
}

/** Whole percent of the cap used; null without a cap. */
export function usageShare(u: ApiUsageToday): number | null {
  return u.cap === null || u.cap === 0 ? null : Math.round((u.calls / u.cap) * 100);
}

/** The OAuth return (`?connected=<id>` or `?error=<code>`), read once from the address. */
export type OAuthReturn = { ok: true; accountId: string } | { ok: false; text: string };

/**
 * Every `error` the OAuth return can carry: OAUTH_RETURN_ERRORS in the contract (S3, 21 Nov 2026).
 * The SPA may import only the typed client (ADR-004), which does not carry that list, so it is
 * mirrored here. Any other value gets the generic line.
 */
type OAuthReturnError =
  | 'access_denied'
  | 'state_invalid'
  | 'exchange_failed'
  | 'forbidden'
  | 'already_connected'
  | 'account_mismatch'
  | 'account_limit'
  | 'module_off'
  | 'start_in_app';

const OAUTH_ERROR: Record<OAuthReturnError, string> = {
  access_denied: 'The provider was not given access. Nothing changed.',
  state_invalid: 'That sign-in link had expired or was already used. Start again.',
  exchange_failed: 'The provider did not finish the connection. Try again in a few minutes.',
  forbidden: 'You are no longer an admin of this workspace, so nothing was saved.',
  // AMZ-7: says nothing about where the seller is connected.
  already_connected:
    'This Amazon account is already connected to OmniBridge. If it is in your list, use Re-authorise there.',
  account_mismatch:
    'You signed in to a different Amazon account from this one. Nothing changed. Sign in as this seller and try again.',
  // TEN-10.
  account_limit:
    'Your workspace has all the channel accounts its plan allows. Remove an account or change the plan to free one.',
  module_off: 'Amazon Ads was switched off for your workspace, so nothing was saved.',
  start_in_app: 'Connecting starts here. Press Connect Amazon on this page.',
};

const isOAuthError = (v: string): v is OAuthReturnError => Object.hasOwn(OAUTH_ERROR, v);

export function oauthReturn(search: {
  connected?: string | undefined;
  error?: string | undefined;
}): OAuthReturn | undefined {
  if (search.connected) return { ok: true, accountId: search.connected };
  if (search.error) {
    return {
      ok: false,
      text: isOAuthError(search.error)
        ? OAUTH_ERROR[search.error]
        : 'The account could not be connected. Try again.',
    };
  }
  return undefined;
}

const EVRI_CODE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The code as pasted: the bare code, or the whole address with `code=` in it. */
export function evriCodeFrom(text: string): string | null {
  const t = text.trim();
  const m = /[?&]code=([^&#\s]+)/.exec(t);
  let code = m?.[1] ?? t;
  try {
    code = decodeURIComponent(code).trim();
  } catch {
    return null; // a broken %-escape is not a code
  }
  return EVRI_CODE.test(code) ? code : null;
}

/** A label cost in pounds as typed ("2.89") to whole pence, or null. */
export function parsePounds(text: string): number | null {
  const t = text.trim().replace(/^£/, '');
  if (!/^\d{1,6}(\.\d{1,2})?$/.test(t)) return null;
  const [p = '0', d = ''] = t.split('.');
  return Number(p) * 100 + Number(d.padEnd(2, '0'));
}

/** WEB-1: the website form's first problem in plain words, or null. Mirrors the route's checks. */
export function websiteFormError(f: {
  name: string;
  baseUrl: string;
  key: string;
  keyOptional?: boolean;
}): string | null {
  if (!f.name.trim()) return 'Give the website a name.';
  let ok = false;
  try {
    ok = new URL(f.baseUrl.trim()).protocol === 'https:' && f.baseUrl.trim().length <= 500;
  } catch {
    ok = false;
  }
  if (!ok) return 'The website address must start https://.';
  if (f.keyOptional && f.key === '') return null;
  if (f.key.length < 16 || f.key.length > 512)
    return 'The website’s API key is 16 to 512 characters.';
  return null;
}

/** The line under the title: it says "working" only when every account is. */
export function summary(statuses: Connection['status'][]): string {
  const count = (...of: Connection['status'][]) => statuses.filter((s) => of.includes(s)).length;
  const attention = count('needs_reauth', 'error');
  const paused = count('paused');
  const off = count('disconnected');
  const parts = [
    attention > 0 && `${String(attention)} need${attention === 1 ? 's' : ''} attention`,
    paused > 0 && `${String(paused)} paused`,
    off > 0 && `${String(off)} not connected`,
  ].filter((x) => x !== false);
  if (parts.length > 0) return parts.join(', ');
  return statuses.length > 0 ? 'Every connection is working' : 'Nothing is connected yet';
}

/** AMZ-6: the 409 from Connect Amazon when every Amazon authorisation for the app is used (AMZ-2). */
export const AMAZON_AUTH_LIMIT =
  'OmniBridge cannot connect more Amazon accounts right now. Contact support.';

/** EBAY-1, AMZ-2: the 409 while an operator has not saved OmniBridge's own keys for the channel. */
const NOT_SET_UP = 'OmniBridge is not set up for this channel yet. Ask OmniBridge support.';

/** Why Connect Amazon did not start, by status and problem code. */
export function amazonConnectError(status: number, code: string | undefined): string {
  if (status === 409 && code === 'amazon_auth_limit') return AMAZON_AUTH_LIMIT;
  if (status === 409 && code === 'not_set_up') return NOT_SET_UP;
  if (status === 400) return 'Give the account a name of 1 to 100 characters.';
  if (status === 403) return 'You are no longer an admin of this workspace.';
  return 'Connecting could not start. Try again.';
}

/** Why Re-authorise did not start, by status and problem code. */
export function authoriseError(status: number, code: string | undefined): string {
  if (status === 409 && code === 'amazon_auth_limit') return AMAZON_AUTH_LIMIT;
  if (status === 409 && code === 'not_set_up') return NOT_SET_UP;
  if (status === 409) return 'This account uses an API key, not a sign-in.';
  return 'Try again.';
}

/** The connection's `last_error.code` values that the Amazon first check can leave (AMZ-6 (6)). */
export const AMAZON_CHECK_ERROR: Record<string, string> = {
  'amazon.no_uk_marketplace':
    'This seller does not sell on Amazon UK, so nothing is read from the account.',
  'amazon.seller_mismatch':
    'The Amazon sign-in did not match the seller who came back, so its token was removed. Re-authorise as this seller.',
  'provider.auth_failed':
    'Amazon refused the sign-in for this account, so nothing is read from it. Sign in to Amazon again to use it.',
};

/**
 * AMZ-6 (6): the first check is still open. A refused or failed one leaves the account `error`,
 * `needs_reauth` or `disconnected`: nothing is being checked then.
 */
export const amazonChecking = (
  status: Connection['status'],
  a: { uk_confirmed_at: string | null; deletion: unknown } | undefined,
): boolean => status === 'active' && a?.uk_confirmed_at === null && a.deletion === null;

/** ADR-123: eBay is being asked which shop signed in; an account to sign in to again waits for that. */
export const ebayChecking = (c: Pick<Connection, 'status' | 'ebay_sign_in'>): boolean =>
  c.ebay_sign_in?.state === 'checking' && c.status !== 'needs_reauth';

/** ADR-123: how an eBay account's last sign-in stands. `name`: the account the shop already is. */
export function ebaySignInText(
  state: NonNullable<Connection['ebay_sign_in']>['state'],
  name?: string,
): string {
  switch (state) {
    case 'checking':
      return 'Checking with eBay which shop this is. Orders and listings are read after that.';
    case 'already_connected':
      return `You signed in to a shop that is already here as ${name ?? 'another account'}. Nothing was saved. Use that account: if it is disconnected, connect it again from there.`;
    // AMZ-7's rule: nothing about where.
    case 'connected_elsewhere':
      return 'This eBay shop is already connected to OmniBridge. Nothing was saved.';
    case 'other_shop':
      return 'You signed in to a different eBay shop from this one. Nothing of that shop was read, and this account keeps its data. Connect again and sign in as this shop.';
  }
}

export interface AmazonDeletion {
  cause: 'revoked' | 'disconnected';
  delete_at: string;
  deleted_at: string | null;
}

/**
 * AMZ-13: the countdown in plain words. `daysLeft` is whole London days to `delete_at`; on the
 * day itself the deletion runs that day.
 */
export function amazonDeletionText(d: AmazonDeletion, daysLeft: number): string {
  const why =
    d.cause === 'revoked' ? 'Amazon access was withdrawn' : 'The account was disconnected';
  const when = daysLeft <= 0 ? 'today' : `in ${String(daysLeft)} day${daysLeft === 1 ? '' : 's'}`;
  return `${why}. All data from this Amazon account is deleted ${when}, except the records the law keeps, which hold no buyer details. Re-authorise before then to stop it.`;
}

/** What Re-authorise is called on an Amazon card, or null when it is not offered. */
export function amazonAuthoriseLabel(
  c: Pick<Connection, 'status'>,
  deletion: Pick<AmazonDeletion, 'deleted_at'> | null | undefined,
  lastErrorCode?: string | null,
): string | null {
  if (deletion?.deleted_at) return null; // over: nothing left to stop (AMZ-13)
  if (deletion) return 'Re-authorise';
  if (c.status === 'needs_reauth') return 'Re-authorise';
  // The first check removed a token that was not this seller's; the status is only `error`.
  if (lastErrorCode === 'amazon.seller_mismatch') return 'Re-authorise';
  if (c.status === 'disconnected') return 'Connect again';
  return null;
}
