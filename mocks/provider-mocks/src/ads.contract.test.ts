import { Secret } from '@omnibridge/crypto';
import { createLogger } from '@omnibridge/logger';
import {
  AD_PRODUCTS,
  ADS_DATASETS,
  ADS_REPORT_REFUSALS,
  createAdsAdapter,
  type AdProduct,
  type AdsDataset,
  type AdsReportRow,
} from '@omnibridge/provider-ads';
import {
  ProviderHttp,
  ProviderParserError,
  RateLimited,
  type AccessToken,
  type Page,
} from '@omnibridge/provider-kit';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  ADS_ADVERTISER_ACCOUNT,
  ADS_CAMPAIGNS,
  ADS_UK_PROFILE,
  adsReportTotals,
} from './ads-data.ts';
import { ScenarioStore, type Scenario } from './scenarios.ts';
import { buildMockServer } from './server.ts';

/** T-1901: the adapter and the mock were written apart from each other, from the same documents. */
describe('the Amazon Ads adapter against its mock', () => {
  const scenarios = new ScenarioStore();
  const mock = buildMockServer(
    createLogger({ service: 'mock', version: '0', level: 'silent' }),
    scenarios,
  );
  let ads: ReturnType<typeof createAdsAdapter>;
  let n = 0;
  const signIn = (scenario?: Scenario): Promise<AccessToken> => {
    const key = `TOKENMARK-ads-${String((n += 1))}`;
    if (scenario !== undefined) scenarios.set('amazon_ads', key, scenario);
    return ads.authenticate(new Secret(key));
  };
  const all = async <T>(read: (page?: string) => Promise<Page<T>>): Promise<T[]> => {
    const items: T[] = [];
    let next: string | undefined;
    do {
      const page = await read(next);
      expect(page.setAside ?? []).toEqual([]);
      items.push(...page.items);
      next = page.next;
    } while (next !== undefined);
    return items;
  };
  const ask = (token: AccessToken, dataset: AdsDataset, from: string, to: string) =>
    ads.requestReport(token, { advertiserAccountId: ADS_ADVERTISER_ACCOUNT, dataset, from, to });
  const report = async (token: AccessToken, dataset: AdsDataset, from: string, to: string) => {
    const id = await ask(token, dataset, from, to);
    const state = await ads.reportState(token, id);
    if (state.state !== 'ready') throw new Error(state.state);
    const rows: AdsReportRow[] = [];
    let otherCurrency = 0;
    for (const part of state.parts) {
      const read = await ads.readReportPart(part.url, dataset);
      rows.push(...read.rows);
      otherCurrency += read.otherCurrency;
    }
    return { rows, otherCurrency };
  };

  beforeAll(async () => {
    const url = await mock.listen({ host: '127.0.0.1', port: 0 });
    const id = new Secret('synthetic-client-id');
    ads = createAdsAdapter({
      http: new ProviderHttp({ mode: 'mock', mocksUrl: url }),
      clientId: id,
      clientSecret: new Secret('synthetic-client-secret'),
    });
  });
  beforeEach(async () => {
    await mock.inject({ method: 'DELETE', url: '/_mock/ads/reports' });
    await mock.inject({ method: 'POST', url: '/_mock/ads/reports', payload: { polls: 0 } });
  });
  afterAll(async () => {
    await mock.close();
  });

  it('[ADS-2] a consent gives a token, the UK profile and its advertiser account', async () => {
    const grant = await ads.exchangeCode(
      'mock-code',
      'https://app.test/connect/amazon-ads/callback',
    );
    expect(await ads.profilesFor(grant, 'edit')).toEqual([
      { profileId: ADS_UK_PROFILE, name: expect.any(String) as string, sellerId: 'A1MOCKSELLER01' },
    ]);
    const accounts = await all((page) => ads.advertiserAccounts(grant, page));
    expect(accounts.find((a) => a.profileIds.includes(ADS_UK_PROFILE))?.advertiserAccountId).toBe(
      ADS_ADVERTISER_ACCOUNT,
    );
    const viewer = await signIn('ads_view_only');
    expect(await ads.profilesFor(viewer, 'edit')).toEqual([]);
    expect(await ads.profilesFor(viewer, 'view')).toHaveLength(1);
  });

  it('[ADS-3] every campaign, ad group, target and negative is read, with its long ID', async () => {
    const token = await signIn();
    const perProduct = async <T>(read: (product: AdProduct, page?: string) => Promise<Page<T>>) => {
      const items: T[] = [];
      for (const product of AD_PRODUCTS) items.push(...(await all((page) => read(product, page))));
      return items;
    };
    const campaigns = await perProduct((p, page) => ads.campaigns(token, ADS_UK_PROFILE, p, page));
    const uk = Object.values(ADS_CAMPAIGNS).filter((id) => id !== ADS_CAMPAIGNS.foreign);
    expect(campaigns.map((c) => c.id).sort()).toEqual(uk.sort());
    const budgetOf = (id: string) => campaigns.find((c) => c.id === id)?.budget;
    expect(budgetOf(ADS_CAMPAIGNS.brandLifetime)).toEqual({ period: 'lifetime', pence: 50_000 });
    expect(budgetOf(ADS_CAMPAIGNS.display)).toMatchObject({ period: 'daily' });
    const groups = await perProduct((p, page) => ads.adGroups(token, ADS_UK_PROFILE, p, page));
    const targets = await perProduct((p, page) => ads.targets(token, ADS_UK_PROFILE, p, page));
    expect(groups.length).toBeGreaterThan(3);
    expect(new Set(targets.map((t) => t.kind))).toEqual(new Set(['auto', 'keyword', 'product']));
    expect(targets.some((t) => t.negative && t.adGroupId === null)).toBe(true);
  });

  it.each(ADS_DATASETS)('[ADS-4] the %s report adds up to what the mock holds', async (dataset) => {
    const token = await signIn();
    const { rows, otherCurrency } = await report(token, dataset, '2026-11-20', '2026-12-05');
    const sum = (of: (r: AdsReportRow) => number) => rows.reduce((t, r) => t + of(r), 0);
    expect({
      impressions: sum((r) => r.impressions),
      clicks: sum((r) => r.clicks),
      spendPence: sum((r) => r.spendPence),
      orders: sum((r) => r.orders),
      units: sum((r) => r.units),
      salesPence: sum((r) => r.salesPence),
    }).toEqual(adsReportTotals(dataset, '2026-11-20', '2026-12-05'));
    expect(otherCurrency).toBeGreaterThan(0);
  });

  it('[ADS-4] a second report at the same time, a refusal, a blank and another format all stop', async () => {
    const token = await signIn();
    await ask(token, 'campaigns', '2026-12-01', '2026-12-05');
    await expect(ask(token, 'targets', '2026-12-01', '2026-12-05')).rejects.toBeInstanceOf(
      RateLimited,
    );
    await mock.inject({ method: 'DELETE', url: '/_mock/ads/reports' });
    await mock.inject({ method: 'POST', url: '/_mock/ads/reports', payload: { polls: 0 } });
    await expect(ask(token, 'campaigns', '2024-01-01', '2024-01-05')).rejects.toMatchObject({
      code: ADS_REPORT_REFUSALS.tooFarBack,
    });
    await expect(
      ask(await signIn('ads_no_reports'), 'campaigns', '2026-12-01', '2026-12-05'),
    ).rejects.toMatchObject({ code: ADS_REPORT_REFUSALS.noAccess });
    await expect(
      report(await signIn('ads_report_blanked'), 'campaigns', '2026-12-01', '2026-12-05'),
    ).rejects.toMatchObject({ code: ADS_REPORT_REFUSALS.blanked });
    await expect(
      report(await signIn('ads_report_changed_format'), 'campaigns', '2026-12-01', '2026-12-05'),
    ).rejects.toBeInstanceOf(ProviderParserError);
    const large = await signIn('ads_report_too_large');
    const id = await ask(large, 'campaigns', '2026-10-01', '2026-12-05');
    expect(await ads.reportState(large, id)).toEqual({ state: 'failed', why: 'too_large' });
  });
});
