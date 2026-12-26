import { ADS_BULK_FROM, ADS_LIMITS } from '@omnibridge/core';
import { z } from 'zod';
import { pagedOf, pageQuery } from '../pages.ts';
import { defineRoute } from '../route.ts';
import { AmazonDeletionCauseSchema } from './amazon.ts';
import { FINANCE_RANGE_MAX_DAYS } from './finance-figures.ts';

/*
 * M19 Amazon Ads (T-1901, T-1902, T-1903; ADR-116). Every route answers 404 while the workspace's
 * `advertising` module is off (ADS-1).
 *
 * - An Ads account is one consent of one company (provider `amazon_ads`). It holds the UK profiles
 *   the admin picked; each belongs to one Amazon seller account.
 * - Money is integer pence without VAT, as Amazon reports it; shares are basis points; days are
 *   Amazon's days of the profile (Europe/London). Amazon's IDs are text.
 * - Say on the screen how a figure is worked out and when it was read (Amazon's Ads licence):
 *   `freshness` carries that. Days from `provisional_from` on can still change (AD-5).
 * - Re-authorise is `startAuthorisation`, disconnect `disconnectAccount`, the certificate
 *   `getDeletionCertificate`.
 */

const At = z.iso.datetime();
const Day = z.iso.date();
const Count = z.number().int().min(0);
const Pence = z.number().int().min(0);
const NoBody = z.null();
/** A query flag: `true` or `false`, nothing else. */
const Flag = z.enum(['true', 'false']).transform((v) => v === 'true');

const connectionsTab = {
  auth: 'session',
  tab: 'connections',
  adminOnly: true,
  companyScoped: true,
  module: 'advertising',
} as const;
const adsTab = {
  auth: 'session',
  tab: 'advertising',
  adminOnly: false,
  companyScoped: true,
  module: 'advertising',
} as const;
const adsAdmin = { ...adsTab, adminOnly: true } as const;

export { ADS_BULK_FROM, ADS_LIMITS };
/** Edits one request may hold (AD-2). */
export const ADS_CHANGES_MAX = 500;
/** A console report as CSV text (ADS-5). */
export const ADS_CSV_MAX = 5_000_000;

const Bid = z.number().int().min(ADS_LIMITS.bid_min_pence).max(ADS_LIMITS.bid_max_pence);
const DailyBudget = z
  .number()
  .int()
  .min(ADS_LIMITS.daily_budget_min_pence)
  .max(ADS_LIMITS.daily_budget_max_pence);
/** A daily budget, or the lifetime budget some Sponsored Brands campaigns have. */
const AnyBudget = z
  .number()
  .int()
  .min(ADS_LIMITS.daily_budget_min_pence)
  .max(ADS_LIMITS.lifetime_budget_max_pence);

// ---- Connecting (ADS-1, ADS-2, AD-5) -----------------------------------------------------------

/**
 * ADS-2: starts connecting an Ads account under a company. Answers Amazon's consent page, and sets
 * a short-lived cookie that ties the return to this browser. The account appears once Amazon has
 * sent the admin back. 409 `not_set_up` while OmniBridge's own Ads keys are not saved.
 */
export const connectAmazonAds = defineRoute({
  id: 'connectAmazonAds',
  method: 'POST',
  path: '/connections/amazon-ads',
  summary: 'Start connecting an Amazon Ads account',
  body: z.strictObject({ company_id: z.uuid(), display_name: z.string().trim().min(1).max(100) }),
  responses: { 200: z.object({ redirect_url: z.url() }).meta({ id: 'AmazonAdsConnectStart' }) },
  ...connectionsTab,
});

/**
 * The return URL registered at Amazon, for a first connect and for Re-authorise. The state must be
 * live, unused and from this browser. Goes on to /connections with `connected` or `error`
 * (OAUTH_RETURN_ERRORS). `Referrer-Policy: no-referrer`.
 */
export const amazonAdsConnectCallback = defineRoute({
  id: 'amazonAdsConnectCallback',
  method: 'GET',
  path: '/connect/amazon-ads/callback',
  summary: 'Amazon Ads redirect URI',
  query: z.object({
    // Optional, so that a return without one ends on our page with an error, not on a bare 400.
    state: z.string().min(1).max(512).optional(),
    code: z.string().min(1).max(2048).optional(),
    scope: z.string().max(500).optional(),
    error: z.string().min(1).max(200).optional(),
  }),
  responses: { 303: z.null() },
  auth: 'public',
  tab: 'none',
  adminOnly: false,
  companyScoped: false,
});

/** How far the reports of a profile are (ADS-4). */
export const AdsFreshnessSchema = z
  .object({
    /** When a report was last stored. Null: none yet. */
    last_read_at: At.nullable(),
    /** The first and last day held. Null: none yet. */
    from: Day.nullable(),
    to: Day.nullable(),
    /** Days from this one on are Provisional: Amazon still corrects them (AD-5). */
    provisional_from: Day.nullable(),
    /**
     * `reading`: older days are still coming in, newest first; `from` says how far it is. `done`:
     * as far back as Amazon keeps them. `none`: figures come from uploaded files.
     */
    history: z.enum(['reading', 'done', 'none']),
    /** The newest day that should be here is not: say so beside every figure. */
    late: z.boolean(),
  })
  .meta({ id: 'AdsFreshness' });

/** One UK profile Amazon listed for the consent. */
export const AdsProfileChoiceSchema = z
  .object({
    /** Amazon's profile ID. */
    amazon_profile_id: z.string(),
    name: z.string().nullable(),
    /** False: this sign-in may only look, so edits are off. */
    can_edit: z.boolean(),
    picked: z.boolean(),
    /** The seller account it belongs to. When not picked yet: suggested from the seller ID. */
    amazon_account_id: z.uuid().nullable(),
    freshness: AdsFreshnessSchema.nullable(),
  })
  .meta({ id: 'AdsProfileChoice' });

export const AmazonAdsConnectionSchema = z
  .object({
    authorised_at: At,
    /** Amazon ends a consent after 365 days. */
    consent_ends_at: At,
    /** AD-5: 30 days before that, when the warning goes out. */
    warn_at: At,
    /**
     * As for Amazon (AMZ-13): a lost or ended consent and Disconnect start 10 days, with warnings
     * on days 1, 5 and 9. Re-authorising before `delete_at` stops it, unless it was disconnected.
     */
    deletion: z
      .object({
        cause: AmazonDeletionCauseSchema,
        started_at: At,
        delete_at: At,
        deleted_at: At.nullable(),
      })
      .nullable(),
    /** The worker asks Amazon for the list after each consent. Read again while `reading`. */
    profiles_state: z.enum(['reading', 'ready', 'failed']),
    /** UK profiles only. None with `ready`: this sign-in has no UK Ads account. */
    profiles: z.array(AdsProfileChoiceSchema),
  })
  .meta({ id: 'AmazonAdsConnection' });

const AccountParams = z.object({ accountId: z.uuid() });

/** One Ads account's own details. 404 for any other account. */
export const getAmazonAdsConnection = defineRoute({
  id: 'getAmazonAdsConnection',
  method: 'GET',
  path: '/connections/:accountId/amazon-ads',
  summary: "An Ads account's consent, profiles and deletion dates",
  params: AccountParams,
  responses: { 200: AmazonAdsConnectionSchema },
  ...connectionsTab,
});

/** Asks Amazon for the profiles again, for example when one is new or the first try failed. */
export const refreshAmazonAdsProfiles = defineRoute({
  id: 'refreshAmazonAdsProfiles',
  method: 'POST',
  path: '/connections/:accountId/amazon-ads/profiles/refresh',
  summary: 'Read the Ads profiles again',
  params: AccountParams,
  responses: { 202: AmazonAdsConnectionSchema },
  ...connectionsTab,
});

/**
 * ADS-2: the profiles OmniBridge works with, all of them each time. `amazon_account_id` is a seller
 * account of the same company, or null when it is not connected here.
 *
 * - 409 `already_connected`: a profile belongs to another company. It says nothing about where.
 * - 409 `confirmation_required`: a picked profile is left out and `delete_removed` is not true. Its
 *   Ads data is deleted at once, for good: say so first.
 */
export const setAmazonAdsProfiles = defineRoute({
  id: 'setAmazonAdsProfiles',
  method: 'PUT',
  path: '/connections/:accountId/amazon-ads/profiles',
  summary: 'Choose the Ads profiles and their seller accounts',
  params: AccountParams,
  body: z.strictObject({
    profiles: z
      .array(
        z.strictObject({
          amazon_profile_id: z.string().regex(/^\d{1,30}$/),
          amazon_account_id: z.uuid().nullable(),
        }),
      )
      .max(50)
      .refine((p) => new Set(p.map((x) => x.amazon_profile_id)).size === p.length, {
        message: 'must not repeat a profile',
      }),
    delete_removed: z.boolean().default(false),
  }),
  responses: { 200: AmazonAdsConnectionSchema },
  ...connectionsTab,
});

// ---- Figures (AD-1, AD-5) ----------------------------------------------------------------------

export const AdsMetricsSchema = z
  .object({
    impressions: Count,
    clicks: Count,
    spend_pence: Pence,
    /** Sales and orders Amazon credits to a click, on the day of the click. */
    sales_pence: Pence,
    orders: Count,
    units: Count,
    /** Spend / sales. Null without sales: show a dash, never 0 or infinity. */
    acos_bp: Count.nullable(),
    /** Sales / spend, in hundredths: 425 is 4.25. Null without spend. */
    roas_hundredths: Count.nullable(),
    /** Clicks / impressions. Null without impressions. */
    ctr_bp: Count.nullable(),
    /** Spend / clicks. Null without clicks. */
    cpc_pence: Count.nullable(),
  })
  .meta({ id: 'AdsMetrics' });

export const AdProductSchema = z
  .enum(['sponsored_products', 'sponsored_brands', 'sponsored_display'])
  .meta({ id: 'AdProduct' });
export const AdsStateSchema = z.enum(['enabled', 'paused', 'archived']).meta({ id: 'AdsState' });

export const AdsProfileSchema = z
  .object({
    id: z.uuid(),
    company_id: z.uuid(),
    name: z.string(),
    /** `csv`: filled by uploaded console reports, so nothing can be edited (ADS-5). */
    source: z.enum(['amazon', 'csv']),
    can_edit: z.boolean(),
    freshness: AdsFreshnessSchema,
  })
  .meta({ id: 'AdsProfile' });

/** The profiles of the user's companies; none: nothing is connected or uploaded yet. */
export const listAdsProfiles = defineRoute({
  id: 'listAdsProfiles',
  method: 'GET',
  path: '/advertising/profiles',
  summary: 'The Ads profiles and how fresh their figures are',
  query: z.object({ company_id: z.uuid().optional() }),
  responses: { 200: z.object({ items: z.array(AdsProfileSchema) }) },
  ...adsTab,
});

const range = {
  company_id: z.uuid().optional(),
  profile_id: z.uuid().optional(),
  /** Left out, both: the last 30 days up to yesterday. */
  from: Day.optional(),
  to: Day.optional(),
  /** `previous`: as many days before. `last_year`: the same dates. */
  compare: z.enum(['previous', 'last_year']).default('previous'),
};
interface Range {
  from?: string | undefined;
  to?: string | undefined;
}
const DAY_MS = 86_400_000;
/** Call it last: a refined object cannot be extended. */
const dated = <T extends z.ZodRawShape & typeof range>(shape: z.ZodObject<T>) =>
  shape
    .refine((q) => ((q as Range).from === undefined) === ((q as Range).to === undefined), {
      message: 'go together',
      path: ['from'],
    })
    .refine(
      (q) => {
        const { from, to } = q as Range;
        if (from === undefined || to === undefined) return true;
        const days = (Date.parse(to) - Date.parse(from)) / DAY_MS;
        return days >= 0 && days < FINANCE_RANGE_MAX_DAYS;
      },
      {
        message: `must not be before \`from\`, nor over ${String(FINANCE_RANGE_MAX_DAYS)} days`,
        path: ['to'],
      },
    );

const Period = z.object({ from: Day, to: Day });
const periods = { range: Period, before_range: Period };
/** A row's figures in both periods. */
const figures = {
  metrics: AdsMetricsSchema,
  before: AdsMetricsSchema,
  /** Some of its days are Provisional. */
  provisional: z.boolean(),
};

/** What a list adds up to, on all its pages, and how fresh it is. */
const listed = <T extends z.ZodType>(row: T) =>
  pagedOf(row).extend({
    ...periods,
    totals: z.object(figures),
    /** The least fresh of the profiles in it; null without a profile. */
    freshness: AdsFreshnessSchema.nullable(),
  });

export const AdsSummarySchema = z
  .object({
    ...periods,
    ...figures,
    /** One point per day, oldest first: they add up to `metrics` and `before`. */
    series: z.array(z.object({ day: Day, metrics: AdsMetricsSchema })),
    before_series: z.array(z.object({ day: Day, metrics: AdsMetricsSchema })),
    freshness: AdsFreshnessSchema.nullable(),
  })
  .meta({ id: 'AdsSummary' });

export const getAdsSummary = defineRoute({
  id: 'getAdsSummary',
  method: 'GET',
  path: '/advertising/summary',
  summary: 'Advertising figures of a period, by day, with a comparison',
  query: dated(
    z.object({
      ...range,
      ad_product: AdProductSchema.optional(),
      campaign_id: z.uuid().optional(),
    }),
  ),
  responses: { 200: AdsSummarySchema },
  ...adsTab,
});

/** An edit that is not at Amazon yet: show it beside the value (AD-2). */
const waiting = {
  /** Edits of this row that wait or are being sent. */
  waiting_changes: Count,
  /** The last edit of it failed: `listAdsChanges` says why. */
  last_change_failed: z.boolean(),
};

const campaign = {
  id: z.uuid(),
  profile_id: z.uuid(),
  company_id: z.uuid(),
  amazon_campaign_id: z.string(),
  name: z.string(),
  ad_product: AdProductSchema,
  /** Sponsored Products only. */
  targeting: z.enum(['auto', 'manual']).nullable(),
  state: AdsStateSchema,
  /** Null: not known, as with uploaded files. */
  budget: z.object({ period: z.enum(['daily', 'lifetime']), amount_pence: Pence }).nullable(),
  ...waiting,
};

export const AdsCampaignRowSchema = z
  .object({ ...campaign, ...figures })
  .meta({ id: 'AdsCampaignRow' });

export const AdsSortSchema = z
  .enum(['spend', 'sales', 'orders', 'clicks', 'impressions', 'acos', 'name'])
  .meta({ id: 'AdsSort' });
const sorted = {
  /** `name` goes A to Z, `acos` puts rows without sales last. */
  sort: AdsSortSchema.default('spend'),
  order: z.enum(['asc', 'desc']).default('desc'),
};
const Search = z.string().trim().min(1).max(100).optional();

export const listAdsCampaigns = defineRoute({
  id: 'listAdsCampaigns',
  method: 'GET',
  path: '/advertising/campaigns',
  summary: 'Campaigns with their figures',
  query: dated(
    pageQuery.extend({
      ...range,
      ...sorted,
      q: Search,
      ad_product: AdProductSchema.optional(),
      /** Left out: enabled and paused ones, and archived ones with figures in the period. */
      state: AdsStateSchema.optional(),
    }),
  ),
  responses: { 200: listed(AdsCampaignRowSchema) },
  ...adsTab,
});

export const AdsCampaignSchema = z
  .object({
    ...campaign,
    start_date: Day.nullable(),
    end_date: Day.nullable(),
    bid_strategy: z.enum(['down_only', 'up_and_down', 'fixed', 'rule_based']).nullable(),
    ad_groups: Count,
    /** When its settings were last read from Amazon. */
    read_at: At,
  })
  .meta({ id: 'AdsCampaign' });

/** The settings; its figures are `getAdsSummary` and the lists with `campaign_id`. */
export const getAdsCampaign = defineRoute({
  id: 'getAdsCampaign',
  method: 'GET',
  path: '/advertising/campaigns/:campaignId',
  summary: 'One campaign',
  params: z.object({ campaignId: z.uuid() }),
  responses: { 200: AdsCampaignSchema },
  ...adsTab,
});

const inside = { campaign_id: z.uuid().optional(), ad_group_id: z.uuid().optional() };
const parents = {
  campaign: z.object({ id: z.uuid(), name: z.string() }),
  /** Null: at campaign level, or not known from an uploaded file. */
  ad_group: z.object({ id: z.uuid(), name: z.string() }).nullable(),
};

export const AdsAdGroupRowSchema = z
  .object({
    id: z.uuid(),
    campaign: parents.campaign,
    name: z.string(),
    state: AdsStateSchema,
    default_bid_pence: Pence.nullable(),
    ...waiting,
    ...figures,
  })
  .meta({ id: 'AdsAdGroupRow' });

export const listAdsAdGroups = defineRoute({
  id: 'listAdsAdGroups',
  method: 'GET',
  path: '/advertising/ad-groups',
  summary: 'Ad groups with their figures',
  query: dated(
    pageQuery.extend({ ...range, ...sorted, q: Search, campaign_id: inside.campaign_id }),
  ),
  responses: { 200: listed(AdsAdGroupRowSchema) },
  ...adsTab,
});

export const AdsMatchTypeSchema = z.enum(['exact', 'phrase', 'broad']).meta({ id: 'AdsMatchType' });

export const AdsTargetRowSchema = z
  .object({
    id: z.uuid(),
    ...parents,
    /** `auto`: a group Amazon chose for an automatic campaign. */
    kind: z.enum(['keyword', 'product', 'category', 'auto', 'other']),
    /** The keyword, ASIN or category; for `auto` one of Amazon's group codes, in small letters. */
    text: z.string(),
    /** Keywords only. */
    match_type: AdsMatchTypeSchema.nullable(),
    state: AdsStateSchema,
    /** Null: it has none of its own and uses the ad group's default bid. */
    bid_pence: Pence.nullable(),
    ...waiting,
    ...figures,
  })
  .meta({ id: 'AdsTargetRow' });

export const listAdsTargets = defineRoute({
  id: 'listAdsTargets',
  method: 'GET',
  path: '/advertising/targets',
  summary: 'Keywords and targets with their figures',
  query: dated(pageQuery.extend({ ...range, ...sorted, ...inside, q: Search })),
  responses: { 200: listed(AdsTargetRowSchema) },
  ...adsTab,
});

export const AdsNegativeSchema = z
  .object({
    id: z.uuid(),
    ...parents,
    /** Text of the keyword, or an ASIN with a null `match_type`. */
    text: z.string(),
    match_type: AdsMatchTypeSchema.nullable(),
    state: AdsStateSchema,
  })
  .meta({ id: 'AdsNegative' });

/** What the adverts are not shown for. A negative has no figures. */
export const listAdsNegatives = defineRoute({
  id: 'listAdsNegatives',
  method: 'GET',
  path: '/advertising/negatives',
  summary: 'Negative keywords and targets',
  query: pageQuery.extend({
    company_id: range.company_id,
    profile_id: range.profile_id,
    ...inside,
    q: Search,
  }),
  responses: { 200: pagedOf(AdsNegativeSchema) },
  ...adsTab,
});

export const AdsSearchTermRowSchema = z
  .object({
    ...parents,
    /** What the buyer typed, or the ASIN of the page the advert was on. */
    term: z.string(),
    /** The keyword or target that matched; null when it is not known. */
    target: z.object({ id: z.uuid(), text: z.string() }).nullable(),
    ...figures,
  })
  .meta({ id: 'AdsSearchTermRow' });

/** Amazon lists only terms that were clicked, so they can add up to less than the campaign. */
export const listAdsSearchTerms = defineRoute({
  id: 'listAdsSearchTerms',
  method: 'GET',
  path: '/advertising/search-terms',
  summary: 'Search terms with their figures',
  query: dated(pageQuery.extend({ ...range, ...sorted, ...inside, q: Search })),
  responses: { 200: listed(AdsSearchTermRowSchema) },
  ...adsTab,
});

export const AdsProductRowSchema = z
  .object({
    asin: z.string().nullable(),
    /** The seller's SKU at Amazon; null where Amazon gives none (Sponsored Brands). */
    seller_sku: z.string().nullable(),
    /** AD-6: through its listing. Null: "Not linked to a SKU". */
    master_sku: z.object({ id: z.uuid(), sku: z.string(), title: z.string() }).nullable(),
    ...figures,
  })
  .meta({ id: 'AdsProductRow' });

export const listAdsProducts = defineRoute({
  id: 'listAdsProducts',
  method: 'GET',
  path: '/advertising/products',
  summary: 'Advertised products with their figures',
  query: dated(pageQuery.extend({ ...range, ...sorted, ...inside, q: Search })),
  responses: { 200: listed(AdsProductRowSchema) },
  ...adsTab,
});

// ---- Edits (AD-2) ------------------------------------------------------------------------------

/** Amazon's rules: at most 80 characters and 10 words; a negative phrase has at most 4 words. */
const KeywordText = z
  .string()
  .trim()
  .min(1)
  .max(80)
  .refine((t) => t.split(/\s+/).length <= 10, { message: 'must be at most 10 words' });
const NegativeMatch = z.enum(['exact', 'phrase']);
const Switch = z.enum(['enabled', 'paused']);
const phraseWords = (n: { text: string; match_type: string }) =>
  n.match_type !== 'phrase' || n.text.split(/\s+/).length <= 4;
const PHRASE_WORDS = { message: 'a negative phrase has at most 4 words', path: ['text'] };

/**
 * One edit. `from_*` is the value the user saw: when Amazon has another one by the time it is sent,
 * the edit fails with `changed_at_amazon` and nothing is overwritten.
 */
export const AdsEditSchema = z
  .discriminatedUnion('kind', [
    z.strictObject({
      kind: z.literal('campaign_state'),
      campaign_id: z.uuid(),
      from_state: Switch,
      state: Switch,
    }),
    /** Of the period the budget has: a day, or the whole campaign. */
    z.strictObject({
      kind: z.literal('campaign_budget'),
      campaign_id: z.uuid(),
      from_pence: Pence,
      amount_pence: AnyBudget,
    }),
    z.strictObject({
      kind: z.literal('ad_group_bid'),
      ad_group_id: z.uuid(),
      from_pence: Pence,
      bid_pence: Bid,
    }),
    z.strictObject({
      kind: z.literal('target_state'),
      target_id: z.uuid(),
      from_state: Switch,
      state: Switch,
    }),
    z.strictObject({
      kind: z.literal('target_bid'),
      target_id: z.uuid(),
      /** Null: it used the ad group's default bid. */
      from_pence: Pence.nullable(),
      bid_pence: Bid,
    }),
    z.strictObject({
      kind: z.literal('keyword_add'),
      ad_group_id: z.uuid(),
      text: KeywordText,
      match_type: AdsMatchTypeSchema,
      bid_pence: Bid,
    }),
    /** For the ad group, or with a null `ad_group_id` for the whole campaign. */
    z
      .strictObject({
        kind: z.literal('negative_add'),
        campaign_id: z.uuid(),
        ad_group_id: z.uuid().nullable(),
        text: KeywordText,
        match_type: NegativeMatch,
      })
      .refine(phraseWords, PHRASE_WORDS),
  ])
  .meta({ id: 'AdsEdit' });

const Edits = z.array(AdsEditSchema).min(1).max(ADS_CHANGES_MAX);

/** Why an edit cannot be sent, or was not done. Amazon's own words are never shown. */
export const AdsEditProblemSchema = z
  .enum([
    /** The row is gone, archived, or not the user's. */
    'not_found',
    /** Below or above what Amazon UK allows for this kind of campaign. */
    'out_of_range',
    /** Sponsored Brands and Display: only state and budget. */
    'not_supported',
    /** The profile may only be read, is disconnected, or comes from uploaded files. */
    'read_only',
    'already_there',
    'no_change',
    'changed_at_amazon',
    'refused_by_amazon',
    /** Amazon never confirmed it, and it was not found there. It is not sent again by itself. */
    'not_confirmed',
    /** Its rule was switched off or changed, or the edit waited too long. It was not sent. */
    'rule_stopped',
  ])
  .meta({ id: 'AdsEditProblem' });

export const AdsEditPreviewSchema = z
  .object({
    /** In the order given. */
    items: z.array(
      z.object({
        /** The campaign, ad group or keyword it is about. */
        label: z.string(),
        /** Null: it can be sent. One item with a problem stops the request. */
        problem: AdsEditProblemSchema.nullable(),
        /** A bid or budget that becomes more than twice what it was. */
        more_than_double: z.boolean(),
      }),
    ),
    /** Ask first, naming each account (SAFE-1); then send `confirmed`. Empty: no need to ask. */
    confirm: z.array(z.enum(['bulk', 'more_than_double'])),
    accounts: z.array(
      z.object({
        id: z.uuid(),
        display_name: z.string(),
        company_id: z.uuid(),
        /** Paused by its kill switch: the edits wait until it is resumed. */
        paused: z.boolean(),
      }),
    ),
    /**
     * What the daily budgets of the edited campaigns add up to after the edit. Say beside a budget
     * that Amazon can spend up to twice the daily budget on one day.
     */
    daily_budgets_after_pence: Pence,
  })
  .meta({ id: 'AdsEditPreview' });

/** Checks edits without sending any. */
export const previewAdsEdits = defineRoute({
  id: 'previewAdsEdits',
  method: 'POST',
  path: '/advertising/changes/preview',
  summary: 'Check advertising edits before they are sent',
  body: z.strictObject({ edits: Edits }),
  responses: { 200: AdsEditPreviewSchema },
  ...adsTab,
});

export const AdsChangeStateSchema = z
  .enum(['waiting', 'sending', 'done', 'failed'])
  .meta({ id: 'AdsChangeState' });

export const AdsChangeSchema = z
  .object({
    id: z.uuid(),
    batch_id: z.uuid(),
    profile_id: z.uuid(),
    company_id: z.uuid(),
    kind: z.enum([
      'campaign_state',
      'campaign_budget',
      'ad_group_bid',
      'target_state',
      'target_bid',
      'keyword_add',
      'negative_add',
      'campaign_create',
    ]),
    label: z.string(),
    campaign: z.object({ id: z.uuid(), name: z.string() }).nullable(),
    /** Pence for money, else the state or the match type. Null: there was none. */
    old_value: z.union([z.number().int(), z.string()]).nullable(),
    new_value: z.union([z.number().int(), z.string()]).nullable(),
    state: AdsChangeStateSchema,
    problem: AdsEditProblemSchema.nullable(),
    /** The person, or the rule that made it. */
    by: z.discriminatedUnion('kind', [
      z.object({ kind: z.literal('user'), name: z.string() }),
      z.object({ kind: z.literal('rule'), rule_id: z.uuid(), name: z.string() }),
    ]),
    at: At,
    done_at: At.nullable(),
  })
  .meta({ id: 'AdsChange' });

/**
 * Queues the edits, all or none; each then has a result of its own (`listAdsChanges`). Audited. 409
 * `edit_refused` when one has a problem: ask for the preview again. 409 `confirmation_required`
 * when the preview has a reason in `confirm` and `confirmed` is not true.
 */
export const sendAdsEdits = defineRoute({
  id: 'sendAdsEdits',
  method: 'POST',
  path: '/advertising/changes',
  summary: 'Send advertising edits to Amazon',
  body: z.strictObject({ edits: Edits, confirmed: z.boolean().default(false) }),
  responses: {
    202: z.object({ batch_id: z.uuid(), queued: Count }).meta({ id: 'AdsEditsQueued' }),
  },
  ...adsTab,
});

/** Every edit made in OmniBridge, by a person or a rule, newest first. */
export const listAdsChanges = defineRoute({
  id: 'listAdsChanges',
  method: 'GET',
  path: '/advertising/changes',
  summary: 'Advertising edits and what became of them',
  query: pageQuery.extend({
    company_id: range.company_id,
    profile_id: range.profile_id,
    campaign_id: inside.campaign_id,
    batch_id: z.uuid().optional(),
    rule_id: z.uuid().optional(),
    state: AdsChangeStateSchema.optional(),
  }),
  responses: { 200: pagedOf(AdsChangeSchema) },
  ...adsTab,
});

// ---- A new Sponsored Products campaign (AD-2) --------------------------------------------------

/** What can be advertised: the live Amazon listings of the profile's seller account. */
export const listAdsListings = defineRoute({
  id: 'listAdsListings',
  method: 'GET',
  path: '/advertising/listings',
  summary: 'Listings a new campaign can advertise',
  query: pageQuery.extend({ profile_id: z.uuid(), q: Search }),
  responses: {
    200: pagedOf(
      z
        .object({
          listing_id: z.uuid(),
          seller_sku: z.string(),
          asin: z.string().nullable(),
          title: z.string().nullable(),
        })
        .meta({ id: 'AdsListing' }),
    ),
  },
  ...adsTab,
});

const newCampaign = {
  profile_id: z.uuid(),
  /** Amazon allows 128 characters; OmniBridge adds a short reference of its own at the end. */
  name: z.string().trim().min(1).max(110),
  daily_budget_pence: DailyBudget,
  /** Today or later, on the London clock. */
  start_date: Day,
  bid_strategy: z.enum(['down_only', 'up_and_down', 'fixed']).default('down_only'),
  ad_group_name: z.string().trim().min(1).max(200),
  default_bid_pence: Bid,
  listing_ids: z
    .array(z.uuid())
    .min(1)
    .max(100)
    .refine((ids) => new Set(ids).size === ids.length, { message: 'must not repeat a listing' }),
  negatives: z
    .array(
      z
        .strictObject({ text: KeywordText, match_type: NegativeMatch })
        .refine(phraseWords, PHRASE_WORDS),
    )
    .max(200)
    .default([]),
  /** True: switched on once all its parts are at Amazon. False: it stays paused. */
  switch_on: z.boolean(),
};

export const AdsNewCampaignSchema = z
  .discriminatedUnion('targeting', [
    z.strictObject({ targeting: z.literal('auto'), ...newCampaign }),
    z.strictObject({
      targeting: z.literal('manual'),
      ...newCampaign,
      keywords: z
        .array(
          z.strictObject({
            text: KeywordText,
            match_type: AdsMatchTypeSchema,
            /** Null: the default bid. */
            bid_pence: Bid.nullable(),
          }),
        )
        .min(1)
        .max(500),
    }),
  ])
  .meta({ id: 'AdsNewCampaign' });

export const AdsCampaignDraftSchema = z
  .object({
    id: z.uuid(),
    profile_id: z.uuid(),
    name: z.string(),
    targeting: z.enum(['auto', 'manual']),
    /**
     * `stopped`: a part was refused or never confirmed. What is at Amazon already stays paused, so
     * it spends nothing.
     */
    state: z.enum(['making', 'done', 'stopped']),
    /** The part it is at, or stopped at. */
    step: z.enum(['campaign', 'ad_group', 'products', 'keywords', 'negatives', 'switch_on']),
    problem: AdsEditProblemSchema.nullable(),
    switched_on: z.boolean(),
    /** Once it is there. */
    campaign_id: z.uuid().nullable(),
    created_at: At,
  })
  .meta({ id: 'AdsCampaignDraft' });

/** Makes it paused, part by part. 409 `edit_refused` with a read-only profile. Audited. */
export const createAdsCampaign = defineRoute({
  id: 'createAdsCampaign',
  method: 'POST',
  path: '/advertising/campaigns',
  summary: 'Make a Sponsored Products campaign',
  body: AdsNewCampaignSchema,
  responses: { 202: AdsCampaignDraftSchema },
  ...adsTab,
});

/**
 * AD-2: the new campaigns that are not finished, newest first: `making` and `stopped`, never `done`.
 * The parts a stopped one has at Amazon stay there, paused, until somebody presses Resume or
 * archives them at Amazon.
 */
export const listAdsCampaignDrafts = defineRoute({
  id: 'listAdsCampaignDrafts',
  method: 'GET',
  path: '/advertising/campaign-drafts',
  summary: 'New campaigns that are not finished',
  query: pageQuery.extend({ company_id: range.company_id, profile_id: range.profile_id }),
  responses: { 200: pagedOf(AdsCampaignDraftSchema) },
  ...adsTab,
});

const DraftParams = z.object({ draftId: z.uuid() });

export const getAdsCampaignDraft = defineRoute({
  id: 'getAdsCampaignDraft',
  method: 'GET',
  path: '/advertising/campaign-drafts/:draftId',
  summary: 'How far a new campaign is',
  params: DraftParams,
  responses: { 200: AdsCampaignDraftSchema },
  ...adsTab,
});

/** Goes on from the part it stopped at; what is at Amazon is not made twice. 409 unless `stopped`. */
export const resumeAdsCampaignDraft = defineRoute({
  id: 'resumeAdsCampaignDraft',
  method: 'POST',
  path: '/advertising/campaign-drafts/:draftId/resume',
  summary: 'Go on making a campaign that stopped',
  params: DraftParams,
  responses: { 202: AdsCampaignDraftSchema },
  ...adsTab,
});

// ---- The negative keyword finder (AD-4) --------------------------------------------------------

export const AdsNegativeSuggestionSchema = z
  .object({
    campaign: parents.campaign,
    ad_group: z.object({ id: z.uuid(), name: z.string() }),
    term: z.string(),
    metrics: AdsMetricsSchema,
    /** Amazon takes a negative phrase of at most 4 words: offer only `exact` when false. */
    phrase_allowed: z.boolean(),
  })
  .meta({ id: 'AdsNegativeSuggestion' });

/**
 * Terms that cost at least the set amount and brought no order over the set days, the dearest
 * first. One that is a negative already is left out. Add them with `sendAdsEdits` (`negative_add`),
 * which asks for a confirmation.
 */
export const listAdsNegativeSuggestions = defineRoute({
  id: 'listAdsNegativeSuggestions',
  method: 'GET',
  path: '/advertising/negative-suggestions',
  summary: 'Search terms that cost money and sold nothing',
  query: pageQuery.extend({
    company_id: range.company_id,
    profile_id: range.profile_id,
    campaign_id: inside.campaign_id,
  }),
  responses: {
    200: pagedOf(AdsNegativeSuggestionSchema).extend({
      range: Period,
      min_spend_pence: Pence,
      freshness: AdsFreshnessSchema.nullable(),
    }),
  },
  ...adsTab,
});

const settings = {
  /** AD-4: at least this spend, over this many days up to yesterday. */
  negative_min_spend_pence: z.number().int().min(1).max(100_000),
  negative_days: z.number().int().min(7).max(90),
  /** ADS-4, AD-5: the days read again every day and shown as Provisional. */
  provisional_days: z.number().int().min(3).max(30),
  /** ADR-116 (15): a rule does not change the same item again within these days. */
  rule_wait_days: z.number().int().min(1).max(60),
  /** ADR-116 (15): a run that wants more changes than this makes none. */
  rule_max_changes: z.number().int().min(1).max(1_000),
};
export const AdsSettingsSchema = z
  .object({ ...settings, version: Count })
  .meta({ id: 'AdsSettings' });

export const getAdsSettings = defineRoute({
  id: 'getAdsSettings',
  method: 'GET',
  path: '/advertising/settings',
  summary: 'The advertising settings of the workspace',
  responses: { 200: AdsSettingsSchema },
  ...adsTab,
});

/** Audited. */
export const putAdsSettings = defineRoute({
  id: 'putAdsSettings',
  method: 'PUT',
  path: '/advertising/settings',
  summary: 'Change the advertising settings',
  body: z.strictObject({ ...settings, expected_version: Count }),
  responses: { 200: AdsSettingsSchema },
  ...adsAdmin,
});

// ---- Console reports as CSV (ADS-5) ------------------------------------------------------------

export const AdsCsvReportSchema = z
  .object({
    rows: Count,
    valid: Count,
    /** False on a dry run, or when any row failed: a file is stored whole or not at all. */
    applied: z.boolean(),
    errors: z.array(
      z.object({
        line: z.number().int().min(1),
        code: z.string(),
        column: z.string().nullable(),
      }),
    ),
    /** The days in the file. Null when none could be read. */
    range: Period.nullable(),
    /** Of these, the days that are here already: the file replaces them, it never adds to them. */
    days_replaced: Count,
    /** What the file adds up to, to compare with the console. */
    totals: AdsMetricsSchema,
  })
  .meta({ id: 'AdsCsvReport' });

/**
 * ADS-5: a daily report from the Amazon Ads console, for a company without a connection. 409
 * `ads_connected` when the company has one: its figures come from Amazon. Audited when applied.
 */
export const importAdsReport = defineRoute({
  id: 'importAdsReport',
  method: 'POST',
  path: '/advertising/reports/import',
  summary: 'Upload an Amazon Ads console report',
  body: z.strictObject({
    company_id: z.uuid(),
    report: z.enum(['campaigns', 'targets', 'search_terms', 'products']),
    csv: z.string().min(1).max(ADS_CSV_MAX),
    dry_run: z.boolean(),
  }),
  bodyLimitBytes: 16 * 1024 * 1024,
  responses: { 200: AdsCsvReportSchema },
  ...adsAdmin,
});

// ---- Rules (AD-3, ADR-116 15) ------------------------------------------------------------------

export const AdsRuleConditionSchema = z
  .object({
    metric: z.enum(['spend', 'sales', 'orders', 'clicks', 'impressions', 'acos', 'roas', 'cpc']),
    /** `above` and `below` leave the value itself out; the other two take it in. */
    is: z.enum(['above', 'below', 'at_least', 'at_most']),
    /**
     * In the metric's unit: pence, a count, basis points for `acos`, hundredths for `roas`. A metric
     * that cannot be worked out (ACOS without sales) never meets a condition.
     */
    value: z.number().int().min(0).max(1_000_000_000),
  })
  .strict()
  .meta({ id: 'AdsRuleCondition' });

/** A change in basis points: 1000 is 10%. */
const Percent = z.number().int().min(100).max(5_000);

export const AdsRuleActionSchema = z
  .discriminatedUnion('kind', [
    z.strictObject({ kind: z.literal('bid_down'), percent_bp: Percent }),
    z.strictObject({ kind: z.literal('bid_up'), percent_bp: Percent }),
    z.strictObject({ kind: z.literal('pause') }),
    z.strictObject({ kind: z.literal('set_budget'), amount_pence: DailyBudget }),
    /** The conditions are then read for each search term of the scope. */
    z.strictObject({ kind: z.literal('add_negative_exact') }),
  ])
  .meta({ id: 'AdsRuleAction' });

export const AdsRuleScheduleSchema = z
  .discriminatedUnion('kind', [
    /** Every day at this time, on the London clock. */
    z.strictObject({
      kind: z.literal('daily'),
      time: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/),
    }),
    /**
     * Only with `set_budget`: that budget on these days (1 is Monday), the usual one on the others.
     * The usual budget also comes back when a day was missed or the rule is switched off.
     */
    z.strictObject({
      kind: z.literal('budget_days'),
      days: z
        .array(z.number().int().min(1).max(7))
        .min(1)
        .max(6)
        .refine((d) => new Set(d).size === d.length, { message: 'must not repeat a day' }),
    }),
  ])
  .meta({ id: 'AdsRuleSchedule' });

const rule = {
  name: z.string().trim().min(1).max(80),
  /** What the rule looks at and changes: campaigns, ad groups or keywords and targets. */
  applies_to: z.enum(['campaigns', 'ad_groups', 'targets']),
  /** Null: every campaign of the profile, new ones too. */
  campaign_ids: z.array(z.uuid()).min(1).max(500).nullable(),
  /** All of them must be met. None only with the `budget_days` schedule. */
  conditions: z.array(AdsRuleConditionSchema).max(5),
  /** The days the figures are added up over, up to the last one that is read. */
  lookback_days: z.number().int().min(1).max(60),
  action: AdsRuleActionSchema,
  schedule: AdsRuleScheduleSchema,
  /** The most one run may move a bid or a budget. */
  max_change_bp: Percent,
  /** The rule never sets a bid outside these. */
  min_bid_pence: Bid,
  max_bid_pence: Bid,
};

type RuleBody = z.output<z.ZodObject<typeof rule>>;
const ruleBody = <T extends z.ZodRawShape & typeof rule>(shape: z.ZodObject<T>) =>
  shape
    .refine(
      (r) => (r as unknown as RuleBody).min_bid_pence <= (r as unknown as RuleBody).max_bid_pence,
      {
        message: 'must not be below the lowest bid',
        path: ['max_bid_pence'],
      },
    )
    .refine(
      (r) => {
        const { schedule, action, conditions } = r as unknown as RuleBody;
        return schedule.kind === 'budget_days'
          ? action.kind === 'set_budget' && conditions.length === 0
          : conditions.length > 0;
      },
      {
        message: 'a daily rule needs one; a day-of-week budget has none and sets a budget',
        path: ['conditions'],
      },
    )
    .refine(
      (r) => {
        const { action, applies_to } = r as unknown as RuleBody;
        if (action.kind === 'set_budget') return applies_to === 'campaigns';
        if (action.kind === 'add_negative_exact') return applies_to !== 'targets';
        if (action.kind === 'pause') return applies_to !== 'ad_groups';
        return applies_to !== 'campaigns';
      },
      { message: 'does not go with what the rule applies to', path: ['action'] },
    );

export const AdsRuleSchema = z
  .object({
    id: z.uuid(),
    profile_id: z.uuid(),
    company_id: z.uuid(),
    ...rule,
    /** Its place in the list. When two rules want the same item, pause wins, then the first. */
    position: z.number().int().min(1),
    on: z.boolean(),
    /** Goes up with every edit, and an edit switches the rule off. */
    version: Count,
    /** `on` can be set only for this version. Null: it had no dry run, or one before its last edit. */
    dry_run: z.object({ run_id: z.uuid(), at: At }).nullable(),
    next_run_at: At.nullable(),
    last_run: z.object({ id: z.uuid(), at: At, state: z.string() }).nullable(),
  })
  .meta({ id: 'AdsRule' });

const RuleParams = z.object({ ruleId: z.uuid() });

/** In their order. Everybody with the tab may read them; only admins change them. */
export const listAdsRules = defineRoute({
  id: 'listAdsRules',
  method: 'GET',
  path: '/advertising/rules',
  summary: 'The advertising rules',
  query: z.object({ company_id: z.uuid().optional(), profile_id: z.uuid().optional() }),
  responses: { 200: z.object({ items: z.array(AdsRuleSchema) }) },
  ...adsTab,
});

/** Starts switched off, last in the list. Audited, like every change below. */
export const createAdsRule = defineRoute({
  id: 'createAdsRule',
  method: 'POST',
  path: '/advertising/rules',
  summary: 'Make a rule',
  body: ruleBody(z.strictObject({ profile_id: z.uuid(), ...rule })),
  responses: { 201: AdsRuleSchema },
  ...adsAdmin,
});

/** Switches the rule off: it needs a new dry run. */
export const updateAdsRule = defineRoute({
  id: 'updateAdsRule',
  method: 'PUT',
  path: '/advertising/rules/:ruleId',
  summary: 'Change a rule',
  params: RuleParams,
  body: ruleBody(z.strictObject({ ...rule, expected_version: Count })),
  responses: { 200: AdsRuleSchema },
  ...adsAdmin,
});

/** Its run log stays. */
export const deleteAdsRule = defineRoute({
  id: 'deleteAdsRule',
  method: 'DELETE',
  path: '/advertising/rules/:ruleId',
  summary: 'Delete a rule',
  params: RuleParams,
  responses: { 204: NoBody },
  ...adsAdmin,
});

/** All rules of the profile, in the new order; 409 when one is missing or new. */
export const orderAdsRules = defineRoute({
  id: 'orderAdsRules',
  method: 'PUT',
  path: '/advertising/rules/order',
  summary: 'Set the order of the rules',
  body: z.strictObject({ profile_id: z.uuid(), rule_ids: z.array(z.uuid()).min(1).max(200) }),
  responses: { 200: z.object({ items: z.array(AdsRuleSchema) }) },
  ...adsAdmin,
});

/** On: 409 `dry_run_needed` unless this version had a finished dry run. Off always works. */
export const switchAdsRule = defineRoute({
  id: 'switchAdsRule',
  method: 'PUT',
  path: '/advertising/rules/:ruleId/on',
  summary: 'Switch a rule on or off',
  params: RuleParams,
  body: z.strictObject({ on: z.boolean(), expected_version: Count }),
  responses: { 200: AdsRuleSchema },
  ...adsAdmin,
});

export const AdsRuleRunSchema = z
  .object({
    id: z.uuid(),
    rule_id: z.uuid(),
    rule_name: z.string(),
    rule_version: Count,
    /** A dry run changes nothing. It is worked out by the same code as a real one. */
    dry: z.boolean(),
    state: z.enum(['running', 'done', 'stopped']),
    /** Why a stopped run changed nothing. */
    stopped: z
      .enum(['old_data', 'missing_data', 'too_many_changes', 'paused', 'rule_changed', 'failed'])
      .nullable(),
    /** The days its figures cover. */
    range: Period.nullable(),
    items_checked: Count,
    items_matched: Count,
    /** Made, or in a dry run what would be. */
    changes: Count,
    started_at: At,
    finished_at: At.nullable(),
  })
  .meta({ id: 'AdsRuleRun' });

export const AdsRuleRunItemSchema = z
  .object({
    label: z.string(),
    campaign: parents.campaign,
    action: z.enum(['bid', 'pause', 'budget', 'negative']),
    /** Pence for a bid or budget, else the state. Null for a negative. */
    old_value: z.union([z.number().int(), z.string()]).nullable(),
    new_value: z.union([z.number().int(), z.string()]).nullable(),
    /** The figures that led to it. Null for a day-of-week budget. */
    metrics: AdsMetricsSchema.nullable(),
    /** A cap or a lowest or highest value made the change smaller. */
    capped: z.boolean(),
    /** Null: it is changed. Else why the item was left alone. */
    skipped: z
      .enum(['changed_recently', 'changed_by_somebody', 'other_rule', 'no_change', 'at_limit'])
      .nullable(),
    /** The edit it made; null in a dry run or when it was skipped. */
    change_id: z.uuid().nullable(),
    state: AdsChangeStateSchema.nullable(),
    problem: AdsEditProblemSchema.nullable(),
  })
  .meta({ id: 'AdsRuleRunItem' });

/** Works out what the rule would change now, and changes nothing. Read the run until it is done. */
export const dryRunAdsRule = defineRoute({
  id: 'dryRunAdsRule',
  method: 'POST',
  path: '/advertising/rules/:ruleId/dry-run',
  summary: 'Try a rule without changing anything',
  params: RuleParams,
  body: z.strictObject({ expected_version: Count }),
  responses: { 202: AdsRuleRunSchema },
  ...adsAdmin,
});

/** The run log, newest first. */
export const listAdsRuleRuns = defineRoute({
  id: 'listAdsRuleRuns',
  method: 'GET',
  path: '/advertising/rule-runs',
  summary: 'The runs of the rules',
  query: pageQuery.extend({
    company_id: range.company_id,
    profile_id: range.profile_id,
    rule_id: z.uuid().optional(),
    /** Left out: both. */
    dry: Flag.optional(),
  }),
  responses: { 200: pagedOf(AdsRuleRunSchema) },
  ...adsTab,
});

export const getAdsRuleRun = defineRoute({
  id: 'getAdsRuleRun',
  method: 'GET',
  path: '/advertising/rule-runs/:runId',
  summary: 'One run and each item it looked at',
  params: z.object({ runId: z.uuid() }),
  query: pageQuery,
  responses: {
    200: z
      .object({ run: AdsRuleRunSchema, items: pagedOf(AdsRuleRunItemSchema) })
      .meta({ id: 'AdsRuleRunDetail' }),
  },
  ...adsTab,
});

export const advertisingRoutes = [
  connectAmazonAds,
  amazonAdsConnectCallback,
  getAmazonAdsConnection,
  refreshAmazonAdsProfiles,
  setAmazonAdsProfiles,
  listAdsProfiles,
  getAdsSummary,
  listAdsCampaigns,
  getAdsCampaign,
  listAdsAdGroups,
  listAdsTargets,
  listAdsNegatives,
  listAdsSearchTerms,
  listAdsProducts,
  previewAdsEdits,
  sendAdsEdits,
  listAdsChanges,
  listAdsListings,
  createAdsCampaign,
  listAdsCampaignDrafts,
  getAdsCampaignDraft,
  resumeAdsCampaignDraft,
  listAdsNegativeSuggestions,
  getAdsSettings,
  putAdsSettings,
  importAdsReport,
  listAdsRules,
  createAdsRule,
  updateAdsRule,
  deleteAdsRule,
  orderAdsRules,
  switchAdsRule,
  dryRunAdsRule,
  listAdsRuleRuns,
  getAdsRuleRun,
] as const;
