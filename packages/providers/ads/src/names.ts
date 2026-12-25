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
  advertiserAccounts: 'adsApi/v1/query/advertiserAccounts',
  campaigns: 'adsApi/v1/query/campaigns',
  adGroups: 'adsApi/v1/query/adGroups',
  targets: 'adsApi/v1/query/targets',
  ads: 'adsApi/v1/query/ads',
  updateCampaigns: 'adsApi/v1/update/campaigns',
  updateAdGroups: 'adsApi/v1/update/adGroups',
  updateTargets: 'adsApi/v1/update/targets',
  createCampaigns: 'adsApi/v1/create/campaigns',
  createAdGroups: 'adsApi/v1/create/adGroups',
  createTargets: 'adsApi/v1/create/targets',
  createAds: 'adsApi/v1/create/ads',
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
/** Ads are described for all ad products together, and there they can also be a draft. */
export const AD_STATES = [...STATES, 'DRAFT'] as const;
export const AD_STATE_OF: Readonly<Record<(typeof AD_STATES)[number], AdsState>> = {
  ...STATE_OF,
  DRAFT: 'paused',
};
/** The states an edit may set. Archiving is not one: it cannot be undone. */
export const STATE_NAMES = { enabled: 'ENABLED', paused: 'PAUSED' } as const;

/** The most one page may hold. */
export const ACCOUNTS_PAGE = 100;
export const PAGE_SIZE: Readonly<
  Record<'campaigns' | 'adGroups' | 'targets' | 'ads', Readonly<Record<AdProduct, number>>>
> = {
  campaigns: { sponsored_products: 1000, sponsored_brands: 100, sponsored_display: 100 },
  adGroups: { sponsored_products: 1000, sponsored_brands: 100, sponsored_display: 100 },
  targets: { sponsored_products: 1000, sponsored_brands: 5000, sponsored_display: 5000 },
  /** Verify live: known for all ad products together only. */
  ads: { sponsored_products: 1000, sponsored_brands: 1000, sponsored_display: 1000 },
};

type BudgetPeriod = NonNullable<AdsCampaignInfo['budget']>['period'];
export const BUDGET_PERIOD_NAMES = { daily: 'DAILY', lifetime: 'LIFETIME' } as const;
export const BUDGET_PERIODS: ReadonlyMap<string, BudgetPeriod> = new Map([
  [BUDGET_PERIOD_NAMES.daily, 'daily'],
  [BUDGET_PERIOD_NAMES.lifetime, 'lifetime'],
]);

type BidStrategy = NonNullable<AdsCampaignInfo['bidStrategy']>;
/** The ones a new campaign can have. */
export const BID_STRATEGY_NAMES = {
  down_only: 'SALES_DOWN_ONLY',
  up_and_down: 'SALES_UP_AND_DOWN',
  fixed: 'MANUAL',
} as const;
export const BID_STRATEGIES: ReadonlyMap<string, BidStrategy> = new Map([
  [BID_STRATEGY_NAMES.down_only, 'down_only'],
  [BID_STRATEGY_NAMES.up_and_down, 'up_and_down'],
  [BID_STRATEGY_NAMES.fixed, 'fixed'],
  ['RULE_BASED', 'rule_based'],
]);

/** THEME is what Amazon used to call an automatic target. Any other type is `other`. */
export const TARGET_KEYWORD = 'KEYWORD';
export const TARGET_KINDS: ReadonlyMap<string, AdsTargetKind> = new Map([
  [TARGET_KEYWORD, 'keyword'],
  ['PRODUCT', 'product'],
  ['PRODUCT_CATEGORY', 'category'],
  ['THEME', 'auto'],
]);
export const LEVEL_CAMPAIGN = 'CAMPAIGN';
export const LEVEL_AD_GROUP = 'AD_GROUP';

/** Negatives use the same words. A report also has words for targets that are not keywords. */
export const MATCH_TYPE_NAMES = { exact: 'EXACT', phrase: 'PHRASE', broad: 'BROAD' } as const;
export const MATCH_TYPES: ReadonlyMap<string, AdsMatchType> = new Map([
  [MATCH_TYPE_NAMES.exact, 'exact'],
  [MATCH_TYPE_NAMES.phrase, 'phrase'],
  [MATCH_TYPE_NAMES.broad, 'broad'],
]);

/* Edits (AD-2). */

/** Verify live: whether it minds capitals is not documented. */
export const EXACT_NAME = 'EXACT_MATCH';
export const BUDGET_TYPE = 'MONETARY';
export const ONE_MARKETPLACE = 'SINGLE_MARKETPLACE';
export const UK_MARKETPLACE = 'GB';
/** Verify live: no document shows a Sponsored Products ad; these follow from the descriptions. */
export const PRODUCT_AD = 'PRODUCT_AD';
export const PRODUCT_BY_SKU = 'SKU';

/** In an answer to a write: the key of one item's object, and the key of its ID in there. */
export const WRITTEN = {
  campaigns: { single: 'campaign', id: 'campaignId' },
  adGroups: { single: 'adGroup', id: 'adGroupId' },
  targets: { single: 'target', id: 'targetId' },
  ads: { single: 'ad', id: 'adId' },
} as const;

/**
 * What the code of a refused item means, the most telling meaning first; any other code is a plain
 * refusal. Verify live: which code a repeated campaign name gets is not documented, nor what
 * exactly FIELD_VALUE_NOT_FOUND did not find.
 */
export const ITEM_CODES = {
  exists: ['FIELD_VALUE_NOT_UNIQUE', 'DUPLICATE_FIELD_VALUE_FOUND', 'DUPLICATE_RESOURCE_ID_FOUND'],
  gone: [
    'NOT_FOUND',
    'RESOURCE_ID_NOT_FOUND',
    'FIELD_VALUE_NOT_FOUND',
    'ARCHIVED_PARENT_CANNOT_CREATE',
    'ARCHIVED_PARENT_CANNOT_EDIT',
    'ARCHIVED_RESOURCE_CANNOT_EDIT',
    'RESOURCE_IS_IN_TERMINAL_STATE',
  ],
  out_of_range: [
    'FIELD_VALUE_IS_ABOVE_MAXIMUM_LIMIT',
    'FIELD_VALUE_IS_BELOW_MINIMUM_LIMIT',
    'FIELD_VALUE_IS_OUT_OF_RANGE',
    'FIELD_SIZE_IS_ABOVE_MAXIMUM_LIMIT',
    'FIELD_SIZE_IS_BELOW_MINIMUM_LIMIT',
    'FIELD_SIZE_IS_OUT_OF_RANGE',
    'FIELD_VALUE_CONTAINS_INVALID_CHARACTERS',
    'FIELD_VALUE_CONTAINS_BLOCKLISTED_WORDS',
  ],
  retry: ['CONFLICT', 'INTERNAL_ERROR', 'TOO_MANY_REQUESTS'],
} as const;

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
