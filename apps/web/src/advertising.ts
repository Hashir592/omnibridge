import { pageOffset, pageResult } from '@omnibridge/contract';
import type { advertisingRoutes } from '@omnibridge/contract';
import {
  addDays,
  ApiError,
  comparedRange,
  londonDate,
  type AdsMetrics,
  type DayRange,
  type ProfitCompare,
} from '@omnibridge/core';
import type {
  AdsCampaignRow,
  AdsFigureRepository,
  AdsFigures,
  AdsFreshness,
  AdsList,
  AdsPoint,
  AdsSort,
  FinanceActor,
  StoredAdsSettings,
} from '@omnibridge/db';
import type { Handlers } from './contract.ts';
import { given, refused } from './finance.ts';

/*
 * M19 Amazon Ads (ADR-116). The figures and the settings (T-1901); T-1902 and T-1903 bring the rest.
 * Company scope is row-level security, as in Finance; a day is a London day.
 */

export interface AdvertisingOptions {
  figures: AdsFigureRepository;
  now?: () => Date;
}

const notFound = () => Promise.reject(new ApiError({ status: 404, code: 'not_found' }));

export const freshness = (f: AdsFreshness) => ({
  last_read_at: f.lastReadAt?.toISOString() ?? null,
  from: f.from,
  to: f.to,
  provisional_from: f.provisionalFrom,
  history: f.history,
  late: f.late,
});

const metrics = (m: AdsMetrics) => ({
  impressions: m.impressions,
  clicks: m.clicks,
  spend_pence: Number(m.spend),
  sales_pence: Number(m.sales),
  orders: m.orders,
  units: m.units,
  acos_bp: m.acosBp,
  roas_hundredths: m.roasHundredths,
  ctr_bp: m.ctrBp,
  cpc_pence: m.cpc === null ? null : Number(m.cpc),
});
const figuresOf = (f: AdsFigures) => ({
  metrics: metrics(f.metrics),
  before: metrics(f.before),
  provisional: f.provisional,
});
const point = (p: AdsPoint) => ({ day: p.day, metrics: metrics(p.metrics) });
const waiting = (r: { waitingChanges: number; lastChangeFailed: boolean }) => ({
  waiting_changes: r.waitingChanges,
  last_change_failed: r.lastChangeFailed,
});

const campaign = (c: AdsCampaignRow) => ({
  id: c.id,
  profile_id: c.profileId,
  company_id: c.companyId,
  amazon_campaign_id: c.amazonCampaignId,
  name: c.name,
  ad_product: c.adProduct,
  targeting: c.targeting,
  state: c.state,
  budget: c.budget && { period: c.budget.period, amount_pence: Number(c.budget.amount) },
  ...waiting(c),
});
const parents = (r: {
  campaign: { id: string; name: string };
  adGroup: { id: string; name: string } | null;
}) => ({ campaign: r.campaign, ad_group: r.adGroup });

const settings = (s: StoredAdsSettings) => ({
  negative_min_spend_pence: Number(s.negativeMinSpend),
  negative_days: s.negativeDays,
  provisional_days: s.provisionalDays,
  rule_wait_days: s.ruleWaitDays,
  rule_max_changes: s.ruleMaxChanges,
  version: s.version,
});

interface PlaceQuery {
  company_id?: string | undefined;
  profile_id?: string | undefined;
  campaign_id?: string | undefined;
  ad_group_id?: string | undefined;
}
interface PeriodQuery extends PlaceQuery {
  from?: string | undefined;
  to?: string | undefined;
  compare: ProfitCompare;
}
interface PageQuery {
  page: number;
  limit: number;
  q?: string | undefined;
}
interface ListQuery extends PeriodQuery, PageQuery {
  sort: AdsSort;
  order: 'asc' | 'desc';
}

const placed = (q: PlaceQuery) =>
  given({
    companyId: q.company_id,
    profileId: q.profile_id,
    campaignId: q.campaign_id,
    adGroupId: q.ad_group_id,
  });
const paged = (q: PageQuery) => ({
  ...given({ q: q.q }),
  page: { offset: pageOffset(q), limit: q.limit },
});
const pageOf = <T>(items: T[], total: number, q: PageQuery) =>
  pageResult({
    items,
    page: q.page,
    limit: q.limit,
    countUpTo: (n) => Promise.resolve(Math.min(total, n)),
  });

/** Without its options every route answers 404. */
export function advertisingHandlers(
  options?: AdvertisingOptions,
): Handlers<typeof advertisingRoutes> {
  const unbuilt: Handlers<typeof advertisingRoutes> = {
    connectAmazonAds: notFound,
    amazonAdsConnectCallback: notFound,
    getAmazonAdsConnection: notFound,
    refreshAmazonAdsProfiles: notFound,
    setAmazonAdsProfiles: notFound,
    listAdsProfiles: notFound,
    getAdsSummary: notFound,
    listAdsCampaigns: notFound,
    getAdsCampaign: notFound,
    listAdsAdGroups: notFound,
    listAdsTargets: notFound,
    listAdsNegatives: notFound,
    listAdsSearchTerms: notFound,
    listAdsProducts: notFound,
    previewAdsEdits: notFound,
    sendAdsEdits: notFound,
    listAdsChanges: notFound,
    listAdsListings: notFound,
    createAdsCampaign: notFound,
    getAdsCampaignDraft: notFound,
    resumeAdsCampaignDraft: notFound,
    listAdsNegativeSuggestions: notFound,
    getAdsSettings: notFound,
    putAdsSettings: notFound,
    importAdsReport: notFound,
    listAdsRules: notFound,
    createAdsRule: notFound,
    updateAdsRule: notFound,
    deleteAdsRule: notFound,
    orderAdsRules: notFound,
    switchAdsRule: notFound,
    dryRunAdsRule: notFound,
    listAdsRuleRuns: notFound,
    getAdsRuleRun: notFound,
  };
  if (options === undefined) return unbuilt;
  const { figures, now = () => new Date() } = options;

  const period = (q: PeriodQuery) => {
    const yesterday = addDays(londonDate(now()), -1);
    const range: DayRange =
      q.from === undefined || q.to === undefined
        ? { from: addDays(yesterday, -29), to: yesterday }
        : { from: q.from, to: q.to };
    return { ...placed(q), range, before: comparedRange(range, q.compare) };
  };
  const listAsked = (q: ListQuery) => ({ ...period(q), ...paged(q), sort: q.sort, order: q.order });
  /** A list as it goes out: its page, its periods and what all of it adds up to. */
  const listed = async <T, W>(
    q: ListQuery,
    read: (asked: ReturnType<typeof listAsked>) => Promise<AdsList<T>>,
    row: (r: T & AdsFigures) => W,
  ) => {
    const about = listAsked(q);
    const found = await read(about).catch(refused);
    return {
      status: 200 as const,
      body: {
        ...(await pageOf(
          found.items.map((r) => ({ ...row(r), ...figuresOf(r) })),
          found.total,
          q,
        )),
        range: about.range,
        before_range: about.before,
        totals: figuresOf(found.totals),
        freshness: found.freshness && freshness(found.freshness),
      },
    };
  };

  return {
    ...unbuilt,
    listAdsProfiles: async ({ tenant, query }) => {
      const rows = await figures
        .profiles(tenant, given({ companyId: query.company_id }))
        .catch(refused);
      return {
        status: 200,
        body: {
          items: rows.map((p) => ({
            id: p.id,
            company_id: p.companyId,
            name: p.name,
            source: p.source,
            can_edit: p.canEdit,
            freshness: freshness(p.freshness),
          })),
        },
      };
    },
    getAdsSummary: async ({ tenant, query }) => {
      const about = { ...period(query), ...given({ adProduct: query.ad_product }) };
      const s = await figures.summary(tenant, about).catch(refused);
      return {
        status: 200,
        body: {
          range: about.range,
          before_range: about.before,
          ...figuresOf(s),
          series: s.series.map(point),
          before_series: s.beforeSeries.map(point),
          freshness: s.freshness && freshness(s.freshness),
        },
      };
    },
    listAdsCampaigns: ({ tenant, query }) =>
      listed(
        query,
        (asked) =>
          figures.campaigns(tenant, {
            ...asked,
            ...given({ adProduct: query.ad_product, state: query.state }),
          }),
        campaign,
      ),
    getAdsCampaign: async ({ tenant, params }) => {
      const c = await figures.campaign(tenant, params.campaignId).catch(refused);
      return {
        status: 200,
        body: {
          ...campaign(c),
          start_date: c.startDate,
          end_date: c.endDate,
          bid_strategy: c.bidStrategy,
          ad_groups: c.adGroups,
          read_at: c.readAt.toISOString(),
        },
      };
    },
    listAdsAdGroups: ({ tenant, query }) =>
      listed(
        query,
        (asked) => figures.adGroups(tenant, asked),
        (g) => ({
          id: g.id,
          campaign: g.campaign,
          name: g.name,
          state: g.state,
          default_bid_pence: g.defaultBid === null ? null : Number(g.defaultBid),
          ...waiting(g),
        }),
      ),
    listAdsTargets: ({ tenant, query }) =>
      listed(
        query,
        (asked) => figures.targets(tenant, asked),
        (t) => ({
          id: t.id,
          ...parents(t),
          kind: t.kind,
          text: t.text,
          match_type: t.matchType,
          state: t.state,
          bid_pence: t.bid === null ? null : Number(t.bid),
          ...waiting(t),
        }),
      ),
    listAdsNegatives: async ({ tenant, query }) => {
      const { items, total } = await figures
        .negatives(tenant, { ...placed(query), ...paged(query) })
        .catch(refused);
      const rows = items.map((n) => ({
        id: n.id,
        ...parents(n),
        text: n.text,
        match_type: n.matchType,
        state: n.state,
      }));
      return { status: 200, body: await pageOf(rows, total, query) };
    },
    listAdsSearchTerms: ({ tenant, query }) =>
      listed(
        query,
        (asked) => figures.searchTerms(tenant, asked),
        (r) => ({
          ...parents(r),
          term: r.term,
          target: r.target,
        }),
      ),
    listAdsProducts: ({ tenant, query }) =>
      listed(
        query,
        (asked) => figures.products(tenant, asked),
        (p) => ({
          asin: p.asin,
          seller_sku: p.sellerSku,
          master_sku: p.masterSku,
        }),
      ),
    getAdsSettings: async ({ tenant }) => ({
      status: 200,
      body: settings(await figures.settings(tenant)),
    }),
    putAdsSettings: async ({ tenant, session, request, body }) => {
      const by: FinanceActor = {
        actor: { kind: 'user', userId: session.userId },
        ip: request.ip,
      };
      const saved = await figures
        .saveSettings(tenant, by, {
          negativeMinSpend: BigInt(body.negative_min_spend_pence),
          negativeDays: body.negative_days,
          provisionalDays: body.provisional_days,
          ruleWaitDays: body.rule_wait_days,
          ruleMaxChanges: body.rule_max_changes,
          expectedVersion: body.expected_version,
        })
        .catch(refused);
      return { status: 200, body: settings(saved) };
    },
  };
}
