import { Secret } from '@omnibridge/crypto';
import {
  AuthFailed,
  isProviderError,
  isUnreadable,
  ProviderHttp,
  ProviderParserError,
  ProviderUnavailable,
  RateLimited,
} from '@omnibridge/provider-kit';
import { describe, expect, it } from 'vitest';
import { createAdsAdapter, type AdsNewKeyword, type AmazonAdsAdapter } from './index.ts';
import { LondonDay, poundsFromPence, startOfLondonDay } from './values.ts';

interface Sent {
  path: string;
  method: string;
  headers: Headers;
  body: string;
}

const token = { token: new Secret('Atza-access'), expiresAt: new Date('2026-12-25T10:00:00Z') };
const PROFILE = '22';
const SP = 'sponsored_products';

/** An adapter whose one answer is given, and what it sent. */
function ads(answer: string | object | Response, status = 207) {
  const sent: Sent[] = [];
  const http = new ProviderHttp({
    mode: 'mock',
    mocksUrl: 'http://mocks.test/',
    fetch: (url, init) => {
      sent.push({
        path: new URL(url instanceof Request ? url.url : url).pathname,
        method: init?.method ?? 'GET',
        headers: new Headers(init?.headers),
        body: typeof init?.body === 'string' ? init.body : '',
      });
      if (answer instanceof Response) return Promise.resolve(answer);
      const text = typeof answer === 'string' ? answer : JSON.stringify(answer);
      return Promise.resolve(new Response(text, { status }));
    },
  });
  const adapter = createAdsAdapter({
    http,
    clientId: new Secret('client-1'),
    clientSecret: new Secret('secret-1'),
  });
  const only = (): Sent => {
    expect(sent).toHaveLength(1);
    const [one] = sent;
    if (one === undefined) throw new Error('nothing was sent');
    return one;
  };
  return {
    adapter,
    sent,
    only,
    /** The path after the version, and the body, of the one request. */
    request: () => [
      only().path.replace('/amazon_ads/adsApi/v1/', ''),
      JSON.parse(only().body) as unknown,
    ],
  };
}

const caught = async (work: Promise<unknown>): Promise<unknown> => {
  try {
    await work;
  } catch (err) {
    return err;
  }
  throw new Error('it did not fail');
};
const ids = (count: number) => Array.from({ length: count }, (_, i) => String(i + 1));
const failed = (index: number, ...codes: string[]) => ({
  index,
  errors: codes.map((code) => ({ code, message: 'SECRETWORD' })),
});

describe('values of an edit', () => {
  it('[AD-2] writes pence as pounds without a float in sight', () => {
    const cases: [number, string][] = [
      [0, '0'],
      [1, '0.01'],
      [29, '0.29'],
      [30, '0.3'],
      [57, '0.57'],
      [100, '1'],
      [1250, '12.5'],
      [1999, '19.99'],
      [100_000_000, '1000000'],
    ];
    for (const [pence, json] of cases) {
      expect([pence, JSON.stringify(poundsFromPence(pence))]).toEqual([pence, json]);
    }
    for (const bad of [-1, 0.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => poundsFromPence(bad)).toThrow('pence');
    }
  });

  it('[AD-2] a London day starts an hour before UTC in summer, and reads back as the same day', () => {
    const cases = [
      ['2026-07-01', '2026-06-30T23:00:00Z'],
      ['2026-12-28', '2026-12-28T00:00:00Z'],
      // The clocks change at 01:00 UTC, after the day has started.
      ['2026-03-29', '2026-03-29T00:00:00Z'],
      ['2026-03-30', '2026-03-29T23:00:00Z'],
      ['2026-10-25', '2026-10-24T23:00:00Z'],
      ['2026-10-26', '2026-10-26T00:00:00Z'],
    ] as const;
    for (const [day, start] of cases) {
      expect(startOfLondonDay(day)).toBe(start);
      expect(LondonDay.parse(start)).toBe(day);
    }
    for (const bad of ['2026-02-30', '28/12/2026', '']) {
      expect(() => startOfLondonDay(bad)).toThrow('YYYY-MM-DD');
    }
  });
});

const budgets = (value: number, period?: string) => [
  {
    budgetType: 'MONETARY',
    ...(period === undefined ? {} : { recurrenceTimePeriod: period }),
    budgetValue: { monetaryBudgetValue: { monetaryBudget: { value } } },
  },
];

describe('what a write sends', () => {
  it('[AD-2] a campaign update: the state, the whole budget, and only what changes', async () => {
    const t = ads({});
    await t.adapter.updateCampaigns(token, PROFILE, SP, [
      { id: '1', state: 'enabled', budget: { period: 'daily', pence: 1250 } },
      { id: '2', state: 'paused' },
      { id: '3', budget: { period: 'daily', pence: 29 } },
    ]);
    expect(t.request()).toEqual([
      'update/campaigns',
      {
        campaigns: [
          { campaignId: '1', state: 'ENABLED', budgets: budgets(12.5, 'DAILY') },
          { campaignId: '2', state: 'PAUSED' },
          { campaignId: '3', budgets: budgets(0.29, 'DAILY') },
        ],
      },
    ]);
    const { method, headers, body } = t.only();
    expect(method).toBe('POST');
    expect(headers.get('amazon-advertising-api-scope')).toBe(PROFILE);
    expect(headers.get('amazon-ads-clientid')).toBe('client-1');
    expect(headers.get('content-type')).toBe('application/json');
    expect(body).toContain('"value":0.29}');
  });

  it('[AD-2] a brand budget keeps its period; a display budget names none', async () => {
    const brands = ads({});
    await brands.adapter.updateCampaigns(token, PROFILE, 'sponsored_brands', [
      { id: '5', budget: { period: 'lifetime', pence: 60_000 } },
    ]);
    expect(brands.request()[1]).toEqual({
      campaigns: [{ campaignId: '5', budgets: budgets(600, 'LIFETIME') }],
    });
    const display = ads({});
    await display.adapter.updateCampaigns(token, PROFILE, 'sponsored_display', [
      { id: '6', state: 'enabled', budget: { period: 'daily', pence: 2000 } },
    ]);
    expect(display.request()[1]).toEqual({
      campaigns: [{ campaignId: '6', state: 'ENABLED', budgets: budgets(20) }],
    });
  });

  it('[AD-2] the bids of ad groups, and the bids and states of targets', async () => {
    const groups = ads({});
    await groups.adapter.updateAdGroupBids(token, PROFILE, [{ id: '2', defaultBidPence: 40 }]);
    expect(groups.request()).toEqual([
      'update/adGroups',
      { adGroups: [{ adGroupId: '2', bid: { defaultBid: 0.4 } }] },
    ]);
    const targets = ads({});
    await targets.adapter.updateTargets(token, PROFILE, [
      { id: '3', bidPence: 45, state: 'enabled' },
      { id: '4', state: 'paused' },
      { id: '5', bidPence: 2 },
    ]);
    expect(targets.request()).toEqual([
      'update/targets',
      {
        targets: [
          { targetId: '3', state: 'ENABLED', bid: { bid: 0.45 } },
          { targetId: '4', state: 'PAUSED' },
          { targetId: '5', bid: { bid: 0.02 } },
        ],
      },
    ]);
  });

  it('[AD-2] a new campaign is paused, in the UK, by the day, and starts at London midnight', async () => {
    const make = async (targeting: 'auto' | 'manual', startDate: string) => {
      const t = ads({ success: [{ index: 0, campaign: { campaignId: '111' } }] });
      const made = await t.adapter.createCampaign(token, PROFILE, {
        name: 'Hoses [ob-1]',
        targeting,
        dailyBudgetPence: 1000,
        startDate,
        bidStrategy: targeting === 'auto' ? 'down_only' : 'fixed',
      });
      expect(made).toEqual({ result: 'done', id: '111' });
      return t.request();
    };
    const campaign = {
      adProduct: 'SPONSORED_PRODUCTS',
      name: 'Hoses [ob-1]',
      state: 'PAUSED',
      startDateTime: '2026-12-28T00:00:00Z',
      marketplaceScope: 'SINGLE_MARKETPLACE',
      marketplaces: ['GB'],
      autoCreationSettings: { autoCreateTargets: true },
      budgets: budgets(10, 'DAILY'),
      optimizations: { bidSettings: { bidStrategy: 'SALES_DOWN_ONLY' } },
    };
    expect(await make('auto', '2026-12-28')).toEqual([
      'create/campaigns',
      { campaigns: [campaign] },
    ]);
    expect(await make('manual', '2026-07-01')).toEqual([
      'create/campaigns',
      {
        campaigns: [
          {
            ...campaign,
            startDateTime: '2026-06-30T23:00:00Z',
            autoCreationSettings: { autoCreateTargets: false },
            optimizations: { bidSettings: { bidStrategy: 'MANUAL' } },
          },
        ],
      },
    ]);
  });

  it('[AD-2] a new ad group and its product ads by SKU are on', async () => {
    const group = ads({ success: [{ index: 0, adGroup: { adGroupId: '222' } }] });
    const input = { campaignId: '111', name: 'Hoses', defaultBidPence: 35 };
    expect(await group.adapter.createAdGroup(token, PROFILE, input)).toEqual({
      result: 'done',
      id: '222',
    });
    expect(group.request()).toEqual([
      'create/adGroups',
      {
        adGroups: [
          {
            adProduct: 'SPONSORED_PRODUCTS',
            campaignId: '111',
            name: 'Hoses',
            state: 'ENABLED',
            bid: { defaultBid: 0.35 },
          },
        ],
      },
    ]);
    const products = ads({});
    await products.adapter.createProductAds(token, PROFILE, '222', ['HOSE 30M', 'HOSE-50M']);
    const ad = (productId: string) => ({
      adProduct: 'SPONSORED_PRODUCTS',
      adType: 'PRODUCT_AD',
      adGroupId: '222',
      state: 'ENABLED',
      creative: {
        productCreative: {
          productCreativeSettings: { advertisedProduct: { productIdType: 'SKU', productId } },
        },
      },
    });
    expect(products.request()).toEqual(['create/ads', { ads: [ad('HOSE 30M'), ad('HOSE-50M')] }]);
  });

  it('[AD-2] a keyword names one parent, and a bid only when it has its own', async () => {
    const t = ads({});
    const keyword = { text: 'garden hose', negative: false, adGroupId: '2' } as const;
    const negative = { text: 'second hand', negative: true, parentId: '9' } as const;
    await t.adapter.createKeywords(token, PROFILE, [
      { ...keyword, matchType: 'exact', bidPence: 40 },
      { ...keyword, matchType: 'broad', bidPence: null },
      { ...negative, level: 'ad_group', matchType: 'phrase' },
      { ...negative, level: 'campaign', matchType: 'exact' },
    ]);
    const target = (text: string, matchType: string, more: object) => ({
      adProduct: 'SPONSORED_PRODUCTS',
      state: 'ENABLED',
      targetType: 'KEYWORD',
      targetDetails: { keywordTarget: { keyword: text, matchType } },
      ...more,
    });
    expect(t.request()).toEqual([
      'create/targets',
      {
        targets: [
          target('garden hose', 'EXACT', { adGroupId: '2', negative: false, bid: { bid: 0.4 } }),
          target('garden hose', 'BROAD', { adGroupId: '2', negative: false }),
          target('second hand', 'PHRASE', { adGroupId: '9', negative: true }),
          target('second hand', 'EXACT', { campaignId: '9', negative: true }),
        ],
      },
    ]);
  });
});

describe('what became of each item', () => {
  /** Pauses campaigns 1 to `count` and gives the answer's meaning. */
  const pause = (answer: object | string, count = 1) =>
    ads(answer).adapter.updateCampaigns(
      token,
      PROFILE,
      SP,
      ids(count).map((id) => ({ id, state: 'paused' })),
    );
  const done = (index: number, campaignId: unknown = String(index + 1)) => ({
    index,
    campaign: { campaignId, state: 'PAUSED' },
  });

  it('[AD-2] results follow the index, whatever the order of the lists', async () => {
    const results = await pause(
      {
        success: [done(3), done(0)],
        error: [failed(2, 'RESOURCE_ID_NOT_FOUND'), failed(1, 'CONFLICT')],
      },
      4,
    );
    expect(results).toEqual([
      { result: 'done', id: '1' },
      { result: 'retry' },
      { result: 'gone' },
      { result: 'done', id: '4' },
    ]);
  });

  it('[AD-2] an item in neither list is unknown, never refused', async () => {
    const unknown = { result: 'unknown' };
    expect(await pause({ success: [done(1)], error: [] }, 2)).toEqual([
      unknown,
      { result: 'done', id: '2' },
    ]);
    for (const empty of [{}, { success: null, error: null }, { success: [], error: null }]) {
      expect(await pause(empty, 2)).toEqual([unknown, unknown]);
    }
  });

  it('[AD-2] an item said twice, or an index of no item, is unknown', async () => {
    const unknown = { result: 'unknown' };
    expect(await pause({ success: [done(0)], error: [failed(0, 'NOT_FOUND')] })).toEqual([unknown]);
    expect(await pause({ success: [done(0), done(0)] })).toEqual([unknown]);
    expect(await pause({ error: [failed(0, 'NOT_FOUND'), failed(0, 'NOT_FOUND')] })).toEqual([
      unknown,
    ]);
    expect(await pause({ success: [done(0), done(7, '2'), done(-1, '2')] }, 2)).toEqual([
      { result: 'done', id: '1' },
      unknown,
    ]);
  });

  it('[AD-2] a success without its ID, or with the ID of another item, is unknown', async () => {
    const bad = [
      { index: 0 },
      { index: 0, campaign: null },
      done(0, null),
      done(0, ''),
      done(0, '9'),
    ];
    for (const item of bad) {
      expect(await pause({ success: [item] })).toEqual([{ result: 'unknown' }]);
    }
    // A bare number is the same ID.
    expect(await pause('{"success":[{"index":0,"campaign":{"campaignId":1}}]}')).toEqual([
      { result: 'done', id: '1' },
    ]);
  });

  it('[AD-2] an ad made with errors is made; nothing else has such a list', async () => {
    const t = ads({
      success: null,
      partialSuccess: [{ index: 1, ad: { adId: '71' }, errors: failed(1, 'X').errors }],
      error: [failed(0, 'FIELD_VALUE_NOT_UNIQUE')],
    });
    expect(await t.adapter.createProductAds(token, PROFILE, '2', ['A', 'B'])).toEqual([
      { result: 'exists' },
      { result: 'done', id: '71' },
    ]);
    expect(await pause({ partialSuccess: [done(0)] })).toEqual([{ result: 'unknown' }]);
  });

  it('[AD-2] each code has its meaning, and an unknown one is a refusal', async () => {
    const meanings = {
      exists: [
        'FIELD_VALUE_NOT_UNIQUE',
        'DUPLICATE_FIELD_VALUE_FOUND',
        'DUPLICATE_RESOURCE_ID_FOUND',
      ],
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
      refused: ['ACTION_NOT_SUPPORTED', 'PAYMENT_ISSUE', 'FORBIDDEN', 'SOMETHING_NEW'],
    };
    for (const [result, codes] of Object.entries(meanings)) {
      const error = codes.map((code, i) => failed(i, code));
      expect(await pause({ error }, codes.length)).toEqual(codes.map(() => ({ result })));
    }
  });

  it('[AD-2] of several codes the most telling one counts; retry only when all say so', async () => {
    const error = [
      failed(0, 'CONFLICT', 'PAYMENT_ISSUE', 'NOT_FOUND', 'FIELD_VALUE_NOT_UNIQUE'),
      failed(1, 'FIELD_VALUE_IS_OUT_OF_RANGE', 'NOT_FOUND'),
      failed(2, 'SOMETHING_NEW', 'FIELD_VALUE_IS_OUT_OF_RANGE'),
      failed(3, 'CONFLICT', 'SOMETHING_NEW'),
      failed(4, 'CONFLICT', 'INTERNAL_ERROR'),
      // In the error list without a reason: it failed, and nothing says to try again.
      failed(5),
      { index: 6, errors: null },
      { index: 7, errors: [{ message: 'SECRETWORD' }] },
    ];
    expect((await pause({ error }, 8)).map((r) => r.result)).toEqual([
      'exists',
      'gone',
      'out_of_range',
      'refused',
      'retry',
      'refused',
      'refused',
      'refused',
    ]);
  });
});

/** Every method of the writer with an ordinary input. */
const CALLS: Readonly<Record<string, (a: AmazonAdsAdapter) => Promise<unknown>>> = {
  findCampaigns: (a) => a.findCampaigns(token, PROFILE, SP, { ids: ['1'] }),
  findAdGroups: (a) => a.findAdGroups(token, PROFILE, { ids: ['1'] }),
  findTargets: (a) => a.findTargets(token, PROFILE, { ids: ['1'] }),
  findProductAds: (a) => a.findProductAds(token, PROFILE, '2'),
  updateCampaigns: (a) => a.updateCampaigns(token, PROFILE, SP, [{ id: '1', state: 'paused' }]),
  updateAdGroupBids: (a) => a.updateAdGroupBids(token, PROFILE, [{ id: '1', defaultBidPence: 5 }]),
  updateTargets: (a) => a.updateTargets(token, PROFILE, [{ id: '1', state: 'paused' }]),
  createCampaign: (a) =>
    a.createCampaign(token, PROFILE, {
      name: 'N',
      targeting: 'auto',
      dailyBudgetPence: 100,
      startDate: '2026-12-28',
      bidStrategy: 'up_and_down',
    }),
  createAdGroup: (a) =>
    a.createAdGroup(token, PROFILE, { campaignId: '1', name: 'G', defaultBidPence: 5 }),
  createProductAds: (a) => a.createProductAds(token, PROFILE, '2', ['SKU']),
  createKeywords: (a) =>
    a.createKeywords(token, PROFILE, [
      { text: 'x', negative: true, level: 'campaign', parentId: '1', matchType: 'exact' },
    ]),
};

describe('a call that fails as a whole', () => {
  it.each(Object.entries(CALLS))('[AD-2] %s: each failure has its own error', async (_, call) => {
    const of = (answer: string | object | Response, status?: number) =>
      caught(call(ads(answer, status).adapter));
    // A 403 is about this user's rights: the sign-in still works.
    expect(await of({ code: 'FORBIDDEN' }, 403)).toMatchObject({
      name: 'ProviderRejected',
      code: 'ads_no_access',
    });
    expect(await of({}, 401)).toBeInstanceOf(AuthFailed);
    expect(await of({}, 400)).toMatchObject({ name: 'ProviderRejected', code: 'http_400' });
    expect(await of({}, 502)).toBeInstanceOf(ProviderUnavailable);
    expect(
      await of(new Response('{}', { status: 429, headers: { 'retry-after': '3' } })),
    ).toMatchObject({ name: 'RateLimited', retryAfterMs: 3000 });
    expect(await of({}, 429)).toBeInstanceOf(RateLimited);

    const unreadable = await of('<html>SECRETWORD');
    expect(isUnreadable(unreadable)).toBe(true);
    expect(String(unreadable)).not.toContain('SECRETWORD');
    expect(await of('')).toBeInstanceOf(ProviderParserError);
    expect(await of('["SECRETWORD"]')).toBeInstanceOf(ProviderParserError);
    // The connection breaks while the answer comes in.
    const broken = new ReadableStream({
      pull: (c) => {
        c.error(new Error('SECRETWORD'));
      },
    });
    expect(await of(new Response(broken, { status: 207 }))).toBeInstanceOf(ProviderUnavailable);
  });

  it('[AD-2] lists of a wrong shape are a parser error without the value', async () => {
    const bad = [
      { success: 'SECRETWORD' },
      { success: [{ campaign: { campaignId: '1' } }] },
      { error: [{ index: 'SECRETWORD', errors: [] }] },
      { error: [{ index: 0.5, errors: [] }] },
    ];
    for (const answer of bad) {
      const err = await caught(
        ads(answer).adapter.updateCampaigns(token, PROFILE, SP, [{ id: '1', state: 'paused' }]),
      );
      expect(err).toBeInstanceOf(ProviderParserError);
      expect(String(err)).not.toContain('SECRETWORD');
    }
  });
});

describe('a mistake of the caller', () => {
  const pausing = (count: number) => ids(count).map((id) => ({ id, state: 'paused' }) as const);
  const words = (count: number): AdsNewKeyword[] =>
    ids(count).map((text) => ({
      text,
      negative: false,
      adGroupId: '2',
      matchType: 'exact',
      bidPence: null,
    }));
  const parents = (count: number) =>
    ({ level: 'campaign', parentIds: ids(count), negative: true }) as const;

  it('[AD-2] nothing to do, too much, or no change fails before a request', async () => {
    const mistakes: ((a: AmazonAdsAdapter) => Promise<unknown>)[] = [
      ...[0, 101].flatMap((n) => [
        (a: AmazonAdsAdapter) => a.findCampaigns(token, PROFILE, SP, { ids: ids(n) }),
        (a: AmazonAdsAdapter) => a.findAdGroups(token, PROFILE, { ids: ids(n) }),
        (a: AmazonAdsAdapter) => a.findTargets(token, PROFILE, { ids: ids(n) }),
        (a: AmazonAdsAdapter) => a.findTargets(token, PROFILE, parents(n)),
        (a: AmazonAdsAdapter) => a.updateCampaigns(token, PROFILE, SP, pausing(n)),
        (a: AmazonAdsAdapter) =>
          a.updateAdGroupBids(
            token,
            PROFILE,
            ids(n).map((id) => ({ id, defaultBidPence: 5 })),
          ),
        (a: AmazonAdsAdapter) => a.updateTargets(token, PROFILE, pausing(n)),
        (a: AmazonAdsAdapter) => a.createProductAds(token, PROFILE, '2', ids(n)),
        (a: AmazonAdsAdapter) => a.createKeywords(token, PROFILE, words(n)),
      ]),
      (a) => a.findCampaigns(token, PROFILE, 'sponsored_brands', { ids: ids(11) }),
      (a) => a.findCampaigns(token, PROFILE, SP, { name: '' }),
      (a) => a.updateCampaigns(token, PROFILE, 'sponsored_brands', pausing(11)),
      (a) => a.updateCampaigns(token, PROFILE, 'sponsored_display', pausing(101)),
      (a) => a.updateCampaigns(token, PROFILE, SP, [...pausing(1), { id: '2' }]),
      (a) => a.updateTargets(token, PROFILE, [...pausing(1), { id: '2' }]),
      (a) => a.updateTargets(token, PROFILE, [{ id: '1', bidPence: 0.5 }]),
    ];
    for (const mistake of mistakes) {
      const t = ads({});
      const err = await caught(mistake(t.adapter));
      expect(err).toBeInstanceOf(Error);
      expect(isProviderError(err)).toBe(false);
      expect(t.sent).toEqual([]);
    }
  });

  it('[AD-2] as many as Amazon takes go out in one request', async () => {
    const most: ((a: AmazonAdsAdapter) => Promise<readonly unknown[]>)[] = [
      (a) => a.updateCampaigns(token, PROFILE, SP, pausing(100)),
      (a) => a.updateCampaigns(token, PROFILE, 'sponsored_display', pausing(100)),
      (a) => a.updateTargets(token, PROFILE, pausing(100)),
      (a) => a.createProductAds(token, PROFILE, '2', ids(100)),
      (a) => a.createKeywords(token, PROFILE, words(100)),
    ];
    for (const write of most) {
      const t = ads({});
      expect(await write(t.adapter)).toHaveLength(100);
      expect(t.sent).toHaveLength(1);
    }
    const brands = ads({});
    const ten = await brands.adapter.updateCampaigns(
      token,
      PROFILE,
      'sponsored_brands',
      pausing(10),
    );
    expect(ten).toHaveLength(10);
  });
});

describe('looking before and after an edit', () => {
  const common = {
    adProductFilter: { include: ['SPONSORED_PRODUCTS'] },
    stateFilter: { include: ['ENABLED', 'PAUSED', 'ARCHIVED'] },
    maxResults: 1000,
  };

  it('[AD-2] campaigns by ID or by exact name, archived ones too', async () => {
    const byId = ads({ campaigns: [], nextToken: 'n2' }, 200);
    expect(
      await byId.adapter.findCampaigns(token, PROFILE, 'sponsored_brands', { ids: ['1', '2'] }),
    ).toEqual({ items: [], next: 'n2' });
    expect(byId.request()).toEqual([
      'query/campaigns',
      {
        ...common,
        adProductFilter: { include: ['SPONSORED_BRANDS'] },
        maxResults: 100,
        campaignIdFilter: { include: ['1', '2'] },
      },
    ]);
    const start = { startDateTime: '2026-06-30T23:00:00Z' };
    const byName = ads(
      { campaigns: [{ campaignId: '1', name: 'Hoses', state: 'ARCHIVED', ...start }] },
      200,
    );
    const page = await byName.adapter.findCampaigns(token, PROFILE, SP, { name: 'Hoses' }, 'n2');
    expect(page.items).toEqual([
      expect.objectContaining({ id: '1', state: 'archived', startDate: '2026-07-01' }),
    ]);
    expect(byName.request()).toEqual([
      'query/campaigns',
      {
        ...common,
        nameFilter: { include: ['Hoses'], queryTermMatchType: 'EXACT_MATCH' },
        nextToken: 'n2',
      },
    ]);
  });

  it('[AD-2] ad groups by ID or of one campaign', async () => {
    const byId = ads({ adGroups: [] }, 200);
    await byId.adapter.findAdGroups(token, PROFILE, { ids: ['2'] });
    expect(byId.request()).toEqual([
      'query/adGroups',
      { ...common, adGroupIdFilter: { include: ['2'] } },
    ]);
    const group = { adGroupId: '2', campaignId: '1', name: 'G', state: 'ENABLED' };
    const bid = { defaultBid: 0.35, currencyCode: 'GBP' };
    const ofOne = ads({ adGroups: [{ ...group, bid }] }, 200);
    const page = await ofOne.adapter.findAdGroups(token, PROFILE, { campaignId: '1' }, 'n2');
    expect(page.items).toEqual([
      { id: '2', campaignId: '1', name: 'G', state: 'enabled', defaultBidPence: 35 },
    ]);
    expect(ofOne.request()).toEqual([
      'query/adGroups',
      { ...common, campaignIdFilter: { include: ['1'] }, nextToken: 'n2' },
    ]);
  });

  const row = (targetId: string, targetLevel: string) => ({
    targetId,
    campaignId: '1',
    adGroupId: '2',
    targetLevel,
    negative: true,
    state: 'ENABLED',
    targetType: 'KEYWORD',
    targetDetails: { keywordTarget: { keyword: 'free', matchType: 'EXACT' } },
  });
  const rows = { targets: [row('3', 'AD_GROUP'), row('4', 'CAMPAIGN')], nextToken: 'n2' };

  it('[AD-2] targets by ID, at both levels', async () => {
    const t = ads(rows, 200);
    const page = await t.adapter.findTargets(token, PROFILE, { ids: ['3', '4'] });
    expect(page.items.map((x) => [x.id, x.adGroupId])).toEqual([
      ['3', '2'],
      ['4', null],
    ]);
    expect(t.request()).toEqual([
      'query/targets',
      { ...common, targetIdFilter: { include: ['3', '4'] } },
    ]);
  });

  it('[AD-2] targets of a parent: rows of the other level are dropped, the next page is kept', async () => {
    const ofCampaign = ads(rows, 200);
    const negatives = await ofCampaign.adapter.findTargets(token, PROFILE, {
      level: 'campaign',
      parentIds: ['1'],
      negative: true,
    });
    expect(negatives.items.map((x) => x.id)).toEqual(['4']);
    expect(negatives.next).toBe('n2');
    expect(ofCampaign.request()).toEqual([
      'query/targets',
      { ...common, campaignIdFilter: { include: ['1'] }, negativeFilter: { include: [true] } },
    ]);
    const ofGroup = ads(rows, 200);
    const keywords = await ofGroup.adapter.findTargets(
      token,
      PROFILE,
      { level: 'ad_group', parentIds: ['2'], negative: false },
      'n2',
    );
    expect(keywords.items.map((x) => x.id)).toEqual(['3']);
    expect(ofGroup.request()).toEqual([
      'query/targets',
      {
        ...common,
        adGroupIdFilter: { include: ['2'] },
        negativeFilter: { include: [false] },
        nextToken: 'n2',
      },
    ]);
  });

  it('[AD-2] product ads of an ad group: the SKU, or null when it is named by its ASIN', async () => {
    const creative = (productIdType: string, productId: string) => ({
      productCreative: {
        productCreativeSettings: { advertisedProduct: { productIdType, productId } },
      },
    });
    const ad = { adId: '7', adGroupId: '2', state: 'ENABLED' };
    const t = ads(
      {
        ads: [
          { ...ad, creative: creative('SKU', 'HOSE 30M') },
          { ...ad, adId: '8', state: 'DRAFT', creative: creative('ASIN', 'B0EXAMPLE1') },
          // Amazon need not name the ad group that was asked for.
          { adId: '9', state: 'ARCHIVED', creative: {} },
        ],
        nextToken: 'n3',
      },
      200,
    );
    expect(await t.adapter.findProductAds(token, PROFILE, '2', 'n2')).toEqual({
      items: [
        { id: '7', adGroupId: '2', sku: 'HOSE 30M', state: 'enabled' },
        { id: '8', adGroupId: '2', sku: null, state: 'paused' },
        { id: '9', adGroupId: '2', sku: null, state: 'archived' },
      ],
      next: 'n3',
    });
    expect(t.request()).toEqual([
      'query/ads',
      { ...common, adGroupIdFilter: { include: ['2'] }, nextToken: 'n2' },
    ]);
    const odd = ads({ ads: [{ ...ad, state: 'SLEEPING' }] }, 200);
    await expect(odd.adapter.findProductAds(token, PROFILE, '2')).rejects.toBeInstanceOf(
      ProviderParserError,
    );
  });
});
