/*
 * Every name of Amazon's that this package uses, in one place (ADR-116 9): when a real account
 * shows that Amazon's documents were wrong, this is the file to correct. "Verify live" marks a
 * name or value its documents disagree on or leave out.
 */
import type { AdProduct, AdsCampaignInfo, AdsMatchType, AdsState, AdsTargetKind } from './types.ts';

/** ADS-2: what the consent page is asked for. One guide names an older scope; the rest use this. */
export const ADS_CONSENT = {
  scope: 'advertising::campaign_management',
  response_type: 'code',
} as const;

/** Paths under the API host, and the token path under the sign-in host. */
export const PATHS = {
  token: 'auth/o2/token',
  profiles: 'v2/profiles',
  /** The old Sponsored Products write, until T-1902 replaces it. */
  spCampaigns: 'sp/campaigns',
  advertiserAccounts: 'adsApi/v1/query/advertiserAccounts',
  campaigns: 'adsApi/v1/query/campaigns',
  adGroups: 'adsApi/v1/query/adGroups',
  targets: 'adsApi/v1/query/targets',
  createReport: 'adsApi/v1/create/reports',
  retrieveReport: 'adsApi/v1/retrieve/reports',
} as const;

const CLASSIC_CLIENT_ID = 'amazon-advertising-api-clientid';
const V1_CLIENT_ID = 'amazon-ads-clientid';
/**
 * The header that names our app, per family of calls. Verify live: every v1 specification says
 * `Amazon-Ads-ClientId`, while the report guides send the classic name to the same paths.
 */
export const CLIENT_ID_HEADER = {
  classic: CLASSIC_CLIENT_ID,
  accounts: V1_CLIENT_ID,
  campaigns: V1_CLIENT_ID,
  /** Verify live: one guide also wants an account header here; the specification has none. */
  reports: V1_CLIENT_ID,
} as const;
export type AdsApiFamily = keyof typeof CLIENT_ID_HEADER;

/** The profile a call is about. The account header is not used: it refuses to list (18 Nov 2026). */
export const PROFILE_HEADER = 'amazon-advertising-api-scope';

export const SP_CAMPAIGN_TYPE = 'application/vnd.spCampaign.v3+json';

/** Profiles say UK where the v1 APIs say GB. Both are accepted, as only a live answer is proof. */
export const UK_COUNTRY_CODES: readonly string[] = ['UK', 'GB'];
export const GBP = 'GBP';
export const SELLER_ACCOUNT = 'seller';

export const AD_PRODUCT_NAMES: Readonly<Record<AdProduct, string>> = {
  sponsored_products: 'SPONSORED_PRODUCTS',
  sponsored_brands: 'SPONSORED_BRANDS',
  sponsored_display: 'SPONSORED_DISPLAY',
};

/** All three are always sent: which ones Amazon answers with by itself is not documented. */
export const STATES = ['ENABLED', 'PAUSED', 'ARCHIVED'] as const;
export const STATE_OF: Readonly<Record<(typeof STATES)[number], AdsState>> = {
  ENABLED: 'enabled',
  PAUSED: 'paused',
  ARCHIVED: 'archived',
};

/** The most one page may hold. */
export const ACCOUNTS_PAGE = 100;
export const PAGE_SIZE: Readonly<
  Record<'campaigns' | 'adGroups' | 'targets', Readonly<Record<AdProduct, number>>>
> = {
  campaigns: { sponsored_products: 1000, sponsored_brands: 100, sponsored_display: 100 },
  adGroups: { sponsored_products: 1000, sponsored_brands: 100, sponsored_display: 100 },
  targets: { sponsored_products: 1000, sponsored_brands: 5000, sponsored_display: 5000 },
};

type BudgetPeriod = NonNullable<AdsCampaignInfo['budget']>['period'];
export const BUDGET_PERIODS: ReadonlyMap<string, BudgetPeriod> = new Map([
  ['DAILY', 'daily'],
  ['LIFETIME', 'lifetime'],
]);

type BidStrategy = NonNullable<AdsCampaignInfo['bidStrategy']>;
export const BID_STRATEGIES: ReadonlyMap<string, BidStrategy> = new Map([
  ['SALES_DOWN_ONLY', 'down_only'],
  ['SALES_UP_AND_DOWN', 'up_and_down'],
  ['MANUAL', 'fixed'],
  ['RULE_BASED', 'rule_based'],
]);

/** THEME is what Amazon used to call an automatic target. Any other type is `other`. */
export const TARGET_KINDS: ReadonlyMap<string, AdsTargetKind> = new Map([
  ['KEYWORD', 'keyword'],
  ['PRODUCT', 'product'],
  ['PRODUCT_CATEGORY', 'category'],
  ['THEME', 'auto'],
]);
export const LEVEL_CAMPAIGN = 'CAMPAIGN';
export const LEVEL_AD_GROUP = 'AD_GROUP';

/** Negatives use the same words. A report also has words for targets that are not keywords. */
export const MATCH_TYPES: ReadonlyMap<string, AdsMatchType> = new Map([
  ['EXACT', 'exact'],
  ['PHRASE', 'phrase'],
  ['BROAD', 'broad'],
]);

/* Reports (ADS-4). */

export const REPORT_FORMAT = 'GZIP_JSON';
/** Always sent: which one Amazon uses by itself is not documented. */
export const ENUM_FORMAT = 'CANONICAL_NAME';
export const REPORT_STATUSES = ['PENDING', 'PROCESSING', 'COMPLETED', 'FAILED'] as const;
/** The failure code of a report too large to make; 001 is Amazon's own fault. */
export const FAILURE_TOO_LARGE = '002';
export const NO_PERMISSION = 'NO_PERMISSION';

/** Verify live: the specification gives words as error codes, the guides give numbers. */
export const REPORT_CODES = {
  tooFarBack: ['400025'],
  noAccess: ['400026', 'FORBIDDEN'],
  unknownReport: ['404001', 'NOT_FOUND'],
  tooLarge: ['CONTENT_TOO_LARGE'],
  rateLimited: ['TOO_MANY_REQUESTS'],
  signIn: ['UNAUTHORIZED'],
  internal: ['500100', 'INTERNAL_ERROR'],
} as const;

/**
 * Report fields; the file uses the same names as its keys. Verify live: the pages of the fields
 * and the migration examples disagree on the names marked (1); (2) is named in examples only.
 */
export const FIELD = {
  day: 'date.value',
  campaignId: 'campaign.id',
  /** (2) */
  adGroupId: 'adGroup.id',
  /** (1) The example says `target.value`. */
  targetId: 'adGroupTarget.id',
  /** (1) Its page gives no ad product it works for. */
  targetText: 'targeting.value',
  /** (1) The example says `target.matchType`; its page gives no ad product either. */
  matchType: 'targetingMatchType.value',
  searchTerm: 'searchTerm.value',
  /** (2) */
  adId: 'ad.id',
  asin: 'advertisedProduct.id',
  /** Asked for only because the ASIN needs it. */
  asinMarketplace: 'advertisedProductMarketplace.value',
  /** (1) The example says `advertisedProduct.sku`. */
  sellerSku: 'advertisedProductSku.value',
  /** (1) The example says `campaign.currencyCode`. Spend and sales need it. */
  currency: 'budgetCurrency.value',
  impressions: 'metric.impressions',
  clicks: 'metric.clicks',
  spend: 'metric.totalCost',
  orders: 'metric.purchases',
  sales: 'metric.sales',
  units: 'metric.unitsSold',
} as const;

const FIGURES = [
  FIELD.impressions,
  FIELD.clicks,
  FIELD.spend,
  FIELD.orders,
  FIELD.sales,
  FIELD.units,
] as const;
const TARGET_FIELDS = [FIELD.adGroupId, FIELD.targetId, FIELD.targetText, FIELD.matchType] as const;

/** What each daily report asks for. The ad product is not asked: no document names its field. */
export const REPORT_FIELDS = {
  campaigns: [FIELD.day, FIELD.campaignId, FIELD.currency, ...FIGURES],
  targets: [FIELD.day, FIELD.campaignId, ...TARGET_FIELDS, FIELD.currency, ...FIGURES],
  search_terms: [
    FIELD.day,
    FIELD.campaignId,
    ...TARGET_FIELDS,
    FIELD.searchTerm,
    FIELD.currency,
    ...FIGURES,
  ],
  products: [
    FIELD.day,
    FIELD.campaignId,
    FIELD.adGroupId,
    FIELD.adId,
    FIELD.asin,
    FIELD.asinMarketplace,
    FIELD.sellerSku,
    FIELD.currency,
    ...FIGURES,
  ],
} as const;

/** Fields a report is worthless without: a figure, or what says which line it is. */
export const NEEDED_FIELDS: ReadonlySet<string> = new Set([
  ...FIGURES,
  FIELD.day,
  FIELD.campaignId,
  FIELD.adGroupId,
  FIELD.targetId,
  FIELD.searchTerm,
  FIELD.asin,
  FIELD.sellerSku,
  FIELD.currency,
]);
