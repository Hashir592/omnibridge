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

/** A product ad of an ad group; `sku` is null when Amazon names it by something else. */
export interface AdsProductAdInfo {
  readonly id: string;
  readonly adGroupId: string;
  readonly sku: string | null;
  readonly state: AdsState;
}

/**
 * What became of one item of a write (AD-2). Amazon answers per item, so part of a batch may fail.
 * - `gone`: Amazon does not know it, or it or its parent is archived.
 * - `out_of_range`: a bid, budget or text that Amazon does not allow.
 * - `retry`: Amazon says to try this item again; it was not done.
 * - `unknown`: Amazon said nothing about it. It may have been done: look before sending it again.
 */
export type AdsWriteResult =
  | { readonly result: 'done'; readonly id: string }
  | {
      readonly result: 'exists' | 'gone' | 'out_of_range' | 'refused' | 'retry' | 'unknown';
    };

export interface AdsCampaignChange {
  readonly id: string;
  readonly state?: 'enabled' | 'paused';
  /** With the period the budget has now: Amazon wants the budget whole. */
  readonly budget?: { readonly period: 'daily' | 'lifetime'; readonly pence: number };
}
export interface AdsTargetChange {
  readonly id: string;
  readonly state?: 'enabled' | 'paused';
  readonly bidPence?: number;
}
/** A Sponsored Products campaign. It is always made paused (ADR-116 14). */
export interface AdsNewCampaign {
  readonly name: string;
  readonly targeting: 'auto' | 'manual';
  readonly dailyBudgetPence: number;
  /** A London day. */
  readonly startDate: string;
  readonly bidStrategy: 'down_only' | 'up_and_down' | 'fixed';
}
/** A keyword of an ad group, or a negative one of an ad group or a whole campaign. */
export type AdsNewKeyword = { readonly text: string } & (
  | {
      readonly negative: false;
      readonly adGroupId: string;
      readonly matchType: AdsMatchType;
      /** Null: the ad group's default bid. */
      readonly bidPence: number | null;
    }
  | {
      readonly negative: true;
      readonly level: 'ad_group' | 'campaign';
      /** The ad group's or the campaign's, as `level` says. */
      readonly parentId: string;
      readonly matchType: 'exact' | 'phrase';
    }
);

/** The most items of one write, by kind; a read by IDs takes at most ADS_READ_IDS of them. */
export const ADS_WRITE_MAX: Readonly<Record<AdProduct, number>> = {
  sponsored_products: 100,
  sponsored_brands: 10,
  sponsored_display: 100,
};
export const ADS_READ_IDS: Readonly<Record<AdProduct, number>> = {
  sponsored_products: 100,
  sponsored_brands: 10,
  sponsored_display: 100,
};

/**
 * Edits (AD-2). Each method is one HTTP request; a write answers one result per item, in the order
 * given. A write that ends in ProviderUnavailable or an answer nobody can read may have been done.
 * Only Sponsored Products has edits beyond a campaign's state and budget.
 */
export interface AmazonAdsWriter {
  /** By Amazon's IDs, or by its exact name; archived ones too. */
  findCampaigns(
    token: AccessToken,
    profileId: string,
    product: AdProduct,
    by: { readonly ids: readonly string[] } | { readonly name: string },
    page?: string,
  ): Promise<Page<AdsCampaignInfo>>;
  findAdGroups(
    token: AccessToken,
    profileId: string,
    by: { readonly ids: readonly string[] } | { readonly campaignId: string },
    page?: string,
  ): Promise<Page<AdsAdGroupInfo>>;
  /** By ID, or the keywords or negatives of these ad groups or campaigns. */
  findTargets(
    token: AccessToken,
    profileId: string,
    by:
      | { readonly ids: readonly string[] }
      | {
          readonly level: 'ad_group' | 'campaign';
          readonly parentIds: readonly string[];
          readonly negative: boolean;
        },
    page?: string,
  ): Promise<Page<AdsTargetInfo>>;
  findProductAds(
    token: AccessToken,
    profileId: string,
    adGroupId: string,
    page?: string,
  ): Promise<Page<AdsProductAdInfo>>;
  updateCampaigns(
    token: AccessToken,
    profileId: string,
    product: AdProduct,
    changes: readonly AdsCampaignChange[],
  ): Promise<readonly AdsWriteResult[]>;
  updateAdGroupBids(
    token: AccessToken,
    profileId: string,
    changes: readonly { readonly id: string; readonly defaultBidPence: number }[],
  ): Promise<readonly AdsWriteResult[]>;
  updateTargets(
    token: AccessToken,
    profileId: string,
    changes: readonly AdsTargetChange[],
  ): Promise<readonly AdsWriteResult[]>;
  createCampaign(
    token: AccessToken,
    profileId: string,
    campaign: AdsNewCampaign,
  ): Promise<AdsWriteResult>;
  createAdGroup(
    token: AccessToken,
    profileId: string,
    group: { readonly campaignId: string; readonly name: string; readonly defaultBidPence: number },
  ): Promise<AdsWriteResult>;
  createProductAds(
    token: AccessToken,
    profileId: string,
    adGroupId: string,
    skus: readonly string[],
  ): Promise<readonly AdsWriteResult[]>;
  createKeywords(
    token: AccessToken,
    profileId: string,
    keywords: readonly AdsNewKeyword[],
  ): Promise<readonly AdsWriteResult[]>;
}

export interface AmazonAdsAdapter extends AdsAdapter, AmazonAdsWriter {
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
