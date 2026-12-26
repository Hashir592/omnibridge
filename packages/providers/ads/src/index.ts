/**
 * Amazon Ads as an AdsAdapter (INT-1): sign-in, profiles and accounts (ADS-2), campaigns with their
 * ad groups and targets (ADS-3), the daily reports (ADS-4), and edits (AD-2). Every method is one
 * HTTP request.
 */
import { Secret } from '@omnibridge/crypto';
import {
  AuthFailed,
  defineParser,
  ProviderRejected,
  readJson,
  type ProviderHttp,
} from '@omnibridge/provider-kit';
import { z } from 'zod';
import { readAdvertiserAccounts, readUkProfiles } from './accounts.ts';
import { readAdGroups, readCampaigns, readTargets } from './campaigns.ts';
import { createAdsClient, forEdits } from './client.ts';
import { createEdits } from './edits.ts';
import { createLookups } from './lookups.ts';
import { CLIENT_ID_HEADER, PATHS } from './names.ts';
import { readPart } from './report-file.ts';
import { askForReport, readReportState } from './reports.ts';
import type { AmazonAdsAdapter } from './types.ts';

export * from './types.ts';
export { ADS_CONSENT } from './names.ts';
export { ADS_TOO_LARGE } from './reports.ts';

export const PACKAGE_NAME = '@omnibridge/provider-ads';

const TokenV1 = defineParser(
  'amazon_ads',
  'lwa_token',
  1,
  z.object({ access_token: z.string().min(1), expires_in: z.number().int().positive() }),
);
const GrantV1 = defineParser(
  'amazon_ads',
  'lwa_grant',
  1,
  z.object({
    access_token: z.string().min(1),
    expires_in: z.number().int().positive(),
    refresh_token: z.string().min(1),
  }),
);
const ProfilesV1 = defineParser(
  'amazon_ads',
  'profiles',
  1,
  z.array(z.object({ profileId: z.number().int(), countryCode: z.string() })),
);

export function createAdsAdapter(options: {
  http: ProviderHttp;
  clientId: Secret;
  clientSecret: Secret;
  now?: () => Date;
}): AmazonAdsAdapter {
  const now = options.now ?? (() => new Date());
  const lwa = options.http.base('amazon_ads', 'lwa');
  const api = options.http.base('amazon_ads', 'api');
  const askToken = (grant: Record<string, string>) =>
    options.http.request('amazon_ads', {
      url: new URL(PATHS.token, lwa),
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        ...grant,
        client_id: options.clientId.reveal(),
        client_secret: options.clientSecret.reveal(),
      }).toString(),
    });
  const expiry = (seconds: number) => new Date(now().getTime() + seconds * 1000);
  const call = createAdsClient(options);
  const edit = forEdits(call);
  return {
    provider: 'amazon_ads',

    async authenticate(credential) {
      const res = await askToken({
        grant_type: 'refresh_token',
        refresh_token: credential.reveal(),
      });
      if (res.status === 400) {
        const err = (await res.json().catch(() => ({}))) as { error?: unknown };
        if (err.error === 'invalid_grant') throw new AuthFailed('amazon_ads', true);
        throw new ProviderRejected('amazon_ads', 'http_400');
      }
      const t = TokenV1.parse(await readJson('amazon_ads', res));
      return {
        token: new Secret(t.access_token),
        expiresAt: expiry(t.expires_in),
      };
    },

    async exchangeCode(code, redirectUri) {
      const res = await askToken({
        grant_type: 'authorization_code',
        code,
        redirect_uri: redirectUri,
      });
      // An old or used code is a 400: nothing is connected yet, so no sign-in has failed.
      const t = GrantV1.parse(await readJson('amazon_ads', res));
      return {
        token: new Secret(t.access_token),
        expiresAt: expiry(t.expires_in),
        refreshToken: new Secret(t.refresh_token),
        // Amazon gives no end date: the caller counts from the day of consent.
        refreshTokenExpiresAt: null,
      };
    },

    profilesFor: (token, access) => readUkProfiles(call, token, access),
    advertiserAccounts: (token, page) => readAdvertiserAccounts(call, token, page),
    campaigns: (token, profileId, product, page) =>
      readCampaigns(call, token, profileId, product, page),
    adGroups: (token, profileId, product, page) =>
      readAdGroups(call, token, profileId, product, page),
    targets: (token, profileId, product, page) =>
      readTargets(call, token, profileId, product, page),
    requestReport: (token, input) => askForReport(call, token, input),
    reportState: (token, reportId) => readReportState(call, token, reportId),
    readReportPart: (url, dataset) => readPart(options.http, url, dataset),
    ...createLookups(edit),
    ...createEdits(edit),

    async profiles(token) {
      const res = await options.http.request('amazon_ads', {
        url: new URL(PATHS.profiles, api),
        headers: {
          authorization: `Bearer ${token.token.reveal()}`,
          [CLIENT_ID_HEADER.classic]: options.clientId.reveal(),
        },
      });
      return ProfilesV1.parse(await readJson('amazon_ads', res)).map((p) => ({
        profileId: String(p.profileId),
        countryCode: p.countryCode,
      }));
    },
  };
}
