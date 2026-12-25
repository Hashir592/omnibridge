import { pageOffset, pageResult } from '@omnibridge/contract';
import type { AdsEditSchema, advertisingRoutes } from '@omnibridge/contract';
import {
  addDays,
  adsPhraseAllowed,
  ApiError,
  comparedRange,
  londonDate,
  readAdsCsv,
  type AdsEdit,
  type AdsMetrics,
  type DayRange,
  type ProfitCompare,
} from '@omnibridge/core';
import {
  AdsEditRefused,
  type AdsChange,
  type AdsChangeRepository,
  type AdsDraft,
  type AdsDraftRepository,
  type AdsImportRepository,
} from '@omnibridge/db';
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
import type { z } from 'zod';
import type { Handlers } from './contract.ts';
import { given, refused } from './finance.ts';

/*
 * M19 Amazon Ads (ADR-116). The figures and the settings (T-1901), the edits, new campaigns, the
 * negative keyword finder and uploads (T-1902); T-1903 brings the rules.
 * Company scope is row-level security, as in Finance; a day is a London day.
 */

export interface AdvertisingOptions {
  figures: AdsFigureRepository;
  changes: AdsChangeRepository;
  drafts: AdsDraftRepository;
  imports: AdsImportRepository;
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

/** The contract's edit as the rules know it: what it is about, what was seen, what it becomes. */
function editOf(e: z.output<typeof AdsEditSchema>): AdsEdit {
  const nothing = { pence: null, word: null };
  const money = (pence: number | null) => ({ pence, word: null });
  const word = (value: string) => ({ pence: null, word: value });
  switch (e.kind) {
    case 'campaign_state':
    case 'target_state':
      return {
        kind: e.kind,
        id: e.kind === 'campaign_state' ? e.campaign_id : e.target_id,
        from: word(e.from_state),
        to: word(e.state),
        text: null,
      };
    case 'campaign_budget':
      return {
        kind: e.kind,
        id: e.campaign_id,
        from: money(e.from_pence),
        to: money(e.amount_pence),
        text: null,
      };
    case 'ad_group_bid':
    case 'target_bid':
      return {
        kind: e.kind,
        id: e.kind === 'ad_group_bid' ? e.ad_group_id : e.target_id,
        from: money(e.from_pence),
        to: money(e.bid_pence),
        text: null,
      };
    case 'keyword_add':
      return {
        kind: e.kind,
        id: e.ad_group_id,
        from: nothing,
        to: { pence: e.bid_pence, word: e.match_type },
        text: e.text,
      };
    case 'negative_add':
      return {
        kind: e.kind,
        id: e.ad_group_id ?? e.campaign_id,
        from: nothing,
        to: word(e.match_type),
        text: e.text,
      };
  }
}

const change = (c: AdsChange) => ({
  id: c.id,
  batch_id: c.batchId,
  profile_id: c.profileId,
  company_id: c.companyId,
  kind: c.kind,
  label: c.label,
  campaign: c.campaign,
  old_value: c.old,
  new_value: c.new,
  state: c.state,
  problem: c.problem,
  by:
    c.by.kind === 'user' ? c.by : { kind: 'rule' as const, rule_id: c.by.ruleId, name: c.by.name },
  at: c.at.toISOString(),
  done_at: c.doneAt?.toISOString() ?? null,
});

const draft = (d: AdsDraft) => ({
  id: d.id,
  profile_id: d.profileId,
  name: d.name,
  targeting: d.targeting,
  state: d.state,
  step: d.step,
  problem: d.problem,
  switched_on: d.switchedOn,
  campaign_id: d.campaignId,
  created_at: d.createdAt.toISOString(),
});

const REFUSALS = {
  not_found: { status: 404, code: 'not_found' },
  edit_refused: {
    status: 409,
    code: 'edit_refused',
    detail: 'This cannot be sent to Amazon, so nothing was sent. Check it again.',
  },
  confirmation_required: {
    status: 409,
    code: 'confirmation_required',
    detail: 'Confirm this first: it changes several things, or more than doubles an amount.',
  },
  not_stopped: {
    status: 409,
    code: 'conflict',
    detail: 'This campaign has not stopped, so there is nothing to go on with.',
  },
  ads_connected: {
    status: 409,
    code: 'ads_connected',
    detail: 'This company has an Amazon Ads connection, so its figures come from Amazon.',
  },
} as const;
/** What the edits refuse, or Finance's own refusals. */
const adsRefused = (err: unknown): never => {
  if (err instanceof AdsEditRefused) throw new ApiError(REFUSALS[err.code]);
  return refused(err);
};
const invalid = (path: string, message: string) =>
  new ApiError({
    status: 400,
    code: 'validation_failed',
    detail: message,
    errors: [{ location: 'body', path, message }],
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
  const { figures, changes, drafts, imports, now = () => new Date() } = options;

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
    previewAdsEdits: async ({ tenant, body }) => {
      const p = await changes.preview(tenant, body.edits.map(editOf)).catch(adsRefused);
      return {
        status: 200,
        body: {
          items: p.items.map((i) => ({
            label: i.label,
            problem: i.problem,
            more_than_double: i.moreThanDouble,
          })),
          confirm: p.confirm,
          accounts: p.accounts.map((a) => ({
            id: a.id,
            display_name: a.displayName,
            company_id: a.companyId,
            paused: a.paused,
          })),
          daily_budgets_after_pence: Number(p.dailyBudgetsAfter),
        },
      };
    },
    sendAdsEdits: async ({ tenant, session, request, body }) => {
      const { batchId, queued } = await changes
        .send(tenant, { userId: session.userId, ip: request.ip }, body.edits.map(editOf), {
          confirmed: body.confirmed,
        })
        .catch(adsRefused);
      return { status: 202, body: { batch_id: batchId, queued } };
    },
    listAdsChanges: async ({ tenant, query }) => {
      const { items, total } = await changes
        .list(tenant, {
          ...placed(query),
          ...given({ batchId: query.batch_id, ruleId: query.rule_id, state: query.state }),
          page: { offset: pageOffset(query), limit: query.limit },
        })
        .catch(adsRefused);
      return { status: 200, body: await pageOf(items.map(change), total, query) };
    },
    listAdsListings: async ({ tenant, query }) => {
      const { items, total } = await drafts
        .listings(tenant, { profileId: query.profile_id, ...paged(query) })
        .catch(adsRefused);
      const rows = items.map((l) => ({
        listing_id: l.id,
        seller_sku: l.sellerSku,
        asin: l.asin,
        title: l.title,
      }));
      return { status: 200, body: await pageOf(rows, total, query) };
    },
    createAdsCampaign: async ({ tenant, session, request, body }) => {
      if (body.start_date < londonDate(now())) {
        throw invalid('start_date', 'must be today or later');
      }
      const made = await drafts
        .create(
          tenant,
          { userId: session.userId, ip: request.ip },
          {
            profileId: body.profile_id,
            name: body.name,
            targeting: body.targeting,
            dailyBudgetPence: body.daily_budget_pence,
            startDate: body.start_date,
            bidStrategy: body.bid_strategy,
            adGroupName: body.ad_group_name,
            defaultBidPence: body.default_bid_pence,
            listingIds: body.listing_ids,
            keywords:
              body.targeting === 'auto'
                ? []
                : body.keywords.map((k) => ({
                    text: k.text,
                    matchType: k.match_type,
                    bidPence: k.bid_pence,
                  })),
            negatives: body.negatives.map((n) => ({ text: n.text, matchType: n.match_type })),
            switchOn: body.switch_on,
          },
        )
        .catch(adsRefused);
      return { status: 202, body: draft(made) };
    },
    getAdsCampaignDraft: async ({ tenant, params }) => ({
      status: 200,
      body: draft(await drafts.get(tenant, params.draftId).catch(adsRefused)),
    }),
    resumeAdsCampaignDraft: async ({ tenant, session, request, params }) => ({
      status: 202,
      body: draft(
        await drafts
          .resume(tenant, { userId: session.userId, ip: request.ip }, params.draftId)
          .catch(adsRefused),
      ),
    }),
    listAdsNegativeSuggestions: async ({ tenant, query }) => {
      const found = await figures
        .negativeSuggestions(tenant, {
          ...placed(query),
          page: { offset: pageOffset(query), limit: query.limit },
        })
        .catch(refused);
      const rows = found.items.map((s) => ({
        campaign: s.campaign,
        ad_group: s.adGroup,
        term: s.term,
        metrics: metrics(s.metrics),
        phrase_allowed: adsPhraseAllowed(s.term),
      }));
      return {
        status: 200,
        body: {
          ...(await pageOf(rows, found.total, query)),
          range: found.range,
          min_spend_pence: Number(found.minSpend),
          freshness: found.freshness && freshness(found.freshness),
        },
      };
    },
    importAdsReport: async ({ tenant, session, request, body }) => {
      const read = readAdsCsv(body.csv, { today: londonDate(now()) });
      const errors =
        read.errors.length === 0 && read.report !== body.report
          ? [{ line: 1, code: 'other_report', column: null }]
          : read.errors;
      const apply = !body.dry_run && errors.length === 0;
      const summary = await imports
        .run(
          tenant,
          { actor: { kind: 'user', userId: session.userId }, ip: request.ip },
          { companyId: body.company_id, report: body.report, rows: read.rows, apply },
        )
        .catch(adsRefused);
      return {
        status: 200,
        body: {
          rows: read.lines,
          valid: read.valid,
          applied: apply,
          errors,
          range: summary.range,
          days_replaced: summary.daysReplaced,
          totals: metrics(summary.totals),
        },
      };
    },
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
