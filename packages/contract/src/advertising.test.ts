import { describe, expect, it } from 'vitest';
import type { z } from 'zod';
import {
  AdsEditSchema,
  AdsMetricsSchema,
  AdsNewCampaignSchema,
  advertisingRoutes,
  createAdsRule,
  listAdsCampaignDrafts,
  listAdsCampaigns,
  MODULE_TOGGLES,
  sendAdsEdits,
  setAmazonAdsProfiles,
  setWorkspaceModules,
} from './index.ts';
import { routeMetadataProblems, type AnyRoute } from './route.ts';

const ONE = '00000000-0000-4000-8000-000000000001';
const TWO = '00000000-0000-4000-8000-000000000002';
const routes: readonly AnyRoute[] = advertisingRoutes;
const ok = (schema: z.ZodType, value: unknown) => schema.safeParse(value).success;

describe('Amazon Ads routes (M19, ADR-116)', () => {
  it('[ADS-1][ADS-3] every route is behind the module and company scoped, but the public return', () => {
    expect(MODULE_TOGGLES).toContain('advertising');
    for (const r of routes) {
      expect(routeMetadataProblems(r), r.id).toEqual([]);
      if (r.id === 'amazonAdsConnectCallback') {
        expect(r).toMatchObject({ auth: 'public', companyScoped: false });
        continue;
      }
      expect(r, r.id).toMatchObject({
        auth: 'session',
        module: 'advertising',
        companyScoped: true,
      });
      expect(['connections', 'advertising']).toContain(r.tab);
    }
  });

  it('[ADS-2][AD-3][ADS-5] connecting, settings, uploads and every change to a rule are for admins', () => {
    const open = routes.filter((r) => !r.adminOnly && r.method !== 'GET').map((r) => r.id);
    expect(open).toEqual([
      'previewAdsEdits',
      'sendAdsEdits',
      'createAdsCampaign',
      'resumeAdsCampaignDraft',
    ]);
    expect(routes.filter((r) => r.tab === 'connections').every((r) => r.adminOnly)).toBe(true);
  });

  it('[ADS-1] the platform switches one module without naming the other', () => {
    const { body } = setWorkspaceModules;
    expect(ok(body, { advertising: true })).toBe(true);
    expect(ok(body, { website_connector: true })).toBe(true);
    expect(ok(body, {})).toBe(false);
    expect(ok(body, { ads: true })).toBe(false);
  });

  it('[AD-1] a share without its base is null, never 0', () => {
    const none = {
      impressions: 0,
      clicks: 0,
      spend_pence: 0,
      sales_pence: 0,
      orders: 0,
      units: 0,
      acos_bp: null,
      roas_hundredths: null,
      ctr_bp: null,
      cpc_pence: null,
    };
    expect(ok(AdsMetricsSchema, none)).toBe(true);
    expect(ok(AdsMetricsSchema, { ...none, spend_pence: 1.5 })).toBe(false);
  });

  it('[AD-1] a range has both days, in order, and at most the longest range', () => {
    const { query } = listAdsCampaigns;
    expect(ok(query, {})).toBe(true);
    expect(ok(query, { from: '2026-12-01', to: '2026-12-01' })).toBe(true);
    expect(ok(query, { from: '2026-12-01' })).toBe(false);
    expect(ok(query, { from: '2026-12-02', to: '2026-12-01' })).toBe(false);
    expect(ok(query, { from: '2020-01-01', to: '2026-12-01' })).toBe(false);
  });

  it("[AD-2] an edit keeps to Amazon's UK limits and says which value the user saw", () => {
    const bid = { kind: 'target_bid', target_id: ONE, from_pence: null, bid_pence: 2 };
    expect(ok(AdsEditSchema, bid)).toBe(true);
    for (const bid_pence of [1, 100_001, 10.5]) {
      expect(ok(AdsEditSchema, { ...bid, bid_pence }), String(bid_pence)).toBe(false);
    }
    expect(ok(AdsEditSchema, { kind: 'target_bid', target_id: ONE, bid_pence: 2 })).toBe(false);
    const budget = { kind: 'campaign_budget', campaign_id: ONE, from_pence: 500 };
    expect(ok(AdsEditSchema, { ...budget, amount_pence: 100 })).toBe(true);
    expect(ok(AdsEditSchema, { ...budget, amount_pence: 99 })).toBe(false);
    // Archiving cannot be undone at Amazon, so it is not offered.
    const state = { kind: 'campaign_state', campaign_id: ONE, from_state: 'enabled' };
    expect(ok(AdsEditSchema, { ...state, state: 'archived' })).toBe(false);
    expect(ok(sendAdsEdits.body, { edits: [] })).toBe(false);
  });

  it('[AD-2] a negative phrase has at most 4 words, a keyword 10', () => {
    const negative = { kind: 'negative_add', campaign_id: ONE, ad_group_id: null };
    const words = (n: number) => Array.from({ length: n }, () => 'a').join(' ');
    const add = (match_type: string, n: number) =>
      ok(AdsEditSchema, { ...negative, match_type, text: words(n) });
    expect([add('phrase', 4), add('phrase', 5)]).toEqual([true, false]);
    expect([add('exact', 10), add('exact', 11)]).toEqual([true, false]);
    expect(add('broad', 1)).toBe(false);
  });

  it('[AD-2] a manual campaign needs keywords, and every one says whether to switch it on', () => {
    const auto = {
      targeting: 'auto',
      profile_id: ONE,
      name: 'Lamps',
      daily_budget_pence: 1_000,
      start_date: '2027-01-04',
      ad_group_name: 'Lamps',
      default_bid_pence: 25,
      listing_ids: [ONE, TWO],
      switch_on: false,
    };
    const keywords = [{ text: 'desk lamp', match_type: 'exact', bid_pence: null }];
    expect(ok(AdsNewCampaignSchema, auto)).toBe(true);
    expect(ok(AdsNewCampaignSchema, { ...auto, keywords })).toBe(false);
    expect(ok(AdsNewCampaignSchema, { ...auto, targeting: 'manual' })).toBe(false);
    expect(ok(AdsNewCampaignSchema, { ...auto, targeting: 'manual', keywords })).toBe(true);
    expect(ok(AdsNewCampaignSchema, { ...auto, switch_on: undefined })).toBe(false);
    expect(ok(AdsNewCampaignSchema, { ...auto, listing_ids: [ONE, ONE] })).toBe(false);
  });

  it('[AD-2] the campaigns that are not finished are a list for anybody with the Advertising tab', () => {
    expect(listAdsCampaignDrafts).toMatchObject({ adminOnly: false, tab: 'advertising' });
    const { query, responses } = listAdsCampaignDrafts;
    expect(query.parse({ company_id: ONE })).toEqual({ company_id: ONE, page: 1, limit: 50 });
    const stopped = {
      id: ONE,
      profile_id: TWO,
      name: 'Lamps (OB-00000000)',
      targeting: 'auto',
      state: 'stopped',
      step: 'products',
      problem: 'refused_by_amazon',
      switched_on: false,
      campaign_id: null,
      created_at: '2026-12-26T09:00:00.000Z',
    };
    const page = { items: [stopped], page: 1, limit: 50, total: 1, totalCapped: false };
    expect(ok(responses[200], page)).toBe(true);
  });

  it('[ADS-2] a profile is picked once, and leaving one out is never silent', () => {
    const picked = { amazon_profile_id: '123', amazon_account_id: ONE };
    const { body } = setAmazonAdsProfiles;
    expect(body.parse({ profiles: [picked] }).delete_removed).toBe(false);
    expect(ok(body, { profiles: [picked, picked] })).toBe(false);
  });

  it('[AD-3] a rule has a condition, an action that fits what it changes, and both bid limits', () => {
    const rule = {
      profile_id: ONE,
      name: 'Dear keywords',
      applies_to: 'targets',
      campaign_ids: null,
      conditions: [{ metric: 'acos', is: 'above', value: 4_000 }],
      lookback_days: 14,
      action: { kind: 'bid_down', percent_bp: 1_000 },
      schedule: { kind: 'daily', time: '06:00' },
      max_change_bp: 2_000,
      min_bid_pence: 5,
      max_bid_pence: 200,
    };
    const { body } = createAdsRule;
    const budget = { kind: 'set_budget', amount_pence: 2_000 };
    const days = { kind: 'budget_days', days: [6, 7] };
    expect(ok(body, rule)).toBe(true);
    expect(ok(body, { ...rule, conditions: [] })).toBe(false);
    expect(ok(body, { ...rule, min_bid_pence: 201 })).toBe(false);
    expect(ok(body, { ...rule, action: budget })).toBe(false);
    expect(ok(body, { ...rule, action: budget, applies_to: 'campaigns' })).toBe(true);
    expect(ok(body, { ...rule, applies_to: 'campaigns' })).toBe(false);
    expect(ok(body, { ...rule, action: { kind: 'bid_up', percent_bp: 5_001 } })).toBe(false);
    expect(ok(body, { ...rule, schedule: { kind: 'daily', time: '24:00' } })).toBe(false);
    // A day-of-week budget has no condition, and only that kind may have none.
    const byDay = { ...rule, applies_to: 'campaigns', action: budget, schedule: days };
    expect(ok(body, { ...byDay, conditions: [] })).toBe(true);
    expect(ok(body, byDay)).toBe(false);
  });
});
