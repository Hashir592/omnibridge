import type { Raw } from './ads-account.ts';
import {
  ADS_CAMPAIGN_NAMES,
  ADS_CAMPAIGNS,
  ADS_SKU_WITHOUT_LISTING,
  FIGURE_CAMPAIGNS,
  type AdsCampaignKey,
} from './ads-data.ts';
import { MOCK_LISTINGS } from './scenarios.ts';

/** What one profile holds, as Amazon answers it. */
export interface AdsBook {
  readonly campaigns: Raw[];
  readonly adGroups: Raw[];
  readonly ads: Raw[];
  readonly targets: Raw[];
}

export const THEMES = [
  'KEYWORDS_CLOSE_MATCH',
  'KEYWORDS_LOOSE_MATCH',
  'PRODUCT_SUBSTITUTES',
  'PRODUCT_COMPLEMENTS',
] as const;

const SEEDED_AT = '2026-11-02T09:00:00.000Z';

/** The fields every object has. */
export const stamp = (at: string): Raw => ({
  marketplaceScope: 'SINGLE_MARKETPLACE',
  marketplaces: ['GB'],
  creationDateTime: at,
  lastUpdatedDateTime: at,
});

/** The ASIN Amazon finds for a SKU, or null when it knows no such product. */
export function asinOf(sku: string): string | null {
  if (sku === ADS_SKU_WITHOUT_LISTING) return 'B0MOCKNOL1';
  const found = MOCK_LISTINGS.find((l) => l.sku === sku);
  return found === undefined ? null : `B0${found.id}`;
}

export const keywordTarget = (keyword: string, matchType: string) => ({
  targetType: 'KEYWORD',
  targetDetails: { keywordTarget: { keyword, matchType } },
});
const productTarget = (asin: string) => ({
  targetType: 'PRODUCT',
  targetDetails: {
    productTarget: {
      matchType: 'PRODUCT_EXACT',
      productIdType: 'ASIN',
      product: { productId: asin },
    },
  },
});
export const themeTarget = (matchType: string) => ({
  targetType: 'THEME',
  targetDetails: { themeTarget: { matchType } },
});

const PRODUCT = {
  auto: 'SPONSORED_PRODUCTS',
  manual: 'SPONSORED_PRODUCTS',
  brandDaily: 'SPONSORED_BRANDS',
  brandLifetime: 'SPONSORED_BRANDS',
  display: 'SPONSORED_DISPLAY',
  archived: 'SPONSORED_PRODUCTS',
  longName: 'SPONSORED_PRODUCTS',
} as const;

function campaign(
  key: keyof typeof PRODUCT,
  state: string,
  pounds: number,
  /** Null: the budget does not say per what time. */
  period: 'DAILY' | 'LIFETIME' | null,
  more: Raw,
): Raw {
  return {
    adProduct: PRODUCT[key],
    campaignId: ADS_CAMPAIGNS[key],
    name: ADS_CAMPAIGN_NAMES[key],
    state,
    startDateTime: '2025-01-15T00:00:00Z',
    countries: ['GB'],
    ...stamp(SEEDED_AT),
    budgets: [
      {
        budgetType: 'MONETARY',
        ...(period === null ? {} : { recurrenceTimePeriod: period }),
        budgetValue: {
          monetaryBudgetValue: { monetaryBudget: { value: pounds, currencyCode: 'GBP' } },
        },
      },
    ],
    status:
      state === 'ENABLED'
        ? { deliveryStatus: 'DELIVERING' }
        : { deliveryStatus: 'NOT_DELIVERING', deliveryReasons: [`CAMPAIGN_${state}`] },
    ...more,
  };
}

const sponsored = (auto: boolean, bidStrategy: string): Raw => ({
  autoCreationSettings: { autoCreateTargets: auto },
  optimizations: { bidSettings: { bidStrategy } },
});

/** The bids in pounds of the seeded targets; one without a bid uses its ad group's default. */
const BIDS: Readonly<Record<string, number>> = {
  '600000000000001': 0.45,
  '600000000000002': 0.3,
  '600000000000005': 0.55,
  '600000000000006': 0.42,
  '600000000000008': 0.29,
  '600000000000009': 0.35,
  '600000000000010': 0.25,
  '500000000000000023': 0.8,
  '500000000000000024': 0.95,
};

/** What a seeded target aims at. The reports write the same thing in their own words. */
function details(key: AdsCampaignKey, index: number, text: string, match: string): Raw {
  if (key === 'auto') return themeTarget(THEMES[index] ?? THEMES[0]);
  const asin = /^asin="(.+)"$/.exec(text)?.[1];
  return asin === undefined ? keywordTarget(text, match) : productTarget(asin);
}

/** The UK profile at the start (ADS-3). The same IDs in every account, as Amazon allows. */
export function seedBook(): AdsBook {
  const book: AdsBook = {
    campaigns: [
      campaign('auto', 'ENABLED', 10, 'DAILY', sponsored(true, 'SALES_DOWN_ONLY')),
      campaign('manual', 'ENABLED', 15.5, 'DAILY', {
        ...sponsored(false, 'SALES_UP_AND_DOWN'),
        // Already 1 July in London.
        startDateTime: '2026-06-30T23:00:00Z',
      }),
      campaign('archived', 'ARCHIVED', 5, 'DAILY', {
        ...sponsored(false, 'MANUAL'),
        endDateTime: '2026-11-30T23:59:59Z',
      }),
      campaign('longName', 'PAUSED', 1, 'DAILY', sponsored(false, 'RULE_BASED')),
      campaign('brandDaily', 'ENABLED', 20, 'DAILY', {
        costType: 'CPC',
        isMultiAdGroupsEnabled: true,
      }),
      campaign('brandLifetime', 'ENABLED', 500, 'LIFETIME', {
        costType: 'CPC',
        isMultiAdGroupsEnabled: true,
        endDateTime: '2027-06-30T22:59:59Z',
      }),
      campaign('display', 'PAUSED', 12, null, { costType: 'CPC' }),
    ],
    adGroups: [],
    ads: [],
    targets: [],
  };
  for (const c of FIGURE_CAMPAIGNS) {
    if (c.key === 'foreign') continue;
    const adProduct = PRODUCT[c.key];
    const state = c.key === 'archived' ? 'ARCHIVED' : 'ENABLED';
    const parent = { campaignId: ADS_CAMPAIGNS[c.key], adGroupId: c.adGroupId };
    const common = { adProduct, ...parent, state, ...stamp(SEEDED_AT) };
    book.adGroups.push({
      ...common,
      name: `${ADS_CAMPAIGN_NAMES[c.key]} group`,
      // Sponsored Brands ad groups have no default bid.
      ...(adProduct === 'SPONSORED_BRANDS'
        ? {}
        : { bid: { defaultBid: 0.35, currencyCode: 'GBP' } }),
    });
    for (const ad of c.ads) {
      book.ads.push({
        ...common,
        adId: ad.id,
        adType: 'PRODUCT_AD',
        creative: productCreative(
          ad.sku === null
            ? { productIdType: 'ASIN', productId: ad.asin }
            : { productIdType: 'SKU', productId: ad.sku, ...resolved(ad.asin) },
        ),
      });
    }
    c.targets.forEach((t, i) => {
      const bid = BIDS[t.id];
      book.targets.push({
        ...common,
        targetId: t.id,
        targetLevel: 'AD_GROUP',
        negative: false,
        ...details(c.key, i, t.text, t.match),
        ...(bid === undefined ? {} : { bid: { bid, currencyCode: 'GBP' } }),
      });
    });
  }
  const negative = {
    adProduct: PRODUCT.manual,
    campaignId: ADS_CAMPAIGNS.manual,
    state: 'ENABLED',
    negative: true,
    ...stamp(SEEDED_AT),
  };
  book.targets.push(
    {
      ...negative,
      targetId: '600000000000021',
      adGroupId: '400000000000002',
      targetLevel: 'AD_GROUP',
      ...keywordTarget('free bowl', 'EXACT'),
      // Amazon answers a bid on a negative too; it means nothing.
      bid: { bid: 0.02, currencyCode: 'GBP' },
    },
    {
      ...negative,
      targetId: '600000000000022',
      targetLevel: 'CAMPAIGN',
      ...keywordTarget('second hand', 'PHRASE'),
    },
  );
  return book;
}

export const resolved = (asin: string): Raw => ({
  resolvedProductIdType: 'ASIN',
  resolvedProductId: asin,
});
export const productCreative = (advertisedProduct: Raw): Raw => ({
  productCreative: { productCreativeSettings: { advertisedProduct } },
});
