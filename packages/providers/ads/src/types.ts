/*
 * What OmniBridge reads from Amazon Ads (T-1901: ADS-2 to ADS-4, ADR-116 9). Every method that
 * calls Amazon makes exactly one HTTP request, so the caller counts and paces each one; a list is
 * read page by page. Amazon's names never leave this package: they are all in names.ts.
 */
import type { AccessToken, AdsAdapter, Page, TokenGrant } from '@omnibridge/provider-kit';

export type AdProduct = 'sponsored_products' | 'sponsored_brands' | 'sponsored_display';
export const AD_PRODUCTS = ['sponsored_products', 'sponsored_brands', 'sponsored_display'] as const;
export type AdsState = 'enabled' | 'paused' | 'archived';

/** A UK profile; others are dropped by the parser. */
export interface AdsUkProfile {
  readonly profileId: string;
  readonly name: string | null;
  /** The seller (merchant) ID; null for a vendor or when Amazon gives none. */
  readonly sellerId: string | null;
}

/** An advertiser account, as reports name it, with the profiles Amazon ties to it. */
export interface AdsAdvertiserAccount {
  readonly advertiserAccountId: string;
  readonly profileIds: readonly string[];
}

export interface AdsCampaignInfo {
  readonly id: string;
  readonly name: string;
  readonly adProduct: AdProduct;
  /** Sponsored Products only. */
  readonly targeting: 'auto' | 'manual' | null;
  readonly state: AdsState;
  /** Null when Amazon gives none, or one that is not in pounds. */
  readonly budget: { readonly period: 'daily' | 'lifetime'; readonly pence: number } | null;
  /** London days. */
  readonly startDate: string | null;
  readonly endDate: string | null;
  readonly bidStrategy: 'down_only' | 'up_and_down' | 'fixed' | 'rule_based' | null;
}

export interface AdsAdGroupInfo {
  readonly id: string;
  readonly campaignId: string;
  readonly name: string;
  readonly state: AdsState;
  readonly defaultBidPence: number | null;
}

export type AdsMatchType = 'exact' | 'phrase' | 'broad';
export type AdsTargetKind = 'keyword' | 'product' | 'category' | 'auto' | 'other';

export interface AdsTargetInfo {
  readonly id: string;
  /** Null when Amazon names only the ad group: the campaign is the ad group's. */
  readonly campaignId: string | null;
  /** Null: at campaign level. */
  readonly adGroupId: string | null;
  readonly negative: boolean;
  readonly kind: AdsTargetKind;
  /** The keyword, ASIN or category; for `auto` Amazon's group code in small letters. */
  readonly text: string;
  /** Keywords only. */
  readonly matchType: AdsMatchType | null;
  readonly state: AdsState;
  /** Null: it uses the ad group's default bid. */
  readonly bidPence: number | null;
}

export type AdsDataset = 'campaigns' | 'targets' | 'search_terms' | 'products';
export const ADS_DATASETS = ['campaigns', 'products', 'targets', 'search_terms'] as const;

export interface AdsFigures {
  readonly impressions: number;
  readonly clicks: number;
  readonly spendPence: number;
  readonly orders: number;
  readonly units: number;
  readonly salesPence: number;
}

/** One line of a daily report. A field the dataset does not have is null. */
export interface AdsReportRow extends AdsFigures {
  /** YYYY-MM-DD. */
  readonly day: string;
  readonly campaignId: string;
  readonly adGroupId: string | null;
  readonly targetId: string | null;
  /** The keyword or target's own words, as the report gives them. */
  readonly targetText: string | null;
  readonly matchType: AdsMatchType | null;
  readonly searchTerm: string | null;
  readonly asin: string | null;
  readonly sellerSku: string | null;
}

export type AdsReportState =
  | { readonly state: 'waiting' }
  /** `retry`: Amazon failed. `too_large`: ask again for fewer days. */
  | { readonly state: 'failed'; readonly why: 'retry' | 'too_large' }
  /** `parts`: links that end soon, and their size. None: no rows. */
  | {
      readonly state: 'ready';
      readonly parts: readonly { readonly url: string; readonly bytes: number | null }[];
    };

/** Codes of a ProviderRejected from `requestReport` or `reportState` that mean something here. */
export const ADS_REPORT_REFUSALS = {
  /** The days are older than Amazon keeps (400025). */
  tooFarBack: 'ads_too_far_back',
  /** Amazon refuses this advertiser account's reports (403, 400026): not the sign-in's fault. */
  noAccess: 'ads_no_access',
  /** Amazon does not know the report any more (404, 404001). */
  unknownReport: 'ads_unknown_report',
  /** A figure was left blank for want of a right (NO_PERMISSION): never stored as 0. */
  blanked: 'ads_blanked',
} as const;

export interface AmazonAdsAdapter extends AdsAdapter {
  /** ADS-2: the code from Amazon's consent page, once. The redirect must be the same one. */
  exchangeCode(code: string, redirectUri: string): Promise<TokenGrant>;
  /** The UK profiles this sign-in may edit, or only view. */
  profilesFor(token: AccessToken, access: 'edit' | 'view'): Promise<readonly AdsUkProfile[]>;
  advertiserAccounts(token: AccessToken, page?: string): Promise<Page<AdsAdvertiserAccount>>;
  campaigns(
    token: AccessToken,
    profileId: string,
    product: AdProduct,
    page?: string,
  ): Promise<Page<AdsCampaignInfo>>;
  adGroups(
    token: AccessToken,
    profileId: string,
    product: AdProduct,
    page?: string,
  ): Promise<Page<AdsAdGroupInfo>>;
  /** Targets and negatives of one kind of campaign, campaign-level ones too. */
  targets(
    token: AccessToken,
    profileId: string,
    product: AdProduct,
    page?: string,
  ): Promise<Page<AdsTargetInfo>>;
  /** ADS-4: asks for one daily report, both days included, at most 120 days. Answers its ID. */
  requestReport(
    token: AccessToken,
    input: {
      readonly advertiserAccountId: string;
      readonly dataset: AdsDataset;
      readonly from: string;
      readonly to: string;
    },
  ): Promise<string>;
  reportState(token: AccessToken, reportId: string): Promise<AdsReportState>;
  /**
   * Reads one part from its link: no token is sent there. Rows not in pounds are dropped and
   * counted. Throws ProviderParserError for a file it cannot read whole; nothing is guessed.
   */
  readReportPart(
    url: string,
    dataset: AdsDataset,
  ): Promise<{ readonly rows: readonly AdsReportRow[]; readonly otherCurrency: number }>;
}
