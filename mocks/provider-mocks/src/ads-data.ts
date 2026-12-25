import { MOCK_LISTINGS } from './scenarios.ts';

/*
 * The synthetic Amazon Ads account (T-1901): its IDs, and the figures of its daily reports. The
 * figures depend on the day only, so a test can work out the same sums as the mock serves.
 */

/** The UK profile every account has; it comes first in the list. */
export const ADS_UK_PROFILE = '1234567890';
/** Only for an account whose key contains `many-profiles`. */
export const ADS_GERMAN_PROFILE = '1234567891';
export const ADS_SECOND_UK_PROFILE = '1234567890123456';

export const ADS_ADVERTISER_ACCOUNT = 'amzn1.ads-account.g.mockshopone';
export const ADS_SECOND_ADVERTISER_ACCOUNT = 'amzn1.ads-account.g.mockshoptwo';

export const ADS_CAMPAIGNS = {
  /** Sponsored Products, automatic. */
  auto: '300000000000001',
  /** Sponsored Products with keywords, a product target and negatives. */
  manual: '300000000000002',
  /** Sponsored Brands: 18 digits, more than a JavaScript number holds. */
  brandDaily: '500000000000000003',
  /** Sponsored Brands with a budget for the whole campaign, not per day. */
  brandLifetime: '500000000000000004',
  /** Sponsored Display; its budget does not say per what time. */
  display: '300000000000005',
  /** Sponsored Products, archived: figures up to ADS_ARCHIVED_LAST_DAY only. */
  archived: '300000000000006',
  /** Sponsored Products, paused, a name of 128 characters, no ad group and no figures. */
  longName: '300000000000007',
  /** In EUR, in the reports only: no UK profile lists it. */
  foreign: '300000000000099',
} as const;
export type AdsCampaignKey = keyof typeof ADS_CAMPAIGNS;

export const ADS_CAMPAIGN_NAMES: Readonly<Record<AdsCampaignKey, string>> = {
  auto: 'Mock bowls - auto',
  manual: 'Mock bowls - manual',
  brandDaily: 'Mock brand - daily',
  brandLifetime: 'Mock brand - lifetime',
  display: 'Mock display',
  archived: 'Mock archived',
  longName: 'Mock campaign with the longest name '.padEnd(128, 'x'),
  foreign: 'Mock Schalen - DE',
};

export const ADS_ARCHIVED_LAST_DAY = '2026-11-30';

/** A SKU that is advertised but is in no listing. */
export const ADS_SKU_WITHOUT_LISTING = 'MOCK-NO-LISTING';

/** The SKU and ASIN of a mock listing, as the listings report gives them. */
const listed = (index: 0 | 1 | 2 | 3) => {
  const l = MOCK_LISTINGS[index];
  return { sku: l.sku, asin: `B0${l.id}` };
};

/** What is advertised, per ad. `share`: percent of the campaign's clicks and spend. */
interface AdLine {
  readonly id: string;
  /** Null: Sponsored Brands reports name no SKU. */
  readonly sku: string | null;
  readonly asin: string;
  readonly share: number;
}
interface TargetLine {
  readonly id: string;
  readonly text: string;
  readonly match: string;
  /** Clicks on a quiet day, and the price of one in pence. */
  readonly clicks: number;
  readonly cpc: number;
  /** What shoppers typed; none where Amazon reports no search terms (Sponsored Display). */
  readonly terms: readonly string[];
}
interface FigureCampaign {
  readonly key: AdsCampaignKey;
  readonly adGroupId: string;
  readonly currency: 'GBP' | 'EUR';
  /** Pence for one unit sold. */
  readonly price: number;
  readonly unitsPerOrder: number;
  readonly lastDay?: string;
  readonly ads: readonly AdLine[];
  readonly targets: readonly TargetLine[];
}

const AUTO = 'TARGETING_EXPRESSION_PREDEFINED';
const EXPRESSION = 'TARGETING_EXPRESSION';

/** The campaigns that have figures. ads-campaigns.ts builds its ads and targets on the same IDs. */
export const FIGURE_CAMPAIGNS: readonly FigureCampaign[] = [
  {
    key: 'auto',
    adGroupId: '400000000000001',
    currency: 'GBP',
    price: 1200,
    unitsPerOrder: 1,
    ads: [
      { id: '700000000000001', ...listed(0), share: 50 },
      { id: '700000000000002', ...listed(1), share: 30 },
      { id: '700000000000003', sku: ADS_SKU_WITHOUT_LISTING, asin: 'B0MOCKNOL1', share: 15 },
    ],
    targets: [
      {
        id: '600000000000001',
        text: 'close-match',
        match: AUTO,
        clicks: 6,
        cpc: 31,
        terms: ['mock bamboo bowl', 'bamboo bowl set'],
      },
      {
        id: '600000000000002',
        text: 'loose-match',
        match: AUTO,
        clicks: 3,
        cpc: 24,
        terms: ['café bowl, "large" 20cm', 'salad bowl'],
      },
      { id: '600000000000003', text: 'substitutes', match: AUTO, clicks: 2, cpc: 19, terms: [] },
      { id: '600000000000004', text: 'complements', match: AUTO, clicks: 1, cpc: 17, terms: [] },
    ],
  },
  {
    key: 'manual',
    adGroupId: '400000000000002',
    currency: 'GBP',
    price: 999,
    unitsPerOrder: 2,
    ads: [
      { id: '700000000000004', ...listed(0), share: 45 },
      { id: '700000000000005', ...listed(2), share: 35 },
      { id: '700000000000006', ...listed(3), share: 20 },
    ],
    targets: [
      {
        id: '600000000000005',
        text: 'mock bamboo bowl',
        match: 'EXACT',
        clicks: 8,
        cpc: 40,
        terms: ['mock bamboo bowl'],
      },
      {
        id: '600000000000006',
        text: 'mock bamboo bowl',
        match: 'PHRASE',
        clicks: 5,
        cpc: 33,
        terms: ['large mock bamboo bowl', 'mock bamboo bowl with lid'],
      },
      {
        id: '600000000000007',
        text: 'mock bamboo bowl',
        match: 'BROAD',
        clicks: 4,
        cpc: 27,
        terms: ['bowl bamboo', 'mock bamboo bowl'],
      },
      {
        id: '600000000000008',
        text: 'asin="B0MOCKRIV1"',
        match: EXPRESSION,
        clicks: 2,
        cpc: 22,
        terms: ['b0mockriv1'],
      },
    ],
  },
  {
    key: 'brandDaily',
    adGroupId: '500000000000000013',
    currency: 'GBP',
    price: 1500,
    unitsPerOrder: 1,
    ads: [{ id: '500000000000000033', sku: null, asin: listed(1).asin, share: 80 }],
    targets: [
      {
        id: '500000000000000023',
        text: 'mock kitchenware',
        match: 'BROAD',
        clicks: 5,
        cpc: 55,
        terms: ['mock kitchenware', 'kitchenware sale'],
      },
    ],
  },
  {
    key: 'brandLifetime',
    adGroupId: '500000000000000014',
    currency: 'GBP',
    price: 1500,
    unitsPerOrder: 1,
    ads: [],
    targets: [
      {
        id: '500000000000000024',
        text: 'mock gifts',
        match: 'PHRASE',
        clicks: 2,
        cpc: 61,
        terms: ['mock gifts for home'],
      },
    ],
  },
  {
    key: 'display',
    adGroupId: '400000000000005',
    currency: 'GBP',
    price: 850,
    unitsPerOrder: 1,
    ads: [{ id: '700000000000007', ...listed(1), share: 100 }],
    targets: [
      {
        id: '600000000000009',
        text: `asin="${listed(0).asin}"`,
        match: EXPRESSION,
        clicks: 1,
        cpc: 29,
        terms: [],
      },
    ],
  },
  {
    key: 'archived',
    adGroupId: '400000000000006',
    currency: 'GBP',
    price: 700,
    unitsPerOrder: 1,
    lastDay: ADS_ARCHIVED_LAST_DAY,
    ads: [{ id: '700000000000008', ...listed(1), share: 100 }],
    targets: [
      {
        id: '600000000000010',
        text: 'mock bamboo spoon',
        match: 'EXACT',
        clicks: 3,
        cpc: 21,
        terms: ['mock bamboo spoon'],
      },
    ],
  },
  {
    key: 'foreign',
    adGroupId: '400000000000099',
    currency: 'EUR',
    price: 1100,
    unitsPerOrder: 1,
    ads: [{ id: '700000000000099', ...listed(0), share: 90 }],
    targets: [
      {
        id: '600000000000099',
        text: 'mock schale',
        match: 'EXACT',
        clicks: 7,
        cpc: 35,
        terms: ['mock schale bambus'],
      },
    ],
  },
];

export const ADS_REPORT_DATASETS = ['campaigns', 'targets', 'search_terms', 'products'] as const;
export type AdsReportDataset = (typeof ADS_REPORT_DATASETS)[number];
/** One line of a report file: flat keys, IDs as text, money as a number with two decimals. */
export type AdsReportLine = Record<string, string | number | null>;

/** Whole numbers; money in pence, so no sum is ever a float (invariant 9). */
export interface AdsReportTotals {
  impressions: number;
  clicks: number;
  spendPence: number;
  orders: number;
  units: number;
  salesPence: number;
}

const DAY_MS = 86_400_000;
const percent = (n: number, share: number) => Math.floor((n * share) / 100);

/** A target's figures on a day (a count of days since 1970). Every sixth day it has no click. */
function targetFigures(c: FigureCampaign, index: number, day: number): AdsReportTotals {
  const t = c.targets[index];
  const n = day + index;
  const clicks = t === undefined || n % 6 === 0 ? 0 : t.clicks + (n % 5);
  const orders = clicks >= 4 && n % 3 === 0 ? 1 + (n % 2) : 0;
  const units = orders * c.unitsPerOrder;
  return {
    impressions: clicks * 45 + 100 + index * 7 + (day % 9),
    clicks,
    spendPence: clicks * (t?.cpc ?? 0),
    orders,
    units,
    salesPence: units * c.price,
  };
}

/** Part of some figures: `share` percent of the traffic, and so many of the orders. */
const part = (
  c: FigureCampaign,
  f: AdsReportTotals,
  share: number,
  orders: number,
): AdsReportTotals => ({
  impressions: percent(f.impressions, share),
  clicks: percent(f.clicks, share),
  spendPence: percent(f.spendPence, share),
  orders,
  units: orders * c.unitsPerOrder,
  salesPence: orders * c.unitsPerOrder * c.price,
});

function sum(all: readonly AdsReportTotals[]): AdsReportTotals {
  const total = { impressions: 0, clicks: 0, spendPence: 0, orders: 0, units: 0, salesPence: 0 };
  for (const f of all) {
    total.impressions += f.impressions;
    total.clicks += f.clicks;
    total.spendPence += f.spendPence;
    total.orders += f.orders;
    total.units += f.units;
    total.salesPence += f.salesPence;
  }
  return total;
}

const metrics = (c: FigureCampaign, f: AdsReportTotals): AdsReportLine => ({
  'budgetCurrency.value': c.currency,
  'metric.impressions': f.impressions,
  'metric.clicks': f.clicks,
  'metric.totalCost': f.spendPence / 100,
  'metric.purchases': f.orders,
  'metric.sales': f.salesPence / 100,
  'metric.unitsSold': f.units,
});

function campaignDay(
  dataset: AdsReportDataset,
  c: FigureCampaign,
  date: string,
  day: number,
): AdsReportLine[] {
  const perTarget = c.targets.map((_, i) => targetFigures(c, i, day));
  const base = { 'date.value': date, 'campaign.id': ADS_CAMPAIGNS[c.key] };
  if (dataset === 'campaigns') return [{ ...base, ...metrics(c, sum(perTarget)) }];
  const grouped = { ...base, 'adGroup.id': c.adGroupId };
  if (dataset === 'products') {
    const whole = sum(perTarget);
    // Amazon cannot tie every order to a product: every fourth day one is left out.
    const known = Math.max(0, whole.orders - (day % 4 === 0 ? 1 : 0));
    return c.ads.map((ad, i) => ({
      ...grouped,
      'ad.id': ad.id,
      'advertisedProduct.id': ad.asin,
      'advertisedProductMarketplace.value': c.currency === 'EUR' ? 'DE' : 'GB',
      'advertisedProductSku.value': ad.sku,
      // The orders are dealt out one by one.
      ...metrics(
        c,
        part(c, whole, ad.share, Math.floor((known + c.ads.length - 1 - i) / c.ads.length)),
      ),
    }));
  }
  return c.targets.flatMap((t, i) => {
    const figures = perTarget[i] ?? targetFigures(c, i, day);
    const target = {
      ...grouped,
      'adGroupTarget.id': t.id,
      'targeting.value': t.text,
      'targetingMatchType.value': t.match,
    };
    if (dataset === 'targets') return [{ ...target, ...metrics(c, figures) }];
    // A term is listed only when it was clicked, and rare terms not at all: the sum is lower.
    if (figures.clicks === 0) return [];
    return t.terms.map((term, k) => ({
      ...target,
      'searchTerm.value': term,
      ...metrics(
        c,
        part(c, figures, k === 0 ? 60 : 25, k === 0 ? Math.max(0, figures.orders - 1) : 0),
      ),
    }));
  });
}

/** Every line of a daily report, both days included. Pure: the same days give the same lines. */
export function adsReportRows(dataset: AdsReportDataset, from: string, to: string) {
  const rows: AdsReportLine[] = [];
  const last = Date.parse(to) / DAY_MS;
  for (let day = Date.parse(from) / DAY_MS; day <= last; day += 1) {
    const date = new Date(day * DAY_MS).toISOString().slice(0, 10);
    for (const c of FIGURE_CAMPAIGNS) {
      if (c.lastDay === undefined || date <= c.lastDay) {
        rows.push(...campaignDay(dataset, c, date, day));
      }
    }
  }
  return rows;
}

/** What a reader should have after a report: the sum in pounds, of one campaign or of all. */
export function adsReportTotals(
  dataset: AdsReportDataset,
  from: string,
  to: string,
  campaignId?: string,
): AdsReportTotals {
  const count = (v: string | number | null | undefined) => (typeof v === 'number' ? v : 0);
  const pence = (v: string | number | null | undefined) => Math.round(count(v) * 100);
  return sum(
    adsReportRows(dataset, from, to)
      .filter(
        (r) =>
          r['budgetCurrency.value'] === 'GBP' &&
          (campaignId === undefined || r['campaign.id'] === campaignId),
      )
      .map((r) => ({
        impressions: count(r['metric.impressions']),
        clicks: count(r['metric.clicks']),
        spendPence: pence(r['metric.totalCost']),
        orders: count(r['metric.purchases']),
        units: count(r['metric.unitsSold']),
        salesPence: pence(r['metric.sales']),
      })),
  );
}
