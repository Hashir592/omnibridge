import { Secret } from '@omnibridge/crypto';
import {
  AuthFailed,
  consentUrl,
  EgressRefused,
  ProviderHttp,
  ProviderParserError,
  ProviderRejected,
  ProviderUnavailable,
  RateLimited,
} from '@omnibridge/provider-kit';
import { gzipSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { ADS_CONSENT, createAdsAdapter, type AdsDataset } from './index.ts';
import { reportPartText } from './report-file.ts';
import { penceFromDecimal, quoteIds } from './values.ts';

interface Sent {
  url: URL;
  method: string;
  headers: Headers;
  body: string;
}

const NOW = new Date('2026-12-25T10:00:00Z');
const token = { token: new Secret('Atza-access'), expiresAt: NOW };
const FILE_URL = 'http://mocks.test/files/part-1';

type Body = string | Buffer | object;
/** An adapter whose one answer is given, and what it sent. */
function ads(body: Body, status = 200, headers: Record<string, string> = {}) {
  const sent: Sent[] = [];
  const http = new ProviderHttp({
    mode: 'mock',
    mocksUrl: 'http://mocks.test/',
    fetch: (url, init) => {
      sent.push({
        url: new URL(url instanceof Request ? url.url : url),
        method: init?.method ?? 'GET',
        headers: new Headers(init?.headers),
        body: typeof init?.body === 'string' ? init.body : '',
      });
      const raw =
        typeof body === 'string'
          ? body
          : Buffer.isBuffer(body)
            ? new Uint8Array(body)
            : JSON.stringify(body);
      return Promise.resolve(new Response(raw, { status, headers }));
    },
  });
  const adapter = createAdsAdapter({
    http,
    clientId: new Secret('client-1'),
    clientSecret: new Secret('secret-1'),
    now: () => NOW,
  });
  const only = (): Sent => {
    expect(sent).toHaveLength(1);
    const [one] = sent;
    if (one === undefined) throw new Error('nothing was sent');
    return one;
  };
  return { adapter, only, json: () => JSON.parse(only().body) as unknown };
}

const caught = async (work: Promise<unknown>): Promise<unknown> => {
  try {
    await work;
  } catch (err) {
    return err;
  }
  throw new Error('it did not fail');
};
const rejected = (code: string): unknown =>
  expect.objectContaining({ name: 'ProviderRejected', code });

describe('values', () => {
  it('[ADS-4] turns pounds into pence by their text, half-up past two decimals', () => {
    const cases: [string, number | undefined][] = [
      ['0', 0],
      ['0.1', 10],
      ['12', 1200],
      ['10.005', 1001],
      ['10.0049', 1000],
      ['1.115', 112],
      ['0.005', 1],
      ['0.004', 0],
      ['1e-7', 0],
      ['5e-3', 1],
      ['1.5e2', 15000],
      ['1e+21', undefined],
      ['-0.01', undefined],
      ['1,000', undefined],
      ['', undefined],
      ['NaN', undefined],
    ];
    for (const [text, pence] of cases)
      expect([text, penceFromDecimal(text)]).toEqual([text, pence]);
  });

  it('[ADS-4] quotes bare IDs only, never a word that looks like one', () => {
    const tricky = JSON.stringify({ 'searchTerm.value': '"campaign.id": 123,', n: 5 });
    expect(quoteIds(tricky)).toBe(tricky);
    expect(quoteIds('{"campaign.id" : 9223372036854775807,"metric.clicks":3}')).toBe(
      '{"campaign.id" : "9223372036854775807","metric.clicks":3}',
    );
  });
});

describe('sign-in and accounts', () => {
  it('[ADS-2] has a consent page in every mode', () => {
    expect(consentUrl('live', 'amazon_ads')?.href).toBe('https://eu.account.amazon.com/ap/oa');
    expect(consentUrl('sandbox', 'amazon_ads')?.href).toBe('https://eu.account.amazon.com/ap/oa');
    expect(consentUrl('mock', 'amazon_ads', 'http://mocks.test')?.pathname).toBe(
      '/amazon_ads/oauth2/authorize',
    );
    expect(ADS_CONSENT.scope).toBe('advertising::campaign_management');
  });

  it('[ADS-2] exchanges the code with the same redirect, and knows no end date', async () => {
    const t = ads({ access_token: 'Atza-1', expires_in: 3600, refresh_token: 'Atzr-1' });
    const grant = await t.adapter.exchangeCode('CODE', 'https://app.example.test/cb');
    expect(grant.refreshToken.reveal()).toBe('Atzr-1');
    expect(grant.refreshTokenExpiresAt).toBeNull();
    expect(grant.expiresAt).toEqual(new Date('2026-12-25T11:00:00Z'));
    expect(t.only().url.pathname).toBe('/amazon_ads/auth/o2/token');
    expect(Object.fromEntries(new URLSearchParams(t.only().body))).toEqual({
      grant_type: 'authorization_code',
      code: 'CODE',
      redirect_uri: 'https://app.example.test/cb',
      client_id: 'client-1',
      client_secret: 'secret-1',
    });
  });

  it('[ADS-2] a refused code is a rejection, not a failed sign-in', async () => {
    for (const error of ['invalid_grant', 'invalid_request']) {
      const err = await caught(ads({ error }, 400).adapter.exchangeCode('x', 'https://a.test/'));
      expect(err).toBeInstanceOf(ProviderRejected);
    }
    const noRefresh = ads({ access_token: 'a', expires_in: 1 });
    await expect(noRefresh.adapter.exchangeCode('x', 'https://a.test/')).rejects.toThrow(
      'refresh_token',
    );
  });

  it('[ADS-2] still tells a dead refresh token from other refusals', async () => {
    const dead = await caught(
      ads({ error: 'invalid_grant' }, 400).adapter.authenticate(new Secret('r')),
    );
    expect(dead).toMatchObject({ name: 'AuthFailed', revoked: true });
    await expect(
      ads({ error: 'other' }, 400).adapter.authenticate(new Secret('r')),
    ).rejects.toEqual(rejected('http_400'));
  });

  it('[ADS-2] keeps UK profiles in pounds, with every digit of a 19-digit ID', async () => {
    const t = ads(
      `[{"profileId":9223372036854775807,"countryCode":"UK","currencyCode":"GBP","accountInfo":{"id":"A2X","type":"seller","name":"Demo"}},
        {"profileId": 123456789012345678 ,"countryCode":"GB","currencyCode":"GBP","accountInfo":{"id":"V1","type":"vendor"}},
        {"profileId":3,"countryCode":"DE","currencyCode":"EUR"},
        {"profileId":4,"countryCode":"UK","currencyCode":"EUR"},
        {"profileId":5}]`,
    );
    expect(await t.adapter.profilesFor(token, 'view')).toEqual([
      { profileId: '9223372036854775807', name: 'Demo', sellerId: 'A2X' },
      { profileId: '123456789012345678', name: null, sellerId: null },
    ]);
    const { url, headers } = t.only();
    expect(url.pathname + url.search).toBe('/amazon_ads/v2/profiles?accessLevel=view');
    expect(headers.get('authorization')).toBe('Bearer Atza-access');
    expect(headers.get('amazon-advertising-api-clientid')).toBe('client-1');
    expect(headers.has('amazon-advertising-api-scope')).toBe(false);
  });

  it('[ADS-2] an empty page of accounts can still have a next one', async () => {
    const empty = ads({ advertiserAccounts: [], nextToken: 'n2' });
    expect(await empty.adapter.advertiserAccounts(token)).toEqual({ items: [], next: 'n2' });
    expect(empty.json()).toEqual({ isGlobalAccountFilter: { include: [true] }, maxResults: 100 });

    const last = ads({
      advertiserAccounts: [
        {
          advertiserAccountId: 'amzn1.ads-account.g.x',
          alternateIds: [{ countryCode: 'GB', profileId: '22' }, { dspAdvertiserId: '5' }],
        },
        { advertiserAccountId: 'amzn1.ads-account.g.y' },
      ],
    });
    expect(await last.adapter.advertiserAccounts(token, 'n2')).toEqual({
      items: [
        { advertiserAccountId: 'amzn1.ads-account.g.x', profileIds: ['22'] },
        { advertiserAccountId: 'amzn1.ads-account.g.y', profileIds: [] },
      ],
      next: undefined,
    });
    expect(last.json()).toMatchObject({ nextToken: 'n2' });
    expect(last.only().headers.get('amazon-ads-clientid')).toBe('client-1');
  });
});

const budget = (value: number, currencyCode = 'GBP', recurrenceTimePeriod = 'DAILY') => [
  {
    recurrenceTimePeriod,
    budgetValue: { monetaryBudgetValue: { monetaryBudget: { value, currencyCode } } },
  },
];
const campaign = {
  campaignId: '111',
  name: 'Hoses',
  state: 'PAUSED',
  startDateTime: '2026-06-30T23:30:00Z',
  autoCreationSettings: { autoCreateTargets: true },
  budgets: budget(10.5),
  optimizations: { bidSettings: { bidStrategy: 'SALES_DOWN_ONLY' } },
};

describe('campaigns, ad groups and targets', () => {
  it('[ADS-3] reads a campaign, its days in London time', async () => {
    const t = ads({
      campaigns: [
        campaign,
        {
          ...campaign,
          autoCreationSettings: { autoCreateTargets: false },
          endDateTime: '2026-12-31T23:59:59Z',
          budgets: budget(5, 'EUR'),
          optimizations: { bidSettings: { bidStrategy: 'SOMETHING_NEW' } },
        },
      ],
      nextToken: 'n2',
    });
    const page = await t.adapter.campaigns(token, '22', 'sponsored_products');
    expect(page.next).toBe('n2');
    expect(page.items).toEqual([
      {
        id: '111',
        name: 'Hoses',
        adProduct: 'sponsored_products',
        targeting: 'auto',
        state: 'paused',
        budget: { period: 'daily', pence: 1050 },
        startDate: '2026-07-01',
        endDate: null,
        bidStrategy: 'down_only',
      },
      expect.objectContaining({
        targeting: 'manual',
        budget: null,
        endDate: '2026-12-31',
        bidStrategy: null,
      }),
    ]);
    const { url, headers, method } = t.only();
    expect([method, url.pathname]).toEqual(['POST', '/amazon_ads/adsApi/v1/query/campaigns']);
    expect(headers.get('amazon-advertising-api-scope')).toBe('22');
    expect(headers.get('amazon-ads-clientid')).toBe('client-1');
    expect(t.json()).toEqual({
      adProductFilter: { include: ['SPONSORED_PRODUCTS'] },
      stateFilter: { include: ['ENABLED', 'PAUSED', 'ARCHIVED'] },
      maxResults: 1000,
    });
  });

  it('[ADS-3] sends the page and the page size of the ad product; a lifetime budget is one', async () => {
    const t = ads({ campaigns: [{ ...campaign, budgets: budget(100, 'GBP', 'LIFETIME') }] });
    const page = await t.adapter.campaigns(token, '22', 'sponsored_brands', 'n2');
    expect(page.items[0]).toMatchObject({
      targeting: null,
      budget: { period: 'lifetime', pence: 10000 },
    });
    expect(page.next).toBeUndefined();
    expect(t.json()).toMatchObject({ maxResults: 100, nextToken: 'n2' });
    const targets = ads({ targets: [] });
    await targets.adapter.targets(token, '22', 'sponsored_display');
    expect(targets.json()).toMatchObject({ maxResults: 5000 });
  });

  it('[ADS-3] an unknown state stops the page, and the error names the field only', async () => {
    const t = ads({ campaigns: [{ ...campaign, state: 'SLEEPING' }] });
    const err = await caught(t.adapter.campaigns(token, '22', 'sponsored_products'));
    expect(err).toBeInstanceOf(ProviderParserError);
    expect(String(err)).toContain('campaigns[].state');
    expect(String(err)).not.toContain('SLEEPING');
  });

  it('[ADS-3] a default bid is null without one or in another currency', async () => {
    const group = { adGroupId: '2', campaignId: '1', name: 'G', state: 'ENABLED' };
    const t = ads({
      adGroups: [
        { ...group, bid: { defaultBid: 0.35, currencyCode: 'GBP' } },
        { ...group, bid: { defaultBid: 0.35, currencyCode: 'EUR' } },
        group,
      ],
    });
    const page = await t.adapter.adGroups(token, '22', 'sponsored_products');
    expect(page.items.map((g) => g.defaultBidPence)).toEqual([35, null, null]);
    expect(t.only().url.pathname).toBe('/amazon_ads/adsApi/v1/query/adGroups');
  });

  const target = {
    targetId: '3',
    campaignId: '1',
    adGroupId: '2',
    targetLevel: 'AD_GROUP',
    negative: false,
    state: 'ENABLED',
    targetType: 'KEYWORD',
    bid: { bid: 0.4, currencyCode: 'GBP' },
    targetDetails: { keywordTarget: { keyword: 'garden hose', matchType: 'PHRASE' } },
  };

  it('[ADS-3] reads every kind of target; a new kind does not stop the page', async () => {
    const t = ads({
      targets: [
        target,
        { ...target, negative: true },
        { ...target, targetLevel: 'CAMPAIGN', negative: true },
        {
          ...target,
          targetType: 'THEME',
          targetDetails: { themeTarget: { matchType: 'KEYWORDS_CLOSE_MATCH' } },
        },
        {
          ...target,
          targetType: 'PRODUCT',
          targetDetails: { productTarget: { product: { productId: 'B0EXAMPLE1' } } },
        },
        {
          ...target,
          targetType: 'PRODUCT_CATEGORY',
          targetDetails: {
            productCategoryTarget: {
              productCategoryRefinement: { productCategoryRefinement: { productCategoryId: '77' } },
            },
          },
        },
        { ...target, targetType: 'HOLOGRAM', targetDetails: { hologramTarget: {} } },
      ],
    });
    const page = await t.adapter.targets(token, '22', 'sponsored_products');
    expect(page.setAside).toEqual([]);
    expect(page.items[0]).toEqual({
      id: '3',
      campaignId: '1',
      adGroupId: '2',
      negative: false,
      kind: 'keyword',
      text: 'garden hose',
      matchType: 'phrase',
      state: 'enabled',
      bidPence: 40,
    });
    expect(page.items[1]).toMatchObject({ negative: true, adGroupId: '2', bidPence: null });
    expect(page.items[2]).toMatchObject({ negative: true, adGroupId: null });
    expect(page.items.slice(3).map((x) => [x.kind, x.text, x.matchType])).toEqual([
      ['auto', 'keywords_close_match', null],
      ['product', 'B0EXAMPLE1', null],
      ['category', '77', null],
      ['other', 'hologram', null],
    ]);
  });

  it('[ADS-3] a target without a place is counted, never guessed', async () => {
    const noCampaign = { ...target, campaignId: undefined };
    const noGroup = { ...target, adGroupId: undefined };
    const t = ads({
      targets: [
        noCampaign,
        noGroup,
        { ...noCampaign, targetLevel: 'CAMPAIGN' },
        { ...target, targetLevel: 'PLANET' },
        target,
      ],
    });
    const page = await t.adapter.targets(token, '22', 'sponsored_products');
    // The ad group says which campaign it is.
    expect(page.items.map((x) => [x.campaignId, x.adGroupId])).toEqual([
      [null, '2'],
      ['1', '2'],
    ]);
    expect(page.setAside).toEqual(Array(3).fill({ externalId: '3', reason: 'unreadable' }));
  });
});

const ask = {
  advertiserAccountId: 'amzn1.ads-account.g.x',
  dataset: 'campaigns',
  from: '2026-12-01',
  to: '2026-12-24',
} as const;
const report = (fields: object) => ({ error: null, success: [{ index: 0, report: fields }] });
const failed = (...errors: object[]) => ({ success: [], error: [{ index: 0, errors }] });

describe('asking for a report', () => {
  it('[ADS-4] asks for one account, one period, and names in one fixed form', async () => {
    const t = ads(report({ reportId: 'r1', status: 'PENDING' }), 207);
    expect(await t.adapter.requestReport(token, ask)).toBe('r1');
    expect(t.only().url.pathname).toBe('/amazon_ads/adsApi/v1/create/reports');
    expect(t.only().headers.has('amazon-advertising-api-scope')).toBe(false);
    expect(t.json()).toEqual({
      accessRequestedAccounts: [{ advertiserAccountId: 'amzn1.ads-account.g.x' }],
      reports: [
        {
          format: 'GZIP_JSON',
          formatOptions: { enumValueFormat: 'CANONICAL_NAME' },
          periods: [{ datePeriod: { startDate: '2026-12-01', endDate: '2026-12-24' } }],
          query: {
            fields: [
              'date.value',
              'campaign.id',
              'budgetCurrency.value',
              'metric.impressions',
              'metric.clicks',
              'metric.totalCost',
              'metric.purchases',
              'metric.sales',
              'metric.unitsSold',
            ],
          },
        },
      ],
    });
  });

  it('[ADS-4] tells the refusals apart, by status and by code, without Amazon’s words', async () => {
    const cases: [object, number, string][] = [
      [{ code: '400025', message: '400025: SECRETWORD' }, 400, 'ads_too_far_back'],
      [{ code: '400100', message: '400005: a, 400025: b' }, 400, 'ads_too_far_back'],
      [{ code: 'BAD_REQUEST', message: '400026: SECRETWORD' }, 400, 'ads_no_access'],
      [{ code: '400005', message: 'SECRETWORD' }, 400, 'http_400'],
      [{}, 403, 'ads_no_access'],
      [{}, 413, 'ads_too_large'],
      [{}, 404, 'http_404'],
      [failed({ code: 'FORBIDDEN', message: 'SECRETWORD' }), 207, 'ads_no_access'],
      [failed({ code: 400025 }), 207, 'ads_too_far_back'],
      [failed({ code: 'SECRETWORD' }), 207, 'ads_refused'],
    ];
    for (const [body, status, code] of cases) {
      const err = await caught(ads(body, status).adapter.requestReport(token, ask));
      expect(err).toEqual(rejected(code));
      expect(String(err)).not.toContain('SECRETWORD');
    }
  });

  it('[ADS-4] a 401 is the sign-in, a 429 a wait, a 5xx another try', async () => {
    const of = (body: object, status: number, headers = {}) =>
      caught(ads(body, status, headers).adapter.requestReport(token, ask));
    expect(await of({}, 401)).toBeInstanceOf(AuthFailed);
    expect(await of({}, 429, { 'retry-after': '90' })).toMatchObject({
      name: 'RateLimited',
      retryAfterMs: 90_000,
    });
    expect(await of({}, 503)).toBeInstanceOf(ProviderUnavailable);
    expect(await of(failed({ code: 'TOO_MANY_REQUESTS' }), 207)).toBeInstanceOf(RateLimited);
    expect(await of(failed({ code: 'INTERNAL_ERROR' }), 207)).toBeInstanceOf(ProviderUnavailable);
    // Neither list says anything: nobody knows whether the report was made.
    expect(await of({ success: [], error: null }, 207)).toBeInstanceOf(ProviderParserError);
  });
});

describe('the state of a report', () => {
  const state = (fields: object) =>
    ads(report({ reportId: 'r1', ...fields }), 207).adapter.reportState(token, 'r1');

  it('[ADS-4] waiting, failed, too large, and ready', async () => {
    expect(await state({ status: 'PENDING' })).toEqual({ state: 'waiting' });
    expect(await state({ status: 'PROCESSING' })).toEqual({ state: 'waiting' });
    expect(await state({ status: 'FAILED', failureCode: '001' })).toEqual({
      state: 'failed',
      why: 'retry',
    });
    expect(await state({ status: 'FAILED' })).toEqual({ state: 'failed', why: 'retry' });
    expect(await state({ status: 'FAILED', failureCode: '002' })).toEqual({
      state: 'failed',
      why: 'too_large',
    });
    const part = { url: FILE_URL, sizeInBytes: 1024, urlExpirationDateTime: 'x' };
    expect(
      await state({ status: 'COMPLETED', completedReportParts: [part], warnings: null }),
    ).toEqual({ state: 'ready', parts: [{ url: FILE_URL, bytes: 1024 }] });
    await expect(state({ status: 'DREAMING' })).rejects.toBeInstanceOf(ProviderParserError);
  });

  it('[ADS-4] a finished report with no parts has no rows', async () => {
    const none = { state: 'ready', parts: [] };
    expect(await state({ status: 'COMPLETED', completedReportParts: [] })).toEqual(none);
    expect(await state({ status: 'COMPLETED' })).toEqual(none);
  });

  it('[ADS-4] a blanked figure or key refuses the report; other warnings do not', async () => {
    const warned = (field: string, code: string) =>
      state({ status: 'COMPLETED', warnings: [{ field, warningCodes: [code] }] });
    for (const field of ['metric.sales', 'campaign.id', 'budgetCurrency.value']) {
      await expect(warned(field, 'NO_PERMISSION')).rejects.toEqual(rejected('ads_blanked'));
    }
    expect(await warned('metric.sales', 'PENDING_DEPRECATION')).toMatchObject({ state: 'ready' });
    expect(await warned('targeting.value', 'NO_PERMISSION')).toMatchObject({ state: 'ready' });
  });

  it('[ADS-4] a report Amazon no longer knows, and one we may not see', async () => {
    const of = (body: object, status: number) =>
      caught(ads(body, status).adapter.reportState(token, 'r1'));
    expect(await of({}, 404)).toEqual(rejected('ads_unknown_report'));
    expect(await of(failed({ code: '404001' }), 207)).toEqual(rejected('ads_unknown_report'));
    expect(await of({}, 403)).toEqual(rejected('ads_no_access'));
    expect(await of({}, 401)).toBeInstanceOf(AuthFailed);
  });
});

const figures = {
  'budgetCurrency.value': 'GBP',
  'metric.impressions': 2216,
  'metric.clicks': 13,
  'metric.totalCost': 4.5,
  'metric.purchases': 2,
  'metric.sales': '39.98',
  'metric.unitsSold': 3,
};
const row = { 'date.value': '2026-12-24', 'campaign.id': '111', ...figures };
const file = (rows: unknown) => gzipSync(JSON.stringify(rows));

describe('the file of a report', () => {
  const read = (body: Body, dataset: AdsDataset = 'campaigns') =>
    ads(body).adapter.readReportPart(FILE_URL, dataset);

  it('[ADS-4] sends no token and no Amazon header with the download', async () => {
    const t = ads(file([row]));
    const { rows, otherCurrency } = await t.adapter.readReportPart(FILE_URL, 'campaigns');
    expect(rows).toEqual([
      {
        day: '2026-12-24',
        campaignId: '111',
        adGroupId: null,
        targetId: null,
        targetText: null,
        matchType: null,
        searchTerm: null,
        asin: null,
        sellerSku: null,
        impressions: 2216,
        clicks: 13,
        spendPence: 450,
        orders: 2,
        units: 3,
        salesPence: 3998,
      },
    ]);
    expect(otherCurrency).toBe(0);
    expect([...t.only().headers.keys()]).toEqual([]);
    expect([t.only().method, t.only().url.href]).toEqual(['GET', FILE_URL]);
  });

  it('[ADS-4] reads an array, one object per line, unpacked text, and nothing at all', async () => {
    const lines = `${JSON.stringify(row)}\r\n${JSON.stringify(row)}\n\n`;
    expect((await read(gzipSync(lines))).rows).toHaveLength(2);
    expect((await read(lines)).rows).toHaveLength(2);
    expect((await read(JSON.stringify([row]))).rows).toHaveLength(1);
    for (const empty of [Buffer.alloc(0), gzipSync(''), gzipSync(' \n'), file([])]) {
      expect(await read(empty)).toEqual({ rows: [], otherCurrency: 0 });
    }
  });

  it('[ADS-4] keeps 18- and 19-digit IDs whole when they come as numbers', async () => {
    const text = JSON.stringify({
      ...row,
      'adGroup.id': 'G',
      'adGroupTarget.id': 'T',
      'targeting.value': 'close-match',
      'targetingMatchType.value': 'TARGETING_EXPRESSION_PREDEFINED',
      'searchTerm.value': 'hose "campaign.id":1, 30m',
    })
      .replace('"campaign.id":"111"', '"campaign.id":123456789012345678')
      .replace('"adGroup.id":"G"', '"adGroup.id": 9223372036854775807')
      .replace('"adGroupTarget.id":"T"', '"adGroupTarget.id":null');
    const { rows } = await read(gzipSync(`[${text}]`), 'search_terms');
    expect(rows[0]).toMatchObject({
      campaignId: '123456789012345678',
      adGroupId: '9223372036854775807',
      targetId: null,
      targetText: 'close-match',
      matchType: null,
      searchTerm: 'hose "campaign.id":1, 30m',
    });
  });

  it('[ADS-4] reads the product and target columns', async () => {
    const product = {
      ...row,
      'adGroup.id': '2',
      'ad.id': '4',
      'advertisedProduct.id': 'B0EXAMPLE1',
      'advertisedProductMarketplace.value': null,
      'advertisedProductSku.value': 'HOSE 30M',
    };
    expect((await read(file([product]), 'products')).rows[0]).toMatchObject({
      asin: 'B0EXAMPLE1',
      sellerSku: 'HOSE 30M',
      adGroupId: '2',
    });
    const aimed = {
      ...row,
      'adGroup.id': '2',
      'adGroupTarget.id': '3',
      'targeting.value': 'garden hose',
      'targetingMatchType.value': 'EXACT',
    };
    expect((await read(file([aimed]), 'targets')).rows[0]).toMatchObject({
      targetId: '3',
      matchType: 'exact',
    });
    // A column that was asked for and is not there at all is a broken file.
    await expect(read(file([row]), 'targets')).rejects.toBeInstanceOf(ProviderParserError);
  });

  it('[ADS-4] rounds money by its text', async () => {
    const spend = async (text: string) => {
      const json = JSON.stringify(row).replace(
        '"metric.totalCost":4.5',
        `"metric.totalCost":${text}`,
      );
      return (await read(gzipSync(json))).rows[0]?.spendPence;
    };
    expect(await spend('0.1')).toBe(10);
    expect(await spend('10.005')).toBe(1001);
    expect(await spend('1e-7')).toBe(0);
    expect(await spend('"10.005"')).toBe(1001);
  });

  it('[ADS-4] any missing figure refuses the file: missing is not zero', async () => {
    for (const field of Object.keys(figures)) {
      for (const value of [null, undefined]) {
        const err = await caught(read(file([row, { ...row, [field]: value }])));
        expect(err).toBeInstanceOf(ProviderParserError);
        expect(String(err)).toContain(field);
      }
    }
  });

  it('[ADS-4] refuses figures below zero, parts of a click, and other day formats', async () => {
    const bad: [string, string | number | null][] = [
      ['metric.totalCost', -0.01],
      ['metric.sales', '-1.00'],
      ['metric.clicks', 1.5],
      ['metric.impressions', -1],
      ['date.value', '11/5/2025'],
      ['date.value', '2026-02-30'],
      ['campaign.id', null],
    ];
    for (const [field, value] of bad) {
      const err = await caught(read(file([{ ...row, [field]: value }])));
      expect(err).toBeInstanceOf(ProviderParserError);
      expect(String(err)).toContain(field);
      if (value !== null) expect(String(err)).not.toContain(String(value));
    }
  });

  it('[ADS-4] drops and counts rows in another currency', async () => {
    const euro = { ...row, 'budgetCurrency.value': 'EUR' };
    const got = await read(file([euro, row, euro]));
    expect(got.rows).toHaveLength(1);
    expect(got.otherCurrency).toBe(2);
  });

  it('[ADS-4] a file cut short or not JSON is refused without quoting it', async () => {
    const whole = file([row]);
    const broken = [
      whole.subarray(0, whole.length - 12),
      gzipSync('[{"campaign.id":"SECRETWORD"'),
      gzipSync('SECRETWORD,b\n1,2'),
      gzipSync(Buffer.from([0x7b, 0xff, 0x7d])),
      gzipSync('["SECRETWORD"]'),
    ];
    for (const body of broken) {
      const err = await caught(read(body));
      expect(err).toBeInstanceOf(ProviderParserError);
      expect(String(err)).not.toContain('SECRETWORD');
    }
  });

  it('[ADS-4] a file too large to hold is refused, packed or not', async () => {
    const zeros = Buffer.alloc(2000, 0x20);
    for (const body of [gzipSync(zeros), zeros]) {
      const res = new Response(new Uint8Array(body));
      await expect(reportPartText(res, 'campaigns', 1000)).rejects.toEqual(
        rejected('ads_too_large'),
      );
    }
    expect(await reportPartText(new Response('{}'), 'campaigns', 1000)).toBe('{}');
  });

  it('[ADS-4] an ended link means another try, never a failed sign-in', async () => {
    const err = await caught(ads('', 403).adapter.readReportPart(FILE_URL, 'campaigns'));
    expect(err).toMatchObject({ name: 'ProviderUnavailable', status: 403 });
  });

  it('[ADS-4] a link to a host that is not listed is refused before anything is sent', async () => {
    const seen: string[] = [];
    const adapter = createAdsAdapter({
      http: new ProviderHttp({
        mode: 'live',
        fetch: (url) => {
          seen.push(new URL(url instanceof Request ? url.url : url).host);
          return Promise.resolve(new Response('[]'));
        },
      }),
      clientId: new Secret('c'),
      clientSecret: new Secret('s'),
    });
    const host = 'offline-report-storage-eu-west-1-prod.s3.eu-west-1.amazonaws.com';
    await adapter.readReportPart(`https://${host}/x?sig=1`, 'campaigns');
    await expect(
      adapter.readReportPart('https://elsewhere.s3.amazonaws.com/x', 'campaigns'),
    ).rejects.toBeInstanceOf(EgressRefused);
    expect(seen).toEqual([host]);
  });
});
