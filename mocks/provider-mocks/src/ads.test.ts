import { gunzipSync } from 'node:zlib';
import { addDays, londonDate } from '@omnibridge/core';
import { createLogger } from '@omnibridge/logger';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  ADS_ADVERTISER_ACCOUNT,
  ADS_ARCHIVED_LAST_DAY,
  ADS_CAMPAIGNS,
  ADS_GERMAN_PROFILE,
  ADS_REPORT_DATASETS,
  ADS_SECOND_UK_PROFILE,
  ADS_SKU_WITHOUT_LISTING,
  ADS_UK_PROFILE,
  adsReportRows,
  adsReportTotals,
  type AdsReportDataset,
} from './ads-data.ts';
import { dig } from './ads-account.ts';
import { accessToken, ScenarioStore, type Scenario } from './scenarios.ts';
import { buildMockServer } from './server.ts';

const V1 = '/amazon_ads/adsApi/v1';
const FIELDS: Record<AdsReportDataset, string[]> = {
  campaigns: ['date.value', 'campaign.id'],
  targets: ['date.value', 'campaign.id', 'adGroup.id', 'adGroupTarget.id', 'targeting.value'],
  search_terms: ['date.value', 'campaign.id', 'adGroupTarget.id', 'searchTerm.value'],
  products: ['date.value', 'campaign.id', 'ad.id', 'advertisedProductSku.value'],
};
const METRICS = ['budgetCurrency.value', 'metric.clicks', 'metric.totalCost', 'metric.sales'];
const today = londonDate(new Date());

describe('the Amazon Ads mock (T-1901)', () => {
  const scenarios = new ScenarioStore();
  let app: ReturnType<typeof buildMockServer>;
  let account = 'seller-1';
  const on = (scenario: Scenario, count?: number) => {
    scenarios.set('amazon_ads', account, scenario, count);
  };

  beforeEach(() => {
    account = 'seller-1';
    scenarios.clear();
    app = buildMockServer(createLogger({ service: 't', version: '0', level: 'silent' }), scenarios);
  });
  afterEach(async () => {
    await app.close();
  });

  const headers = (drop?: string) =>
    Object.fromEntries(
      Object.entries({
        authorization: `Bearer ${accessToken('amazon_ads', account)}`,
        'amazon-ads-clientid': 'synthetic-client-id',
        'amazon-advertising-api-clientid': 'synthetic-client-id',
        'amazon-advertising-api-scope': ADS_UK_PROFILE,
      }).filter(([name]) => name !== drop),
    );
  const post = async (path: string, payload: object, h = headers()) => {
    const res = await app.inject({ method: 'POST', url: `${V1}/${path}`, headers: h, payload });
    return { status: res.statusCode, body: res.json<unknown>() };
  };
  const list = (v: unknown, ...path: string[]): unknown[] => {
    const found = dig(v, ...path);
    return Array.isArray(found) ? found : [];
  };
  const pluck = (rows: unknown[], ...path: string[]) => rows.map((r) => dig(r, ...path));
  const query = (entity: string, product: string, more: object = {}) =>
    post(`query/${entity}`, {
      adProductFilter: { include: [product] },
      stateFilter: { include: ['ENABLED', 'PAUSED', 'ARCHIVED'] },
      ...more,
    });
  const profiles = async (access?: string) => {
    const res = await app.inject({
      url: `/amazon_ads/v2/profiles${access === undefined ? '' : `?accessLevel=${access}`}`,
      headers: headers(),
    });
    return pluck(res.json<unknown[]>(), 'profileId').map(String);
  };

  const ask = (dataset: AdsReportDataset, from: string, to: string, more: object = {}) =>
    post('create/reports', {
      accessRequestedAccounts: [{ advertiserAccountId: ADS_ADVERTISER_ACCOUNT }],
      reports: [
        {
          format: 'GZIP_JSON',
          periods: [{ datePeriod: { startDate: from, endDate: to } }],
          query: { fields: [...FIELDS[dataset], ...METRICS] },
          ...more,
        },
      ],
    });
  const reportId = (answer: { body: unknown }) =>
    String(dig(answer.body, 'success', '0', 'report', 'reportId'));
  const retrieve = async (id: string) =>
    dig((await post('retrieve/reports', { reportIds: [id] })).body, 'success', '0', 'report');
  const polls = (n: number) =>
    app.inject({ method: 'POST', url: '/_mock/ads/reports', payload: { polls: n } });
  const download = async (report: unknown, part = 0, h: Record<string, string> = {}) => {
    const url = new URL(
      String(dig(report, 'completedReportParts', String(part), 'url')),
      'http://mock.test',
    );
    const res = await app.inject({ url: url.pathname, headers: h });
    return { status: res.statusCode, raw: res.rawPayload };
  };
  const counts = async () => (await app.inject({ url: '/_mock/ads/reports' })).json<unknown>();
  const day = (n: number) => addDays(today, -n);

  it('[ADS-2] each consent code gives its own refresh token', async () => {
    const seen = new Set<unknown>();
    for (let i = 0; i < 2; i += 1) {
      const consent = await app.inject({
        url: '/amazon_ads/oauth2/authorize?state=s1&redirect_uri=https%3A%2F%2Fapp.example.test%2Fback',
      });
      const back = new URL(String(consent.headers.location));
      expect(back.searchParams.get('state')).toBe('s1');
      const token = await app.inject({
        method: 'POST',
        url: '/amazon_ads/auth/o2/token',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        payload: new URLSearchParams({
          grant_type: 'authorization_code',
          code: back.searchParams.get('code') ?? '',
          redirect_uri: 'https://app.example.test/back',
          client_id: 'id',
          client_secret: 'secret',
        }).toString(),
      });
      expect(token.statusCode).toBe(200);
      seen.add(dig(token.json<unknown>(), 'refresh_token'));
    }
    expect(seen.size).toBe(2);
  });

  it('[ADS-2] profiles: one UK profile, more for many-profiles, and view only', async () => {
    expect(await profiles()).toEqual([ADS_UK_PROFILE]);
    on('ads_view_only');
    expect(await profiles('edit')).toEqual([]);
    expect(await profiles('view')).toEqual([ADS_UK_PROFILE]);
    const change = { campaigns: [{ campaignId: ADS_CAMPAIGNS.auto, state: 'PAUSED' }] };
    expect((await post('update/campaigns', change)).status).toBe(403);
    account = 'many-profiles-1';
    expect(await profiles()).toEqual([ADS_UK_PROFILE, ADS_GERMAN_PROFILE, ADS_SECOND_UK_PROFILE]);
  });

  it('[ADS-2] advertiser accounts: an empty first page, then the one that names the profile', async () => {
    const first = (await post('query/advertiserAccounts', {})).body;
    expect(dig(first, 'advertiserAccounts')).toEqual([]);
    const nextToken = dig(first, 'nextToken');
    const second = (await post('query/advertiserAccounts', { nextToken })).body;
    expect(dig(second, 'nextToken')).toBeUndefined();
    expect(dig(second, 'advertiserAccounts', '0', 'advertiserAccountId')).toBe(
      ADS_ADVERTISER_ACCOUNT,
    );
    expect(dig(second, 'advertiserAccounts', '0', 'alternateIds', '0', 'profileId')).toBe(
      ADS_UK_PROFILE,
    );
    on('ads_no_advertiser_account');
    for (const global of [true, false]) {
      const filter = { isGlobalAccountFilter: { include: [global] } };
      const token = dig((await post('query/advertiserAccounts', filter)).body, 'nextToken');
      const page = await post('query/advertiserAccounts', { ...filter, nextToken: token });
      expect(page.status).toBe(200);
      expect(JSON.stringify(page.body)).not.toContain(ADS_UK_PROFILE);
    }
    expect(dig((await ask('campaigns', day(2), day(1))).body, 'code')).toBe('400026');
  });

  it('[ADS-3] a query needs the v1 client ID, a profile of its own and one ad product', async () => {
    const body = { adProductFilter: { include: ['SPONSORED_PRODUCTS'] } };
    const status = async (h: Record<string, string>) =>
      (await post('query/campaigns', body, h)).status;
    expect(await status(headers('amazon-ads-clientid'))).toBe(401);
    expect(await status(headers('authorization'))).toBe(401);
    expect(await status(headers('amazon-advertising-api-scope'))).toBe(400);
    expect(await status({ ...headers(), 'amazon-advertising-api-scope': '999' })).toBe(401);
    expect(await status(headers('amazon-advertising-api-clientid'))).toBe(200);
    const two = { adProductFilter: { include: ['SPONSORED_PRODUCTS', 'SPONSORED_BRANDS'] } };
    expect((await post('query/campaigns', two)).status).toBe(400);
    expect((await query('campaigns', 'SPONSORED_BRANDS', { maxResults: 101 })).status).toBe(400);
    expect((await query('campaigns', 'SPONSORED_BRANDS', { oddFilter: {} })).status).toBe(400);
  });

  it('[ADS-3] campaigns page by page, by state and by name', async () => {
    const ids: unknown[] = [];
    let nextToken: unknown;
    let pages = 0;
    do {
      const { body } = await query('campaigns', 'SPONSORED_PRODUCTS', {
        maxResults: 3,
        ...(nextToken === undefined ? {} : { nextToken }),
      });
      ids.push(...pluck(list(body, 'campaigns'), 'campaignId'));
      nextToken = dig(body, 'nextToken');
      pages += 1;
    } while (nextToken !== undefined);
    expect(pages).toBe(2);
    const { auto, manual, archived, longName, brandDaily, brandLifetime } = ADS_CAMPAIGNS;
    expect(ids).toEqual([auto, manual, archived, longName]);

    const names = pluck(
      list((await query('campaigns', 'SPONSORED_PRODUCTS')).body, 'campaigns'),
      'name',
    ).map(String);
    expect(Math.max(...names.map((n) => n.length))).toBe(128);
    const named = async (text: string, how: string) => {
      const nameFilter = { include: [text], queryTermMatchType: how };
      const { body } = await query('campaigns', 'SPONSORED_PRODUCTS', { nameFilter });
      return pluck(list(body, 'campaigns'), 'campaignId');
    };
    expect(await named('Mock bowls - auto', 'EXACT_MATCH')).toEqual([auto]);
    expect(await named('Mock bowls', 'EXACT_MATCH')).toEqual([]);
    expect(await named('mock bowls', 'BROAD_MATCH')).toEqual([auto, manual]);

    const brands = list((await query('campaigns', 'SPONSORED_BRANDS')).body, 'campaigns');
    expect(pluck(brands, 'campaignId')).toEqual([brandDaily, brandLifetime]);
    expect(pluck(brands, 'budgets', '0', 'recurrenceTimePeriod')).toEqual(['DAILY', 'LIFETIME']);
    const display = (await query('campaigns', 'SPONSORED_DISPLAY')).body;
    expect(dig(display, 'campaigns', '0', 'budgets', '0')).not.toHaveProperty(
      'recurrenceTimePeriod',
    );
  });

  it('[ADS-3] a next page asked for with other filters is refused', async () => {
    const first = await query('campaigns', 'SPONSORED_PRODUCTS', { maxResults: 1 });
    const nextToken = dig(first.body, 'nextToken');
    const other = { maxResults: 1, nextToken, stateFilter: { include: ['ENABLED'] } };
    expect((await query('campaigns', 'SPONSORED_PRODUCTS', other)).status).toBe(400);
  });

  it('[ADS-3] targets of both kinds, negatives at both levels, and ads by SKU', async () => {
    const all = list((await query('targets', 'SPONSORED_PRODUCTS')).body, 'targets');
    const of = (campaignId: string) => all.filter((t) => dig(t, 'campaignId') === campaignId);
    expect(new Set(pluck(of(ADS_CAMPAIGNS.auto), 'targetType'))).toEqual(new Set(['THEME']));
    const words = of(ADS_CAMPAIGNS.manual).filter((t) => dig(t, 'negative') === false);
    expect(pluck(words, 'targetDetails', 'keywordTarget', 'matchType')).toEqual([
      'EXACT',
      'PHRASE',
      'BROAD',
      undefined,
    ]);
    const { body } = await query('targets', 'SPONSORED_PRODUCTS', {
      negativeFilter: { include: [true] },
    });
    expect(pluck(list(body, 'targets'), 'targetLevel')).toEqual(['AD_GROUP', 'CAMPAIGN']);
    expect(dig(body, 'targets', '1')).not.toHaveProperty('adGroupId');
    expect(JSON.stringify((await query('ads', 'SPONSORED_PRODUCTS')).body)).toContain(
      ADS_SKU_WITHOUT_LISTING,
    );
  });

  const budgets = (value: unknown, period?: string) => [
    {
      budgetType: 'MONETARY',
      ...(period === undefined ? {} : { recurrenceTimePeriod: period }),
      budgetValue: { monetaryBudgetValue: { monetaryBudget: { value } } },
    },
  ];
  const codes = (body: unknown) =>
    list(body, 'error').map((e) => [dig(e, 'index'), dig(e, 'errors', '0', 'code')]);
  const one = async (campaignId: string) => {
    const include = [campaignId];
    const { body } = await query('campaigns', 'SPONSORED_PRODUCTS', {
      campaignIdFilter: { include },
    });
    return dig(body, 'campaigns', '0');
  };

  it('[ADS-7] an update is seen in the next query, item by item, and moves the time', async () => {
    const before = await one(ADS_CAMPAIGNS.auto);
    const { status, body } = await post('update/campaigns', {
      campaigns: [
        { campaignId: ADS_CAMPAIGNS.auto, state: 'PAUSED', budgets: budgets(12.5, 'DAILY') },
        { campaignId: 'unknown', state: 'PAUSED' },
        { campaignId: ADS_CAMPAIGNS.archived, state: 'ENABLED' },
        { campaignId: ADS_CAMPAIGNS.manual, budgets: budgets(0.99, 'DAILY') },
        { campaignId: ADS_CAMPAIGNS.auto, state: 'ENABLED' },
      ],
    });
    expect(status).toBe(207);
    expect(pluck(list(body, 'success'), 'index')).toEqual([0]);
    expect(codes(body)).toEqual([
      [1, 'RESOURCE_ID_NOT_FOUND'],
      [2, 'ARCHIVED_RESOURCE_CANNOT_EDIT'],
      [3, 'FIELD_VALUE_IS_BELOW_MINIMUM_LIMIT'],
      [4, 'DUPLICATE_RESOURCE_ID_FOUND'],
    ]);
    const after = await one(ADS_CAMPAIGNS.auto);
    expect(dig(after, 'state')).toBe('PAUSED');
    expect(dig(after, 'budgets', '0', 'budgetValue')).toEqual({
      monetaryBudgetValue: { monetaryBudget: { value: 12.5, currencyCode: 'GBP' } },
    });
    const at = String(dig(after, 'lastUpdatedDateTime'));
    expect(at > String(dig(before, 'lastUpdatedDateTime'))).toBe(true);
    // The same values again change nothing.
    await post('update/campaigns', {
      campaigns: [{ campaignId: ADS_CAMPAIGNS.auto, state: 'PAUSED' }],
    });
    expect(dig(await one(ADS_CAMPAIGNS.auto), 'lastUpdatedDateTime')).toBe(at);
    // Another account has its own state.
    account = 'seller-2';
    expect(dig(await one(ADS_CAMPAIGNS.auto), 'state')).toBe('ENABLED');
  });

  it('[ADS-7] budgets keep the period of their campaign, and brands take 10 at a time', async () => {
    const change = async (campaignId: string, sent: unknown) =>
      codes((await post('update/campaigns', { campaigns: [{ campaignId, budgets: sent }] })).body);
    const { brandLifetime, display } = ADS_CAMPAIGNS;
    expect(await change(brandLifetime, budgets(600, 'LIFETIME'))).toEqual([]);
    expect(await change(brandLifetime, budgets(99, 'LIFETIME'))).toEqual([
      [0, 'FIELD_VALUE_IS_BELOW_MINIMUM_LIMIT'],
    ]);
    expect(await change(brandLifetime, budgets(600, 'DAILY'))).toEqual([
      [0, 'FIELD_VALUE_CANNOT_EDIT'],
    ]);
    expect(await change(display, budgets(20))).toEqual([]);
    expect(await change(display, budgets(20, 'DAILY'))).toEqual([[0, 'BAD_REQUEST']]);
    const campaigns = Array.from({ length: 11 }, () => ({
      campaignId: brandLifetime,
      state: 'PAUSED',
    }));
    expect((await post('update/campaigns', { campaigns })).status).toBe(400);
  });

  it('[ADS-7] a whole campaign is made; a repeated name or keyword is refused', async () => {
    const adProduct = 'SPONSORED_PRODUCTS';
    const campaign = {
      adProduct,
      name: 'Mock new [ob-1]',
      state: 'PAUSED',
      startDateTime: new Date().toISOString(),
      marketplaceScope: 'SINGLE_MARKETPLACE',
      autoCreationSettings: { autoCreateTargets: true },
      budgets: budgets(10, 'DAILY'),
    };
    const made = await post('create/campaigns', {
      campaigns: [
        campaign,
        campaign,
        { ...campaign, name: 'Mock old', startDateTime: '2026-01-01T00:00:00Z' },
      ],
    });
    expect(codes(made.body)).toEqual([
      [1, 'FIELD_VALUE_NOT_UNIQUE'],
      [2, 'DATE_CANNOT_BE_IN_PAST'],
    ]);
    const campaignId = dig(made.body, 'success', '0', 'campaign', 'campaignId');
    const group = await post('create/adGroups', {
      adGroups: [{ adProduct, campaignId, name: 'G', state: 'ENABLED', bid: { defaultBid: 0.35 } }],
    });
    const adGroupId = dig(group.body, 'success', '0', 'adGroup', 'adGroupId');
    const themes = await query('targets', adProduct, { adGroupIdFilter: { include: [adGroupId] } });
    expect(list(themes.body, 'targets')).toHaveLength(4);

    const ad = (productId: string) => ({
      adProduct,
      adType: 'PRODUCT_AD',
      adGroupId,
      state: 'ENABLED',
      creative: {
        productCreative: {
          productCreativeSettings: { advertisedProduct: { productIdType: 'SKU', productId } },
        },
      },
    });
    const ads = await post('create/ads', {
      ads: [ad('MOCK-SKU-1'), ad('MOCK-SKU-1'), ad('MOCK-BAD-1')],
    });
    expect(codes(ads.body)).toEqual([
      [1, 'FIELD_VALUE_NOT_UNIQUE'],
      [2, 'PRODUCT_INELIGIBLE'],
    ]);

    const word = (keyword: string, matchType: string, more: object) => ({
      adProduct,
      state: 'ENABLED',
      targetType: 'KEYWORD',
      negative: false,
      targetDetails: { keywordTarget: { keyword, matchType } },
      ...more,
    });
    const targets = await post('create/targets', {
      targets: [
        word('mock cup', 'EXACT', { adGroupId, bid: { bid: 0.4 } }),
        word('Mock Cup', 'EXACT', { adGroupId, bid: { bid: 0.5 } }),
        word('mock cup', 'PHRASE', { adGroupId, bid: { bid: 0.01 } }),
        word('mock cup', 'PHRASE', { adGroupId, bid: { bid: 1000.01 } }),
        word('mock cup', 'PHRASE', { adGroupId, bid: { bid: 0.405 } }),
        word('one two three four five', 'PHRASE', { adGroupId, negative: true }),
        word('free', 'EXACT', { campaignId, negative: true }),
        word('free', 'EXACT', { campaignId, adGroupId, negative: true }),
      ],
    });
    expect(codes(targets.body)).toEqual([
      [1, 'FIELD_VALUE_NOT_UNIQUE'],
      [2, 'FIELD_VALUE_IS_BELOW_MINIMUM_LIMIT'],
      [3, 'FIELD_VALUE_IS_ABOVE_MAXIMUM_LIMIT'],
      [4, 'FIELD_VALUE_IS_INVALID'],
      [5, 'FIELD_SIZE_IS_ABOVE_MAXIMUM_LIMIT'],
      [7, 'BAD_REQUEST'],
    ]);
    expect(pluck(list(targets.body, 'success'), 'target', 'targetLevel')).toEqual([
      'AD_GROUP',
      'CAMPAIGN',
    ]);
  });

  it('[ADS-7] a refused item, an item left out of the answer, and a lost answer', async () => {
    const { auto, manual } = ADS_CAMPAIGNS;
    const both = (state: string) =>
      post('update/campaigns', {
        campaigns: [
          { campaignId: auto, state },
          { campaignId: manual, state },
        ],
      });
    const states = async () => [dig(await one(auto), 'state'), dig(await one(manual), 'state')];
    on('ads_edit_refused', 1);
    const refused = await both('PAUSED');
    expect(codes(refused.body)).toEqual([[0, 'ACTION_NOT_SUPPORTED']]);
    expect(await states()).toEqual(['ENABLED', 'PAUSED']);
    on('ads_edit_silent', 1);
    const silent = await both('PAUSED');
    expect(codes(silent.body)).toEqual([]);
    expect(pluck(list(silent.body, 'success'), 'index')).toEqual([1]);
    expect(await states()).toEqual(['ENABLED', 'PAUSED']);
    on('lost_answer', 1);
    expect((await both('PAUSED')).status).toBe(502);
    expect(await states()).toEqual(['PAUSED', 'PAUSED']);
  });

  it('[ADS-4] a report waits, runs, is ready, and its file has the rows of the helper', async () => {
    const made = await ask('campaigns', day(3), day(1));
    expect(made.status).toBe(207);
    const id = reportId(made);
    expect(dig(await retrieve(id), 'status')).toBe('PENDING');
    expect(dig(await retrieve(id), 'status')).toBe('PROCESSING');
    const ready = await retrieve(id);
    expect(dig(ready, 'status')).toBe('COMPLETED');
    const file = await download(ready);
    expect(file.status).toBe(200);
    const rows = JSON.parse(gunzipSync(file.raw).toString('utf8')) as unknown[];
    const expected = adsReportRows('campaigns', day(3), day(1));
    expect(pluck(rows, 'metric.totalCost')).toEqual(pluck(expected, 'metric.totalCost'));
    expect(Object.keys(rows[0] as object)).toEqual([...FIELDS.campaigns, ...METRICS]);
    // Our token must not go to the link.
    expect((await download(ready, 0, { authorization: 'Bearer x' })).status).toBe(400);
    // Another account does not know the report.
    account = 'seller-2';
    expect((await post('retrieve/reports', { reportIds: [id] })).status).toBe(404);
  });

  it('[ADS-4] every list can be asked for; a partitioned file has two parts of lines', async () => {
    await polls(0);
    for (const dataset of ADS_REPORT_DATASETS) {
      const report = await retrieve(
        reportId(await ask(dataset, day(2), day(1), { format: 'PARTITIONED_GZIP_JSON' })),
      );
      const parts = [await download(report, 0), await download(report, 1)];
      const lines = parts.flatMap((p) => gunzipSync(p.raw).toString('utf8').trim().split('\n'));
      expect(lines).toHaveLength(adsReportRows(dataset, day(2), day(1)).length);
    }
  });

  it('[ADS-4] one report at a time over all accounts, counted for the tests', async () => {
    const first = reportId(await ask('campaigns', day(1), day(1)));
    account = 'seller-2';
    expect((await ask('campaigns', day(1), day(1))).status).toBe(429);
    account = 'seller-1';
    await polls(0);
    await retrieve(first);
    account = 'seller-2';
    const second = reportId(await ask('targets', day(1), day(1)));
    expect(await counts()).toEqual({ created: 2, maxRunning: 1, refusedBusy: 1 });
    expect((await post('delete/reports', { reportIds: [second] })).status).toBe(207);
    expect((await ask('targets', day(1), day(1))).status).toBe(207);
    await app.inject({ method: 'DELETE', url: '/_mock/ads/reports' });
    expect(await counts()).toEqual({ created: 0, maxRunning: 0, refusedBusy: 0 });
  });

  it('[ADS-4] a wrong request is refused with the code of Amazon', async () => {
    const code = async (from: string, to: string, more: object = {}) =>
      dig((await ask('campaigns', from, to, more)).body, 'code');
    const fields = (...names: string[]) => ({ query: { fields: names } });
    const [a, b] = [day(2), day(1)];
    const base = ['date.value', 'campaign.id', 'metric.clicks'];
    expect(await code(b, a)).toBe('400007');
    expect(await code(b, addDays(today, 1))).toBe('400009');
    expect(await code(day(120), day(0))).toBe('400001');
    expect(await code(day(800), day(790))).toBe('400025');
    expect(await code(a, b, { format: 'XML' })).toBe('400017');
    expect(await code(a, b, fields(...base, 'adProduct.value'))).toBe('400005');
    expect(await code(a, b, fields(...base, 'metric.clicks'))).toBe('400011');
    expect(await code(a, b, fields(...base, 'metric.sales'))).toBe('400006');
    expect(await code(a, b, fields('date.value', 'campaign.id'))).toBe('400014');
    expect(await code(a, b, fields('date.value', 'metric.clicks'))).toBe('400100');
    expect(await code(a, b, fields('campaign.id', 'metric.clicks'))).toBe('400016');
    expect(await code(a, b, fields(...base, 'searchTerm.value', 'ad.id'))).toBe('400004');
    expect(await counts()).toEqual({ created: 0, maxRunning: 0, refusedBusy: 0 });
    expect((await ask('campaigns', day(119), day(0))).status).toBe(207);
  });

  it('[ADS-4] reports that fail, are too large, blanked, in another format or not allowed', async () => {
    await polls(0);
    const get = async (from: string, to: string) =>
      retrieve(reportId(await ask('campaigns', from, to)));
    on('ads_report_failed', 1);
    expect(dig(await get(day(2), day(1)), 'failureCode')).toBe('001');
    expect(dig(await get(day(2), day(1)), 'status')).toBe('COMPLETED');
    on('ads_report_too_large');
    expect(dig(await get(day(31), day(1)), 'failureCode')).toBe('002');
    expect(dig(await get(day(30), day(1)), 'status')).toBe('COMPLETED');
    on('ads_report_blanked');
    const blanked = await get(day(2), day(1));
    expect(dig(blanked, 'warnings', '0', 'warningCodes')).toEqual(['NO_PERMISSION']);
    const rows = JSON.parse(gunzipSync((await download(blanked)).raw).toString()) as unknown[];
    expect(new Set(pluck(rows, 'metric.sales'))).toEqual(new Set([null]));
    on('ads_report_changed_format');
    const changed = await download(await get(day(2), day(1)));
    expect(gunzipSync(changed.raw).toString()).not.toContain('campaign.id');
    on('ads_no_reports');
    expect((await ask('campaigns', day(2), day(1))).status).toBe(403);
    on('rate_limit_storm', 1);
    expect((await ask('campaigns', day(2), day(1))).status).toBe(429);
    on('revoked');
    expect((await ask('campaigns', day(2), day(1))).status).toBe(401);
  });

  it('[ADS-6] the parts of a campaign never add up to more than the campaign', () => {
    const { auto, manual, brandDaily, display, archived, foreign } = ADS_CAMPAIGNS;
    const spend = (dataset: AdsReportDataset, date: string, id: string) =>
      adsReportTotals(dataset, date, date, id);
    for (let d = '2026-11-01'; d <= '2026-12-10'; d = addDays(d, 1)) {
      for (const id of [auto, manual, brandDaily, display]) {
        const whole = spend('campaigns', d, id);
        const targets = spend('targets', d, id);
        const products = spend('products', d, id);
        const terms = spend('search_terms', d, id);
        expect(targets).toEqual(whole);
        expect(products.spendPence).toBeLessThanOrEqual(whole.spendPence);
        expect(products.salesPence).toBeLessThanOrEqual(whole.salesPence);
        expect(terms.salesPence).toBeLessThanOrEqual(targets.salesPence);
        expect(terms.spendPence <= targets.spendPence).toBe(true);
        if (targets.spendPence > 0) expect(terms.spendPence).toBeLessThan(targets.spendPence);
      }
    }
    const month = ['2026-11-01', '2026-11-30'] as const;
    expect(adsReportTotals('products', ...month, auto).salesPence).toBeGreaterThan(0);
    const products = adsReportRows('products', ...month);
    const brand = products.filter((r) => r['campaign.id'] === brandDaily);
    expect(new Set(pluck(brand, 'advertisedProductSku.value'))).toEqual(new Set([null]));
    // Euros are in the file, and no total counts them.
    expect(products.some((r) => r['budgetCurrency.value'] === 'EUR')).toBe(true);
    expect(adsReportTotals('campaigns', ...month, foreign).clicks).toBe(0);
    const after = addDays(ADS_ARCHIVED_LAST_DAY, 1);
    expect(spend('campaigns', ADS_ARCHIVED_LAST_DAY, archived).impressions).toBeGreaterThan(0);
    expect(spend('campaigns', after, archived).impressions).toBe(0);
  });
});
