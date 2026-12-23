import { timingSafeEqual } from 'node:crypto';
import { ApiError, type OAuthProvider } from '@omnibridge/core';
import { readCookie } from './auth/cookies.ts';
import { OAuthNotConfigured, type OAuthFlows } from './oauth-exchange.ts';

const SECONDS = 600;
const NAME: Record<OAuthProvider, string> = {
  amazon: 'Amazon',
  amazon_ads: 'Amazon Ads',
  ebay: 'eBay',
};

/** The provider's consent page; 409 `not_set_up` while OmniBridge's own app keys are not saved. */
export async function consentPage(
  flows: Pick<OAuthFlows, 'consent'>,
  provider: OAuthProvider,
  state: string,
  redirectUri: string,
): Promise<string> {
  const url = await flows.consent(provider, state, redirectUri).catch((err: unknown) => {
    if (err instanceof OAuthNotConfigured) return undefined;
    throw err;
  });
  if (url === undefined) {
    throw new ApiError({
      status: 409,
      code: 'not_set_up',
      detail: `${NAME[provider]} is not set up yet. Ask OmniBridge support.`,
    });
  }
  return url;
}

type Headers = Parameters<typeof readCookie>[0];

/**
 * Ties an OAuth round trip to the browser that started it (AMZ-6 (1), INT-2): the state goes into a
 * short-lived cookie when Connect starts, and the return counts only with that cookie.
 */
export interface BrowserState {
  /** The Set-Cookie value that gives this browser the state. */
  readonly set: (state: string) => string;
  /** The Set-Cookie value that takes it back once the round trip is over. */
  readonly clear: string;
  readonly read: (headers: Headers) => string | undefined;
  /** Whether the return's state is the one this browser was given. */
  readonly holds: (headers: Headers, state: string) => boolean;
}

export function browserState(name: `__Host-${string}`): BrowserState {
  // Lax, not Strict: it has to come back with the browser that the provider sends here.
  const cookie = (value: string, seconds: number) =>
    `${name}=${value}; Path=/; Max-Age=${String(seconds)}; HttpOnly; Secure; SameSite=Lax`;
  const read = (headers: Headers) => readCookie(headers, name);
  return {
    set: (state) => cookie(state, SECONDS),
    clear: cookie('', 0),
    read,
    holds: (headers, state) => {
      const mine = read(headers);
      if (mine === undefined) return false;
      const [x, y] = [Buffer.from(mine), Buffer.from(state)];
      return x.length === y.length && timingSafeEqual(x, y);
    },
  };
}
