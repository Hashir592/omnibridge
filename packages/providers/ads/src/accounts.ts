/* ADS-2: the profiles and advertiser accounts behind a sign-in. */
import { defineParser, type AccessToken, type Page } from '@omnibridge/provider-kit';
import { z } from 'zod';
import { readAdsJson, type AdsClient } from './client.ts';
import { ACCOUNTS_PAGE, GBP, PATHS, SELLER_ACCOUNT, UK_COUNTRY_CODES } from './names.ts';
import type { AdsAdvertiserAccount, AdsUkProfile } from './types.ts';
import { AmazonId } from './values.ts';

/** Amazon marks no field as required, so only the ID is; a profile without a country is not UK. */
const UkProfilesV1 = defineParser(
  'amazon_ads',
  'uk_profiles',
  1,
  z.array(
    z.object({
      profileId: AmazonId,
      countryCode: z.string().nullish(),
      currencyCode: z.string().nullish(),
      accountInfo: z
        .object({
          id: z.string().nullish(),
          type: z.string().nullish(),
          name: z.string().nullish(),
        })
        .nullish(),
    }),
  ),
);

const AccountsV1 = defineParser(
  'amazon_ads',
  'advertiser_accounts',
  1,
  z.object({
    advertiserAccounts: z.array(
      z.object({
        advertiserAccountId: AmazonId,
        alternateIds: z.array(z.object({ profileId: AmazonId.nullish() })).nullish(),
      }),
    ),
    nextToken: z.string().nullish(),
  }),
);

export async function readUkProfiles(
  call: AdsClient,
  token: AccessToken,
  access: 'edit' | 'view',
): Promise<readonly AdsUkProfile[]> {
  const path = `${PATHS.profiles}?${new URLSearchParams({ accessLevel: access }).toString()}`;
  const res = await call(token, { family: 'classic', path });
  return UkProfilesV1.parse(await readAdsJson(res))
    .filter((p) => UK_COUNTRY_CODES.includes(p.countryCode ?? '') && p.currencyCode === GBP)
    .map((p) => ({
      profileId: p.profileId,
      name: p.accountInfo?.name ?? null,
      sellerId: p.accountInfo?.type === SELLER_ACCOUNT ? (p.accountInfo.id ?? null) : null,
    }));
}

/**
 * Global accounts only: Amazon ties no profile to the others, so they could not be matched. A page
 * can be empty and still have a next one.
 */
export async function readAdvertiserAccounts(
  call: AdsClient,
  token: AccessToken,
  page: string | undefined,
): Promise<Page<AdsAdvertiserAccount>> {
  const res = await call(token, {
    family: 'accounts',
    path: PATHS.advertiserAccounts,
    body: {
      isGlobalAccountFilter: { include: [true] },
      maxResults: ACCOUNTS_PAGE,
      ...(page === undefined ? {} : { nextToken: page }),
    },
  });
  const body = AccountsV1.parse(await readAdsJson(res));
  return {
    items: body.advertiserAccounts.map((a) => ({
      advertiserAccountId: a.advertiserAccountId,
      profileIds: (a.alternateIds ?? []).flatMap((id) => id.profileId ?? []),
    })),
    next: body.nextToken || undefined,
  };
}
