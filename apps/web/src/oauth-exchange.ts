/**
 * The one provider call web makes (INT-2, invariant 15): the OAuth code exchange when a seller
 * comes back from a provider's consent page. Named in the dependency-cruiser exception; nothing
 * else in web imports a provider package. Everything goes through the provider HTTP client and its
 * egress allowlist (invariant 17).
 */
import type { OAuthProvider, ProviderMode } from '@omnibridge/core';
import type { Secret } from '@omnibridge/crypto';
import { ADS_CONSENT, createAdsAdapter } from '@omnibridge/provider-ads';
import { createAmazonAdapter } from '@omnibridge/provider-amazon';
import { createEbayAdapter, EBAY_USER_SCOPES } from '@omnibridge/provider-ebay';
import { createEvriAdapter } from '@omnibridge/provider-evri';
import {
  consentUrl,
  evriAuthoriseUrl,
  ProviderHttp,
  ProviderRejected,
  type AccessToken,
  type TokenGrant,
} from '@omnibridge/provider-kit';

export type { TokenGrant };

/** App secrets of the platform (PLAT-4), read when a connect happens. */
export type SecretReader = (
  name:
    | 'ebay.client_id'
    | 'ebay.client_secret'
    | 'amazon.lwa_client_id'
    | 'amazon.lwa_client_secret'
    | 'ads.client_id'
    | 'ads.client_secret'
    | 'evri.client_id'
    | 'evri.client_secret',
) => Promise<Secret | undefined>;

/**
 * EVRI-2: Evri's code flow. The admin signs in on Evri and copies a single-use code from the
 * address bar; web exchanges it at Evri's token endpoint (INT-2's one web provider call).
 */
export interface EvriFlow {
  /** The Evri sign-in page, or undefined when it cannot be offered in this mode. */
  authoriseUrl(): Promise<string | undefined>;
  exchange(code: string): Promise<AccessToken>;
}

export interface OAuthFlows {
  /**
   * The consent page with our state on it, or undefined when this provider cannot connect yet.
   * Throws OAuthNotConfigured while an app key it needs is not saved (PLAT-4).
   */
  consent(provider: OAuthProvider, state: string, redirectUri: string): Promise<string | undefined>;
  exchange(provider: OAuthProvider, code: string, redirectUri: string): Promise<TokenGrant>;
}

/**
 * EVRI-2: where Evri sends the browser after sign-in. Its own example (`https://localhost:8080`)
 * until Evri's client desk allowlists OmniBridge's address (EVRI-7); the page there may show an
 * error, and the code is in the address bar either way.
 */
export const EVRI_REDIRECT_URI = 'https://localhost:8080';

/** EVRI-2: Evri refused the code (used, older than 72 hours, or mistyped). */
export class EvriCodeRefused extends Error {
  constructor() {
    super('Evri refused the authorisation code');
    this.name = 'EvriCodeRefused';
  }
}

export class OAuthNotConfigured extends Error {
  constructor() {
    super('The provider app credentials are not set');
    this.name = 'OAuthNotConfigured';
  }
}

/**
 * F-M18-messages-01: the deploy settings without which a seller cannot connect at a real channel.
 * The mocks need neither.
 */
export function missingConnectSettings(
  mode: ProviderMode,
  env: Readonly<Record<string, string | undefined>>,
): string[] {
  if (mode === 'mock') return [];
  return ['AMAZON_APPLICATION_ID', 'EBAY_RUNAME'].filter((name) => !env[name]?.trim());
}

export function createOAuthFlows(options: {
  mode: ProviderMode;
  mocksUrl?: string;
  /** The provider-mocks address a browser can reach (dev only); consent is unavailable without it. */
  mocksPublicUrl?: string;
  /** eBay's RuName names the redirect in production; the mocks take the URL itself. */
  ebayRuName?: string;
  /**
   * AMZ-6 (2): the app's ID on Amazon's consent page (AMAZON_APPLICATION_ID, a public value from the
   * Solution Provider Portal). It is not the login client's ID. Without it nothing can connect.
   */
  amazonApplicationId?: string;
  secrets: SecretReader;
}): OAuthFlows {
  const http = new ProviderHttp({
    mode: options.mode,
    ...(options.mocksUrl === undefined ? {} : { mocksUrl: options.mocksUrl }),
  });
  const need = async (name: Parameters<SecretReader>[0]) => {
    const value = await options.secrets(name);
    if (value === undefined) throw new OAuthNotConfigured();
    return value;
  };
  const ebayRedirect = (uri: string) =>
    options.mode === 'mock' ? uri : (options.ebayRuName ?? uri);

  return {
    async consent(provider, state, redirectUri) {
      const page = consentUrl(options.mode, provider, options.mocksPublicUrl);
      if (page === undefined) return undefined;
      if (provider === 'ebay') {
        await need('ebay.client_secret');
        page.searchParams.set('client_id', (await need('ebay.client_id')).reveal());
        page.searchParams.set('redirect_uri', ebayRedirect(redirectUri));
        page.searchParams.set('response_type', 'code');
        page.searchParams.set('scope', EBAY_USER_SCOPES.join(' '));
      } else if (provider === 'amazon_ads') {
        await need('ads.client_secret');
        page.searchParams.set('client_id', (await need('ads.client_id')).reveal());
        page.searchParams.set('redirect_uri', redirectUri);
        for (const [name, value] of Object.entries(ADS_CONSENT)) page.searchParams.set(name, value);
      } else {
        const applicationId =
          options.mode === 'mock' ? 'mock-amazon-application' : options.amazonApplicationId;
        if (applicationId === undefined) return undefined;
        // Not on the page itself, but without them the seller agrees and the exchange then fails.
        await need('amazon.lwa_client_id');
        await need('amazon.lwa_client_secret');
        page.searchParams.set('application_id', applicationId);
        page.searchParams.set('redirect_uri', redirectUri);
        // AMZ-2: the app stays in Draft, so Amazon wants its beta consent flow.
        page.searchParams.set('version', 'beta');
      }
      page.searchParams.set('state', state);
      return page.href;
    },

    async exchange(provider, code, redirectUri) {
      if (provider === 'ebay') {
        return createEbayAdapter({
          http,
          clientId: await need('ebay.client_id'),
          clientSecret: await need('ebay.client_secret'),
          ruName: ebayRedirect(redirectUri),
        }).exchangeCode(code);
      }
      if (provider === 'amazon') {
        return createAmazonAdapter({
          http,
          clientId: await need('amazon.lwa_client_id'),
          clientSecret: await need('amazon.lwa_client_secret'),
        }).exchangeCode(code);
      }
      return createAdsAdapter({
        http,
        clientId: await need('ads.client_id'),
        clientSecret: await need('ads.client_secret'),
      }).exchangeCode(code, redirectUri);
    },
  };
}

/** EVRI-2: the Evri code flow, through the same HTTP client and egress allowlist. */
export function createEvriFlow(options: {
  mode: ProviderMode;
  mocksUrl?: string;
  mocksPublicUrl?: string;
  /** EVRI-7: the redirect Evri allowlisted for OmniBridge, once it has one. */
  redirectUri?: string;
  secrets: SecretReader;
}): EvriFlow {
  const http = new ProviderHttp({
    mode: options.mode,
    ...(options.mocksUrl === undefined ? {} : { mocksUrl: options.mocksUrl }),
  });
  const need = async (name: 'evri.client_id' | 'evri.client_secret') => {
    const value = await options.secrets(name);
    if (value === undefined) throw new OAuthNotConfigured();
    return value;
  };
  return {
    async authoriseUrl() {
      const clientId = await options.secrets('evri.client_id');
      if (clientId === undefined) return undefined;
      return evriAuthoriseUrl(
        options.mode,
        clientId.reveal(),
        options.redirectUri ?? EVRI_REDIRECT_URI,
        options.mocksPublicUrl,
      )?.href;
    },
    async exchange(code) {
      const adapter = createEvriAdapter({
        http,
        clientId: await need('evri.client_id'),
        clientSecret: await need('evri.client_secret'),
      });
      try {
        return await adapter.exchangeCode(code);
      } catch (err) {
        if (err instanceof ProviderRejected) throw new EvriCodeRefused();
        throw err;
      }
    },
  };
}
