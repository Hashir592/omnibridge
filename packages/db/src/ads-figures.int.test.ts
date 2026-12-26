import { randomUUID } from 'node:crypto';
import {
  addDays,
  ADS_DEFAULTS,
  adsMetrics,
  readAdsCsv,
  type AdsCsvReport,
  type AdsEdit,
  type AdsMetrics,
  type AdsSums,
  type DayRange,
  type TenantContext,
} from '@omnibridge/core';
import { startRoleCluster, type RoleCluster } from '@omnibridge/testkit';
import { Kysely, PostgresDialect } from 'kysely';
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { AdsChangeRepository, AdsEditRefused, type AdsEnqueue } from './ads-changes.ts';
import { AdsDraftRepository } from './ads-drafts.ts';
import { AdsFigureRepository, readFreshness, type AdsListAsked } from './ads-figures.ts';
import { AdsImportRepository } from './ads-import.ts';
import { FinanceRefused } from './finance-shared.ts';
import { migrateMain } from './migrate.ts';
import { OutboundWriteRepository } from './outbound.ts';
import type { MainDb } from './schema.ts';
import { withTenantTransaction } from './tenant.ts';

const NOW = new Date('2026-12-15T10:00:00.000Z');
const TODAY = '2026-12-15';
const NOV: DayRange = { from: '2026-11-01', to: '2026-11-30' };
const OCT: DayRange = { from: '2026-10-01', to: '2026-10-31' };
const DEC: DayRange = { from: '2026-12-01', to: '2026-12-14' };
const DAY = '2026-11-10';
const NONE: AdsSums = { impressions: 0, clicks: 0, spend: 0n, sales: 0n, orders: 0, units: 0 };
const ASKED: AdsListAsked = {
  range: NOV,
  before: OCT,
  sort: 'spend',
  order: 'desc',
  page: { offset: 0, limit: 50 },
};
const LISTS = ['campaigns', 'adGroups', 'targets', 'searchTerms', 'products'] as const;

/** A seeded generator (mulberry32), so a failing case is the same on every run. */
function prng(seed: number): (max: number) => number {
  let a = seed >>> 0;
  return (max) => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return Math.floor((((t ^ (t >>> 14)) >>> 0) / 4_294_967_296) * (max + 1));
  };
}

const added = (all: readonly AdsSums[]): AdsMetrics =>
  adsMetrics(
    all.reduce(
      (t, m) => ({
        impressions: t.impressions + m.impressions,
        clicks: t.clicks + m.clicks,
        spend: t.spend + m.spend,
        sales: t.sales + m.sales,
        orders: t.orders + m.orders,
        units: t.units + m.units,
      }),
      NONE,
    ),
  );

/** T-1901 on real PostgreSQL (ADR-116): what the advertising screens read. */
describe('Amazon Ads figures (T-1901)', () => {
  let cluster: RoleCluster;
  let db: Kysely<MainDb>;
  let owner: pg.Pool;
  let ads: AdsFigureRepository;
  let ctx: TenantContext;
  let by: { actor: { kind: 'user'; userId: string } };
  let first = '';
  let second = '';
  let amazon = '';
  let other = '';
  let mug = '';
  let bowl = '';

  const only = (...companyIds: string[]): TenantContext => ({ ...ctx, companyIds });
  const refusal = (p: Promise<unknown>) =>
    p.then(
      () => 'saved',
      (err: unknown) => (err instanceof FinanceRefused ? err.code : String(err)),
    );

  /** One row, in this test's workspace. The column names are this file's own. */
  const put = async (table: string, row: Record<string, unknown>) => {
    const all = { workspace_id: ctx.workspaceId, ...row };
    const keys = Object.keys(all);
    await owner.query(
      `INSERT INTO app.${table} (${keys.join(', ')})
       VALUES (${keys.map((_, i) => `$${String(i + 1)}`).join(', ')})`,
      Object.values(all),
    );
  };
  const created = { created_at: NOW, updated_at: NOW };

  const profile = async (
    over: { company?: string; seller?: string | null; name?: string | null; picked?: boolean } = {},
  ) => {
    const { company = first, seller = amazon, name = 'UK', picked = true } = over;
    const [account, id] = [randomUUID(), randomUUID()];
    await put('channel_accounts', {
      id: account,
      company_id: company,
      provider: 'amazon_ads',
      display_name: 'Adverts',
    });
    await put('ads_accounts', {
      channel_account_id: account,
      company_id: company,
      authorised_at: NOW,
      created_at: NOW,
    });
    await put('ads_profiles', {
      id,
      company_id: company,
      source: 'amazon',
      channel_account_id: account,
      amazon_profile_id: String(parseInt(id.replaceAll('-', '').slice(0, 12), 16)),
      name,
      picked,
      can_edit: true,
      amazon_account_id: seller,
      ...created,
    });
    return { id, company };
  };
  type Profile = Awaited<ReturnType<typeof profile>>;
  const uploaded = async (company: string): Promise<Profile> => {
    const id = randomUUID();
    await put('ads_profiles', { id, company_id: company, source: 'csv', ...created });
    return { id, company };
  };
  const of = (p: Profile) => ({ profile_id: p.id, company_id: p.company });

  /** OmniBridge holds these days of all four reports. */
  const held = async (p: Profile, from: string, to = '2026-12-14', done = false) => {
    await owner.query('DELETE FROM app.ads_coverage WHERE profile_id = $1', [p.id]);
    for (const dataset of ['campaigns', 'targets', 'search_terms', 'products']) {
      await put('ads_coverage', {
        ...of(p),
        dataset,
        from_day: from,
        to_day: to,
        history_done: done,
        read_at: NOW,
      });
    }
  };
  const campaign = async (p: Profile, name = 'Mugs', over: Record<string, unknown> = {}) => {
    const id = randomUUID();
    await put('ads_campaigns', {
      ...of(p),
      id,
      amazon_campaign_id: `C-${id}`,
      name,
      ad_product: 'sponsored_products',
      state: 'enabled',
      read_at: NOW,
      ...over,
    });
    return id;
  };
  const adGroup = async (
    p: Profile,
    campaignId: string,
    name: string,
    over: Record<string, unknown> = {},
  ) => {
    const id = randomUUID();
    await put('ads_ad_groups', {
      ...of(p),
      id,
      campaign_id: campaignId,
      amazon_ad_group_id: `G-${id}`,
      name,
      state: 'enabled',
      read_at: NOW,
      ...over,
    });
    return id;
  };
  interface Place {
    campaign_id: string;
    ad_group_id: string | null;
  }
  const target = async (
    p: Profile,
    at: Place,
    text: string,
    over: Record<string, unknown> = {},
  ) => {
    const id = randomUUID();
    await put('ads_targets', {
      ...of(p),
      ...at,
      id,
      amazon_target_id: `T-${id}`,
      negative: false,
      kind: 'keyword',
      text,
      match_type: 'exact',
      state: 'enabled',
      read_at: NOW,
      ...over,
    });
    return id;
  };

  const measured = (m: Partial<AdsSums>) => {
    const { impressions, clicks, spend, sales, orders, units } = { ...NONE, ...m };
    return { impressions, clicks, spend_pence: spend, sales_pence: sales, orders, units };
  };
  const ran = (p: Profile, campaignId: string, day: string, m: Partial<AdsSums>) =>
    put('ads_campaign_days', { ...of(p), day, campaign_id: campaignId, ...measured(m) });
  const targeted = (p: Profile, at: Place, targetId: string, day: string, m: Partial<AdsSums>) =>
    put('ads_target_days', { ...of(p), ...at, day, target_id: targetId, ...measured(m) });
  let line = 0;
  const typed = (
    p: Profile,
    at: Place,
    targetId: string | null,
    term: string,
    m: Partial<AdsSums>,
    day = DAY,
  ) => {
    line += 1;
    return put('ads_term_days', {
      ...of(p),
      ...at,
      day,
      n: line,
      term,
      target_id: targetId,
      ...measured(m),
    });
  };
  const advertised = (
    p: Profile,
    campaignId: string,
    asin: string | null,
    sku: string | null,
    m: Partial<AdsSums>,
    day = DAY,
  ) => {
    line += 1;
    return put('ads_product_days', {
      ...of(p),
      day,
      n: line,
      campaign_id: campaignId,
      asin,
      seller_sku: sku,
      ...measured(m),
    });
  };
  const listing = (externalSku: string, sku: string, account = amazon) =>
    put('listings', {
      id: randomUUID(),
      channel_account_id: account,
      provider: 'amazon',
      origin: 'amazon',
      external_sku: externalSku,
      external_id: `A-${externalSku}`,
      title: 'Item',
      fulfilment: 'mfn',
      channel_qty: 1,
      master_sku_id: sku,
      mapping_source: 'manual',
      mapped_at: NOW,
      stock_mode: 'auto',
      discovered_at: NOW,
      last_seen_at: NOW,
      updated_at: NOW,
    });

  const names = async (over: Partial<Parameters<AdsFigureRepository['campaigns']>[1]>) =>
    (await ads.campaigns(ctx, { ...ASKED, ...over })).items.map((c) => c.name);

  beforeAll(async () => {
    cluster = await startRoleCluster('db-main', 'omnibridge', ['ob_owner', 'ob_app']);
    await migrateMain(cluster.connection('ob_owner'));
    db = new Kysely<MainDb>({
      dialect: new PostgresDialect({
        pool: new pg.Pool({ ...cluster.connection('ob_app'), max: 4 }),
      }),
    });
    owner = new pg.Pool({ connectionString: cluster.container.getConnectionUri(), max: 1 });
    ads = new AdsFigureRepository(db, { now: () => NOW });
  }, 300_000);

  afterAll(async () => {
    await db.destroy();
    await owner.end();
    await cluster.container.stop();
  });

  // Each test has its own workspace: a seller account in each of two companies.
  beforeEach(async () => {
    const workspaceId = randomUUID();
    const ids = Array.from({ length: 6 }, () => randomUUID());
    [first = '', second = '', amazon = '', other = '', mug = '', bowl = ''] = ids;
    ctx = { workspaceId, companyIds: [first, second] };
    const userId = randomUUID();
    by = { actor: { kind: 'user', userId } };
    await owner.query(`INSERT INTO app.users (id, email, name) VALUES ($1::uuid, $2, 'Admin')`, [
      userId,
      `${userId}@example.test`,
    ]);
    await owner.query(`INSERT INTO app.workspaces (id, name) VALUES ($1, 'Adverts')`, [
      workspaceId,
    ]);
    for (const [id, name, account] of [
      [first, 'Alpha', amazon],
      [second, 'Beta', other],
    ]) {
      await put('companies', {
        id,
        legal_name: name,
        trading_name: name,
        address_line1: '1 Road',
        address_city: 'Town',
        address_postcode: 'TE1 1ST',
      });
      await put('channel_accounts', {
        id: account,
        company_id: id,
        provider: 'amazon',
        display_name: `${String(name)} seller`,
      });
    }
    for (const [id, sku] of [
      [mug, 'MUG'],
      [bowl, 'BOWL'],
    ]) {
      await put('master_skus', {
        id,
        sku,
        title: `${String(sku)} title`,
        short_description: sku,
        ...created,
      });
    }
  });

  it('[AD-1] on a muddle of days the list adds up to the summary on every page, and so does the series', async () => {
    const upTo = prng(7);
    const profiles = [await profile(), await profile({ company: second, seller: other })];
    const all: { company: string; name: string; day: string; m: AdsSums }[] = [];
    for (const [i, p] of profiles.entries()) {
      await held(p, OCT.from);
      for (let c = 0; c < 4; c += 1) {
        const name = `Campaign ${String(i)}${String(c)}`;
        const id = await campaign(p, name);
        for (let day = OCT.from; day <= '2026-12-05'; day = addDays(day, 1 + upTo(4))) {
          const m = {
            impressions: upTo(5_000),
            clicks: upTo(90),
            spend: BigInt(upTo(4_000)),
            sales: BigInt(upTo(2) * upTo(9_000)),
            orders: upTo(6),
            units: upTo(9),
          };
          await ran(p, id, day, m);
          all.push({ company: p.company, name, day, m });
        }
      }
    }
    for (const companyId of [undefined, first]) {
      const scope = companyId === undefined ? {} : { companyId };
      const sum = ({ from, to }: DayRange, name?: string) =>
        added(
          all
            .filter((r) => r.day >= from && r.day <= to)
            .filter((r) => companyId === undefined || r.company === companyId)
            .filter((r) => name === undefined || r.name === name)
            .map((r) => r.m),
        );
      const s = await ads.summary(ctx, { range: NOV, before: OCT, ...scope });
      expect([s.metrics, s.before]).toEqual([sum(NOV), sum(OCT)]);
      expect(added(s.series.map((p) => p.metrics))).toEqual(s.metrics);
      expect(added(s.beforeSeries.map((p) => p.metrics))).toEqual(s.before);
      expect(s.series.map((p) => p.day)).toEqual(
        Array.from({ length: 30 }, (_, i) => addDays(NOV.from, i)),
      );
      expect(s.beforeSeries).toHaveLength(31);

      const whole = await ads.campaigns(ctx, { ...ASKED, ...scope });
      const paged = [];
      for (let offset = 0; offset < whole.total + 3; offset += 3) {
        const page = await ads.campaigns(ctx, { ...ASKED, ...scope, page: { offset, limit: 3 } });
        expect(page.total).toBe(companyId === undefined ? 8 : 4);
        expect(page.totals).toEqual({ metrics: s.metrics, before: s.before, provisional: false });
        paged.push(...page.items);
      }
      expect(paged).toEqual(whole.items);
      for (const row of whole.items) {
        expect(row.metrics, row.name).toEqual(sum(NOV, row.name));
        expect(row.before, row.name).toEqual(sum(OCT, row.name));
      }
      const spends = whole.items.map((r) => r.metrics.spend);
      expect(spends).toEqual([...spends].sort((a, b) => (a < b ? 1 : a > b ? -1 : 0)));
    }
  });

  it('[AD-1] sorts by each figure; rows without sales are last by ACOS either way, and a name goes A to Z', async () => {
    const p = await profile();
    for (const [name, m] of [
      ['ten', { spend: 100n, sales: 1_000n, clicks: 9, impressions: 10, orders: 1 }],
      ['Thirty', { spend: 300n, sales: 1_000n, clicks: 1, impressions: 40, orders: 3 }],
      ['none B', { spend: 50n, clicks: 5, impressions: 30 }],
      ['None A', { spend: 500n, clicks: 7, impressions: 20 }],
    ] as const) {
      await ran(p, await campaign(p, name), DAY, m);
    }
    expect(await names({ sort: 'acos', order: 'desc' })).toEqual([
      'Thirty',
      'ten',
      'None A',
      'none B',
    ]);
    expect(await names({ sort: 'acos', order: 'asc' })).toEqual([
      'ten',
      'Thirty',
      'None A',
      'none B',
    ]);
    for (const order of ['asc', 'desc'] as const) {
      expect(await names({ sort: 'name', order })).toEqual(['None A', 'none B', 'ten', 'Thirty']);
    }
    expect(await names({ sort: 'spend' })).toEqual(['None A', 'Thirty', 'ten', 'none B']);
    expect(await names({ sort: 'spend', order: 'asc' })).toEqual([
      'none B',
      'ten',
      'Thirty',
      'None A',
    ]);
    expect(await names({ sort: 'clicks' })).toEqual(['ten', 'None A', 'none B', 'Thirty']);
    expect(await names({ sort: 'impressions' })).toEqual(['Thirty', 'none B', 'None A', 'ten']);
    // The same figure: by name.
    expect(await names({ sort: 'sales' })).toEqual(['ten', 'Thirty', 'None A', 'none B']);
    expect(await names({ sort: 'orders' })).toEqual(['Thirty', 'ten', 'None A', 'none B']);
  });

  it('[AD-1] finds by a part of the name, where % is an ordinary character, and by kind of advert', async () => {
    const p = await profile();
    await ran(p, await campaign(p, 'Mugs 50% off'), DAY, { spend: 10n });
    const brand = await campaign(p, 'Brand mugs', { ad_product: 'sponsored_brands' });
    await ran(p, brand, DAY, { spend: 7n });
    await campaign(p, 'Bowls');
    expect(await names({ q: 'MUG' })).toEqual(['Mugs 50% off', 'Brand mugs']);
    expect(await names({ q: '0% o' })).toEqual(['Mugs 50% off']);
    expect(await names({ q: '%' })).toEqual(['Mugs 50% off']);
    expect(await names({ q: 'teapot' })).toEqual([]);
    expect((await ads.campaigns(ctx, { ...ASKED, q: 'brand' })).totals.metrics.spend).toBe(7n);
    expect(await names({ adProduct: 'sponsored_brands' })).toEqual(['Brand mugs']);
    const about = { range: NOV, before: OCT };
    const spend = async (over: object) =>
      (await ads.summary(ctx, { ...about, ...over })).metrics.spend;
    expect(await spend({ adProduct: 'sponsored_brands' })).toBe(7n);
    expect(await spend({ campaignId: brand })).toBe(7n);
    expect(await spend({})).toBe(17n);
  });

  it('[AD-1] what is archived, or known from a report alone, is listed only with figures in the period', async () => {
    const p = await profile();
    const live = await campaign(p, 'Live');
    await campaign(p, 'Paused', { state: 'paused' });
    const gone = { state: 'archived' };
    await ran(p, await campaign(p, 'Ended now', gone), DAY, { spend: 5n });
    await ran(p, await campaign(p, 'Ended before', gone), '2026-10-10', { spend: 5n });
    await ran(p, await campaign(p, 'Ended idle', gone), DAY, {});
    expect(await names({ sort: 'name' })).toEqual(['Ended now', 'Live', 'Paused']);
    expect(await names({ sort: 'name', state: 'archived' })).toEqual([
      'Ended before',
      'Ended idle',
      'Ended now',
    ]);
    expect(await names({ state: 'paused' })).toEqual(['Paused']);

    const reported = { read_at: null };
    const seen = { campaign_id: live, ad_group_id: await adGroup(p, live, 'Seen', reported) };
    await adGroup(p, live, 'Unseen', reported);
    await adGroup(p, live, 'Archived', gone);
    await adGroup(p, live, 'Open');
    await target(p, seen, 'idle', reported);
    await target(p, seen, 'archived', gone);
    await target(p, seen, 'open');
    await targeted(p, seen, await target(p, seen, 'clicked', reported), DAY, { clicks: 1 });
    const asked = { ...ASKED, sort: 'name' } as const;
    expect((await ads.adGroups(ctx, asked)).items.map((g) => g.name)).toEqual(['Open', 'Seen']);
    expect((await ads.targets(ctx, asked)).items.map((t) => t.text)).toEqual(['clicked', 'open']);
    expect((await ads.campaign(ctx, live)).adGroups).toBe(1);
  });

  it('[AD-1] one campaign: its settings, its ad groups, targets and negatives, and nothing of another one', async () => {
    const p = await profile();
    const one = await campaign(p, 'One', {
      targeting: 'manual',
      budget_period: 'daily',
      budget_pence: 1_500,
      bid_strategy: 'down_only',
      start_date: '2026-09-01',
    });
    const two = await campaign(p, 'Two');
    const a = {
      campaign_id: one,
      ad_group_id: await adGroup(p, one, 'A', { default_bid_pence: 45 }),
    };
    const b = { campaign_id: one, ad_group_id: await adGroup(p, one, 'B') };
    const c = { campaign_id: two, ad_group_id: await adGroup(p, two, 'C') };
    await targeted(p, a, await target(p, a, 'red mug', { bid_pence: 60 }), DAY, { spend: 30n });
    await targeted(p, a, await target(p, a, 'blue mug'), DAY, { spend: 20n });
    await targeted(p, b, await target(p, b, 'cup'), DAY, { spend: 9n });
    await targeted(p, c, await target(p, c, 'bowl'), DAY, { spend: 400n });
    const never = { negative: true, match_type: 'phrase' };
    await target(p, { campaign_id: one, ad_group_id: null }, 'free', never);
    await target(p, a, 'cheap', never);
    await target(p, a, 'was cheap', { ...never, state: 'archived' });
    await target(p, c, 'plastic', never);

    expect(await ads.campaign(ctx, one)).toEqual({
      id: one,
      profileId: p.id,
      companyId: first,
      amazonCampaignId: `C-${one}`,
      name: 'One',
      adProduct: 'sponsored_products',
      targeting: 'manual',
      state: 'enabled',
      budget: { period: 'daily', amount: 1_500n },
      waitingChanges: 0,
      lastChangeFailed: false,
      startDate: '2026-09-01',
      endDate: null,
      bidStrategy: 'down_only',
      adGroups: 2,
      readAt: NOW,
    });
    expect(await refusal(ads.campaign(ctx, randomUUID()))).toBe('not_found');

    const groups = await ads.adGroups(ctx, { ...ASKED, campaignId: one });
    expect(
      groups.items.map((g) => [g.name, g.campaign.name, g.defaultBid, g.metrics.spend]),
    ).toEqual([
      ['A', 'One', 45n, 50n],
      ['B', 'One', null, 9n],
    ]);
    expect([groups.total, groups.totals.metrics.spend]).toEqual([2, 59n]);
    const targets = await ads.targets(ctx, { ...ASKED, campaignId: one });
    expect(targets.items.map((t) => [t.text, t.adGroup?.name, t.bid, t.metrics.spend])).toEqual([
      ['red mug', 'A', 60n, 30n],
      ['blue mug', 'A', null, 20n],
      ['cup', 'B', null, 9n],
    ]);
    expect(targets.totals).toEqual(groups.totals);
    const inB = await ads.targets(ctx, { ...ASKED, adGroupId: b.ad_group_id });
    expect(inB.items.map((t) => t.text)).toEqual(['cup']);

    const page = { offset: 0, limit: 50 };
    const negatives = await ads.negatives(ctx, { campaignId: one, page });
    expect(negatives.total).toBe(2);
    expect(negatives.items.map((n) => [n.text, n.matchType, n.adGroup?.name])).toEqual([
      ['cheap', 'phrase', 'A'],
      ['free', 'phrase', undefined],
    ]);
    const second = await ads.negatives(ctx, { page: { offset: 1, limit: 1 } });
    expect([second.total, second.items.map((n) => n.text)]).toEqual([3, ['free']]);

    // One that is not there is an empty list, not an error.
    for (const nowhere of [{ campaignId: randomUUID() }, { profileId: randomUUID() }]) {
      for (const list of LISTS) {
        const found = await ads[list](ctx, { ...ASKED, ...nowhere });
        expect(found, list).toEqual({
          items: [],
          total: 0,
          totals: { metrics: adsMetrics(NONE), before: adsMetrics(NONE), provisional: false },
          freshness: null,
        });
      }
    }
  });

  it('[AD-1][ADS-3] search terms: one row for each target that matched, over the days', async () => {
    const p = await profile();
    const id = await campaign(p);
    const at = { campaign_id: id, ad_group_id: await adGroup(p, id, 'Group') };
    const [exact, broad] = [await target(p, at, 'mug'), await target(p, at, 'mugs')];
    await typed(p, at, exact, 'red mug', { clicks: 2, spend: 40n });
    await typed(p, at, exact, 'red mug', { clicks: 1, spend: 20n }, '2026-11-11');
    await typed(p, at, broad, 'red mug', { clicks: 1, spend: 15n });
    await typed(p, { ...at, ad_group_id: null }, null, 'cup', { clicks: 1, spend: 5n });
    await typed(p, at, exact, 'old mug', { clicks: 1, spend: 9n }, '2026-10-10');
    const terms = await ads.searchTerms(ctx, ASKED);
    expect(
      terms.items.map((t) => [t.term, t.target?.text, t.metrics.spend, t.before.spend]),
    ).toEqual([
      ['red mug', 'mug', 60n, 0n],
      ['red mug', 'mugs', 15n, 0n],
      ['cup', undefined, 5n, 0n],
      // Its figures are in the comparison, so the totals compare like with like.
      ['old mug', 'mug', 0n, 9n],
    ]);
    expect(terms.items[2]).toMatchObject({ target: null, adGroup: null });
    expect([terms.totals.metrics.spend, terms.totals.before.spend]).toEqual([80n, 9n]);
    const red = await ads.searchTerms(ctx, { ...ASKED, q: 'red' });
    expect([red.total, red.totals.metrics.clicks]).toEqual([2, 4]);
  });

  it("[AD-6] a product has the Master SKU of its listing in the profile's own seller account", async () => {
    const p = await profile();
    const id = await campaign(p);
    await listing('AD-MUG', mug);
    await advertised(p, id, 'B01', 'AD-MUG', { spend: 60n });
    await advertised(p, id, 'B01', 'AD-MUG', { spend: 40n }, '2026-11-11');
    await advertised(p, id, 'B02', 'LOOSE', { spend: 30n });
    await advertised(p, id, 'B03', null, { spend: 20n });
    const read = async (over: Partial<AdsListAsked> = {}) =>
      (await ads.products(ctx, { ...ASKED, ...over })).items.map((r) => [
        r.asin,
        r.sellerSku,
        r.masterSku?.sku ?? null,
        r.metrics.spend,
      ]);
    const loose = ['B02', 'LOOSE', null, 30n];
    const brand = ['B03', null, null, 20n];
    expect(await read()).toEqual([['B01', 'AD-MUG', 'MUG', 100n], loose, brand]);
    expect(await read({ q: 'mug title' })).toEqual([['B01', 'AD-MUG', 'MUG', 100n]]);
    expect(await read({ q: 'b03' })).toEqual([brand]);
    // A listing mapped later counts at once.
    await listing('LOOSE', bowl);
    expect((await read())[1]).toEqual(['B02', 'LOOSE', 'BOWL', 30n]);

    // Another seller has the same code on something else; a third shares both.
    const q = await profile({ company: second, seller: other });
    await listing('AD-MUG', bowl, other);
    await advertised(q, await campaign(q), 'B01', 'AD-MUG', { spend: 7n });
    const r = await profile({ seller: amazon });
    await advertised(r, await campaign(r), 'B01', 'AD-MUG', { spend: 1n });
    expect((await read({ q: 'AD-MUG' })).sort()).toEqual([
      ['B01', 'AD-MUG', 'BOWL', 7n],
      ['B01', 'AD-MUG', 'MUG', 101n],
    ]);
    expect((await ads.products(ctx, ASKED)).totals.metrics.spend).toBe(158n);
  });

  it('[ADS-3] a user without the company, or of another workspace, sees nothing of its adverts anywhere', async () => {
    const p = await profile();
    await held(p, OCT.from);
    const id = await campaign(p);
    const at = { campaign_id: id, ad_group_id: await adGroup(p, id, 'Group') };
    const keyword = await target(p, at, 'mug');
    await target(p, at, 'free', { negative: true });
    for (const day of [DAY, '2026-10-10', '2026-12-10']) {
      await ran(p, id, day, { spend: 10n });
      await targeted(p, at, keyword, day, { spend: 10n });
      await typed(p, at, keyword, 'red mug', { spend: 10n }, day);
      await advertised(p, id, 'B01', 'AD-MUG', { spend: 10n }, day);
    }
    const page = { offset: 0, limit: 50 };
    const nothing = adsMetrics(NONE);
    const freshness = (c: TenantContext, ids?: string[]) =>
      withTenantTransaction(db, c, (trx) => readFreshness(trx, c, TODAY, ids));

    // The user of the company does see it, so the empty answers below mean something.
    for (const list of LISTS) expect((await ads[list](ctx, ASKED)).total, list).toBe(1);
    expect((await ads.negatives(ctx, { page })).total).toBe(1);
    expect((await freshness(ctx)).size).toBe(1);

    const strangers = [only(second), only(), { ...ctx, workspaceId: randomUUID() }];
    for (const c of strangers) {
      for (const range of [NOV, DEC]) {
        for (const scope of [{}, { profileId: p.id }, { campaignId: id }]) {
          const asked = { ...ASKED, ...scope, range };
          for (const list of LISTS) {
            expect(await ads[list](c, asked), list).toEqual({
              items: [],
              total: 0,
              totals: { metrics: nothing, before: nothing, provisional: false },
              freshness: null,
            });
          }
          const s = await ads.summary(c, asked);
          expect(s).toMatchObject({
            metrics: nothing,
            before: nothing,
            provisional: false,
            freshness: null,
          });
          expect([...s.series, ...s.beforeSeries].every((d) => d.metrics.spend === 0n)).toBe(true);
          expect(await ads.negatives(c, { ...scope, page })).toEqual({ items: [], total: 0 });
        }
      }
      expect(await ads.profiles(c)).toEqual([]);
      expect(await refusal(ads.campaign(c, id))).toBe('not_found');
      expect((await freshness(c, [p.id])).size).toBe(0);
      const asked = { ...ASKED, companyId: first };
      for (const list of LISTS) expect(await refusal(ads[list](c, asked)), list).toBe('not_found');
      expect(await refusal(ads.summary(c, asked))).toBe('not_found');
      expect(await refusal(ads.negatives(c, asked))).toBe('not_found');
      expect(await refusal(ads.profiles(c, { companyId: first }))).toBe('not_found');
    }
  });

  it('[ADS-3][AD-5] says how far the reports of each profile are, and a list has the least fresh', async () => {
    const none = { lastReadAt: null, from: null, to: null, provisionalFrom: null };
    const csv = await uploaded(second);
    await profile({ company: second, name: 'Not picked', picked: false });
    expect(await ads.profiles(ctx)).toEqual([
      {
        id: csv.id,
        companyId: second,
        name: 'Uploaded reports',
        source: 'csv',
        canEdit: false,
        freshness: { ...none, history: 'none', late: false },
      },
    ]);
    // Its uploads count no more once the company has a profile that Amazon fills (ADS-5).
    const [p, q] = [await profile({ name: null }), await profile({ company: second, name: 'B' })];
    await profile({ name: 'Not picked', picked: false });
    expect(await ads.profiles(ctx)).toEqual([
      {
        id: p.id,
        companyId: first,
        name: 'Amazon Ads',
        source: 'amazon',
        canEdit: true,
        freshness: { ...none, history: 'reading', late: true },
      },
      {
        id: q.id,
        companyId: second,
        name: 'B',
        source: 'amazon',
        canEdit: true,
        freshness: { ...none, history: 'reading', late: true },
      },
    ]);
    expect((await ads.profiles(ctx, { companyId: second })).map((x) => x.id)).toEqual([q.id]);

    const fresh = async (x: Profile) =>
      (await ads.profiles(ctx)).find((row) => row.id === x.id)?.freshness;
    // The day before yesterday is in time; the one before it is late.
    await held(p, '2026-10-01', '2026-12-13');
    expect(await fresh(p)).toEqual({
      lastReadAt: NOW,
      from: '2026-10-01',
      to: '2026-12-13',
      provisionalFrom: '2026-12-01',
      history: 'reading',
      late: false,
    });
    await held(p, '2026-10-01', '2026-12-12', true);
    expect(await fresh(p)).toMatchObject({ history: 'done', late: true });
    await owner.query(
      `UPDATE app.ads_coverage SET history_done = false WHERE profile_id = $1 AND dataset = 'products'`,
      [p.id],
    );
    expect(await fresh(p)).toMatchObject({ history: 'reading' });
    const pick = (picked: boolean) =>
      owner.query('UPDATE app.ads_profiles SET picked = $1 WHERE id = $2', [picked, q.id]);
    await held(csv, '2026-10-01', '2026-10-31');
    await pick(false);
    expect(await fresh(csv)).toMatchObject({ to: '2026-10-31', history: 'none', late: false });

    const least = async (over: object = {}) => {
      const s = await ads.summary(ctx, { range: NOV, before: OCT, ...over });
      expect((await ads.targets(ctx, { ...ASKED, ...over })).freshness).toEqual(s.freshness);
      return s.freshness;
    };
    await held(q, '2026-10-01', '2026-12-14');
    // A late one comes before an upload that is older.
    expect(await least()).toMatchObject({ to: '2026-12-12', late: true });
    expect(await least({ companyId: second })).toMatchObject({ to: '2026-10-31', late: false });
    await pick(true);
    expect(await least({ companyId: second })).toMatchObject({ to: '2026-12-14', late: false });
    expect(await least({ profileId: q.id })).toMatchObject({ to: '2026-12-14', late: false });
  });

  it('[AD-5] a figure is Provisional when the range has a day held that Amazon still corrects', async () => {
    const [p, q] = [await profile(), await profile({ company: second })];
    await held(p, '2026-10-01', '2026-12-14');
    await held(q, '2026-10-01', '2026-11-30');
    for (const x of [p, q]) await campaign(x, x === p ? 'Fresh' : 'Stopped');
    const read = async (range: DayRange) => {
      const list = await ads.campaigns(ctx, { ...ASKED, sort: 'name', range });
      const s = await ads.summary(ctx, { range, before: OCT });
      expect(s.provisional).toBe(list.totals.provisional);
      return [list.totals.provisional, ...list.items.map((r) => r.provisional)];
    };
    expect(await read(NOV)).toEqual([false, false, false]);
    expect(await read(DEC)).toEqual([true, true, false]);
    expect(await read({ from: '2026-11-20', to: '2026-12-01' })).toEqual([true, true, false]);
    // A day nobody holds yet is not Provisional, it is not there.
    expect(await read({ from: '2026-12-15', to: '2026-12-15' })).toEqual([false, false, false]);
    await ads.saveSettings(ctx, by, { ...ADS_DEFAULTS, provisionalDays: 15, expectedVersion: 0 });
    expect(await read(NOV)).toEqual([true, true, true]);
  });

  it('[AD-4][AD-5] the settings: defaults, no overwriting, and every change is audited', async () => {
    expect(await ads.settings(ctx)).toEqual({ ...ADS_DEFAULTS, version: 0 });
    const save = (expectedVersion: number, over: object = {}) =>
      ads.saveSettings(ctx, by, { ...ADS_DEFAULTS, ...over, expectedVersion });
    expect(await refusal(save(1))).toBe('version_conflict');
    // Two people at once, both of whom saw the defaults: one of them is told.
    const both = await Promise.all([
      refusal(save(0, { negativeDays: 60 })),
      refusal(save(0, { negativeDays: 60 })),
    ]);
    expect(both.sort()).toEqual(['saved', 'version_conflict']);
    expect(await save(1, { negativeDays: 60, negativeMinSpend: 2_500n })).toEqual({
      ...ADS_DEFAULTS,
      negativeDays: 60,
      negativeMinSpend: 2_500n,
      version: 2,
    });
    expect(await refusal(save(1, { ruleWaitDays: 3 }))).toBe('version_conflict');
    // Saved again as it is: nothing to tell.
    expect(await save(2, { negativeDays: 60, negativeMinSpend: 2_500n })).toMatchObject({
      version: 3,
    });
    expect(await ads.settings(ctx)).toMatchObject({ negativeMinSpend: 2_500n, version: 3 });

    const { rows } = await owner.query<{ user_id: string; before: object; after: object }>(
      `SELECT user_id, before, after FROM app.audit_events
        WHERE workspace_id = $1 AND action = 'advertising.settings_changed'
        ORDER BY occurred_at, id`,
      [ctx.workspaceId],
    );
    expect(rows).toEqual([
      { user_id: by.actor.userId, before: { negative_days: 30 }, after: { negative_days: 60 } },
      {
        user_id: by.actor.userId,
        before: { negative_min_spend_pence: 1_000 },
        after: { negative_min_spend_pence: 2_500 },
      },
    ]);
  });

  // ---- T-1902 ----------------------------------------------------------------------------------

  const editsOf = () => {
    const changes = new AdsChangeRepository(db, {
      enqueue: (c, write) => new OutboundWriteRepository(db).insert(c, write, NOW),
      now: () => NOW,
    });
    const enqueue: AdsEnqueue = (c, write) => new OutboundWriteRepository(db).insert(c, write, NOW);
    return { changes, drafts: new AdsDraftRepository(db, { changes, enqueue, now: () => NOW }) };
  };
  const adsRefusal = (p: Promise<unknown>) =>
    p.then(
      () => 'done',
      (err: unknown) => (err instanceof AdsEditRefused ? err.code : String(err)),
    );
  const negative = (id: string, text: string): AdsEdit => ({
    kind: 'negative_add',
    id,
    from: { pence: null, word: null },
    to: { pence: null, word: 'exact' },
    text,
  });
  const PAGE = { offset: 0, limit: 50 };
  const suggested = async (c = ctx) =>
    (await ads.negativeSuggestions(c, { page: PAGE })).items.map((i) => [i.term, i.metrics.spend]);

  it('[AD-4] a term with one order, or below the spend, is never suggested; the days and the limit are the settings', async () => {
    const p = await profile();
    await held(p, OCT.from);
    const id = await campaign(p);
    const at = { campaign_id: id, ad_group_id: await adGroup(p, id, 'Group') };
    const spend = (term: string, amount: bigint, day: string, orders = 0, where = at) =>
      typed(p, where, null, term, { spend: amount, orders }, day);
    // £10.00 over the 30 days up to yesterday, 15 November to 14 December.
    await spend('red mug', 600n, '2026-11-15');
    await spend('Red Mug', 400n, '2026-12-14');
    await spend('a penny short', 999n, '2026-12-01');
    await spend('sold once', 5_000n, '2026-12-01');
    await spend('sold once', 1n, '2026-12-02', 1);
    await spend('too old', 900n, '2026-11-14');
    await spend('too old', 900n, '2026-11-15');
    await spend('today', 5_000n, TODAY);
    await spend('b0abcdefgh', 5_000n, '2026-12-01');
    // The same words in another ad group are a term of their own.
    const twin = { campaign_id: id, ad_group_id: await adGroup(p, id, 'Twin') };
    await spend('sold once', 1_000n, '2026-12-01', 0, twin);
    // Nothing runs here any more, and Sponsored Brands takes no edits of this kind.
    for (const over of [{ state: 'archived' }, { ad_product: 'sponsored_brands' }]) {
      const other = await campaign(p, 'Other', over);
      const there = { campaign_id: other, ad_group_id: await adGroup(p, other, 'Group') };
      await spend('elsewhere', 5_000n, '2026-12-01', 0, there);
    }
    expect((await suggested()).sort()).toEqual([
      ['red mug', 1_000n],
      ['sold once', 1_000n],
    ]);
    expect(await ads.negativeSuggestions(ctx, { page: PAGE })).toMatchObject({
      total: 2,
      range: { from: '2026-11-15', to: '2026-12-14' },
      minSpend: 1_000n,
    });
    await ads.saveSettings(ctx, by, {
      ...ADS_DEFAULTS,
      negativeMinSpend: 999n,
      negativeDays: 31,
      expectedVersion: 0,
    });
    expect((await suggested()).map(([term]) => term).sort()).toEqual([
      'a penny short',
      'red mug',
      'sold once',
      'too old',
    ]);
  });

  it('[AD-4] a term that a negative covers, one that waits included, is not suggested again', async () => {
    const p = await profile();
    await held(p, OCT.from);
    const id = await campaign(p);
    const at = { campaign_id: id, ad_group_id: await adGroup(p, id, 'Group') };
    for (const term of ['free red mug', 'mug repair', 'blue mug', 'green mug']) {
      await typed(p, at, null, term, { spend: 2_000n }, '2026-12-01');
    }
    await target(p, at, 'free red', { negative: true, match_type: 'phrase' });
    await target(p, { ...at, ad_group_id: null }, 'Mug  Repair', { negative: true });
    await target(p, at, 'blue mug', { negative: true, state: 'archived' });
    expect((await suggested()).map(([term]) => term).sort()).toEqual(['blue mug', 'green mug']);
    const { changes } = editsOf();
    const send = (edits: AdsEdit[], confirmed = true) =>
      changes.send(ctx, by.actor, edits, { confirmed });
    const both = [negative(at.ad_group_id, 'blue mug'), negative(at.ad_group_id, 'green mug')];
    expect(await adsRefusal(send(both, false))).toBe('confirmation_required');
    await send(both);
    expect(await suggested()).toEqual([]);
  });

  it('[ADS-5] a report is uploaded into the same figures; the same file again changes nothing, and a newer one replaces its days', async () => {
    const imports = new AdsImportRepository(db, { now: () => NOW });
    const HEAD =
      'Date,Currency,Campaign Name,Impressions,Clicks,Spend,14 Day Total Orders (#),14 Day Total Sales\n';
    const file = (...rows: string[]) => HEAD + rows.join('\n');
    const upload = (csv: string, over: { apply?: boolean; companyId?: string } = {}) => {
      const read = readAdsCsv(csv, { today: TODAY });
      expect(read.errors).toEqual([]);
      return imports.run(ctx, by, {
        companyId: over.companyId ?? first,
        report: read.report ?? 'campaigns',
        rows: read.rows,
        apply: over.apply ?? true,
      });
    };
    const november = file(
      '2026-11-01,GBP,Mugs,100,10,£5.00,1,£20.00',
      '2026-11-03,GBP,Mugs,50,5,£2.50,0,£0.00',
      '2026-11-03,GBP,Bowls,10,1,£0.40,0,£0.00',
    );
    const figures = async () => {
      const { items, totals } = await ads.campaigns(ctx, { ...ASKED, companyId: first });
      return [items.map((c) => [c.name, c.metrics.spend]), totals.metrics.spend];
    };
    expect(await upload(november, { apply: false })).toMatchObject({
      range: { from: '2026-11-01', to: '2026-11-03' },
      daysReplaced: 0,
      totals: { spend: 790n, sales: 2_000n, orders: 1, clicks: 16 },
    });
    expect(await figures()).toEqual([[], 0n]);

    await upload(november);
    const stored = [
      [
        ['Mugs', 750n],
        ['Bowls', 40n],
      ],
      790n,
    ];
    expect(await figures()).toEqual(stored);
    expect(await upload(november)).toMatchObject({ daysReplaced: 2 });
    expect(await figures()).toEqual(stored);

    // Every day from the first to the last of a file is the file's; the others stay.
    await upload(
      file('2026-11-02,GBP,Mugs,1,1,£1.00,0,£0.00', '2026-11-03,GBP,Mugs,1,1,£2.00,0,£0.00'),
    );
    expect(await figures()).toEqual([
      [
        ['Mugs', 800n],
        ['Bowls', 0n],
      ],
      800n,
    ]);
    expect((await ads.profiles(ctx, { companyId: first })).map((x) => x.source)).toEqual(['csv']);
    // The one seller account of the company is the one whose adverts these are.
    const { rows } = await owner.query(
      `SELECT amazon_account_id AS seller FROM app.ads_profiles WHERE company_id = $1`,
      [first],
    );
    expect(rows).toEqual([{ seller: amazon }]);
    const { rows: audited } = await owner.query<{ after: unknown }>(
      `SELECT after FROM app.audit_events
        WHERE workspace_id = $1 AND action = 'advertising.report_imported' ORDER BY occurred_at, id`,
      [ctx.workspaceId],
    );
    expect(audited).toHaveLength(3);
    expect(audited[0]?.after).toEqual({
      report: 'campaigns',
      from: '2026-11-01',
      to: '2026-11-03',
      row_count: 3,
    });
  });

  it('[ADS-5] all four reports, by the names in the file', async () => {
    const imports = new AdsImportRepository(db, { now: () => NOW });
    const figures = '9,3,£1.50,1,£9.00';
    const cols = 'Impressions,Clicks,Spend,7 Day Total Orders (#),7 Day Total Sales';
    const files: [AdsCsvReport, string][] = [
      ['campaigns', `Date,Currency,Campaign Name,${cols}\n2026-11-10,GBP,Mugs,${figures}`],
      [
        'targets',
        `Date,Currency,Campaign Name,Ad Group Name,Targeting,Match Type,${cols}
2026-11-10,GBP,Mugs,Group,red mug,EXACT,${figures}
2026-11-10,GBP,Mugs,Group,red mug,BROAD,${figures}`,
      ],
      [
        'search_terms',
        `Date,Currency,Campaign Name,Ad Group Name,Targeting,Match Type,Customer Search Term,${cols}
2026-11-10,GBP,Mugs,Group,red mug,BROAD,big red mug,${figures}`,
      ],
      [
        'products',
        `Date,Currency,Campaign Name,Ad Group Name,Advertised ASIN,Advertised SKU,${cols}
2026-11-10,GBP,Mugs,Group,B0MUG00001,AD-MUG,${figures}`,
      ],
    ];
    await listing('AD-MUG', mug);
    for (const round of [1, 2]) {
      for (const [report, csv] of files) {
        const read = readAdsCsv(csv, { today: TODAY });
        expect([read.report, read.errors]).toEqual([report, []]);
        await imports.run(ctx, by, { companyId: first, report, rows: read.rows, apply: true });
      }
      expect((await ads.campaigns(ctx, ASKED)).totals.metrics.spend, String(round)).toBe(150n);
      const targets = await ads.targets(ctx, ASKED);
      expect(targets.items.map((t) => [t.text, t.matchType]).sort()).toEqual([
        ['red mug', 'broad'],
        ['red mug', 'exact'],
      ]);
      expect(await ads.searchTerms(ctx, ASKED)).toMatchObject({
        total: 1,
        items: [{ term: 'big red mug', campaign: { name: 'Mugs' }, adGroup: { name: 'Group' } }],
      });
      expect(await ads.products(ctx, ASKED)).toMatchObject({
        total: 1,
        items: [{ sellerSku: 'AD-MUG', masterSku: { sku: 'MUG' } }],
      });
    }
  });

  it('[ADS-5] no file is taken for a company with a connection, and older uploads then count no more', async () => {
    const p = await uploaded(first);
    await held(p, NOV.from, NOV.to);
    await ran(p, await campaign(p, 'Uploaded'), DAY, { spend: 700n });
    expect(await names({})).toEqual(['Uploaded']);
    const live = await profile({ picked: false });
    const imports = new AdsImportRepository(db);
    const run = (companyId: string, c = ctx) =>
      adsRefusal(imports.run(c, by, { companyId, report: 'campaigns', rows: [], apply: true }));
    expect(await run(first)).toBe('ads_connected');
    expect(await run(second)).toBe('done');
    // Until a profile is picked there is nothing else to show.
    expect(await names({})).toEqual(['Uploaded']);
    await owner.query('UPDATE app.ads_profiles SET picked = true WHERE id = $1', [live.id]);
    await held(live, NOV.from);
    await ran(live, await campaign(live, 'Read'), DAY, { spend: 300n });
    expect(await names({})).toEqual(['Read']);
    expect((await ads.summary(ctx, { range: NOV, before: OCT })).metrics.spend).toBe(300n);
  });

  it('[AD-2][AD-4][ADS-5] a user without the company, or of another workspace, can edit, see and upload nothing of it', async () => {
    const p = await profile();
    await held(p, OCT.from);
    const id = await campaign(p);
    const at = { campaign_id: id, ad_group_id: await adGroup(p, id, 'Group') };
    await typed(p, at, null, 'red mug', { spend: 5_000n }, '2026-12-01');
    const { changes, drafts } = editsOf();
    const imports = new AdsImportRepository(db);
    const { batchId } = await changes.send(ctx, by.actor, [negative(id, 'free')], {
      confirmed: false,
    });
    expect((await changes.list(ctx, { page: PAGE })).total).toBe(1);
    expect(await suggested()).toHaveLength(1);
    // T-1904: a new campaign that is not finished.
    const made = await drafts.create(ctx, by.actor, {
      profileId: p.id,
      name: 'Kettles',
      targeting: 'auto',
      dailyBudgetPence: 500,
      startDate: '2026-12-01',
      bidStrategy: 'down_only',
      adGroupName: 'All',
      defaultBidPence: 40,
      listingIds: [],
      keywords: [],
      negatives: [],
      switchOn: false,
    });
    const unfinished = async (c: TenantContext, scope: object = {}) =>
      (await drafts.list(c, { ...scope, page: PAGE })).items.map((d) => d.id);
    for (const scope of [{}, { companyId: first }, { profileId: p.id }]) {
      expect(await unfinished(ctx, scope)).toEqual([made.id]);
      expect(await unfinished(only(first), scope)).toEqual([made.id]);
    }
    expect(await unfinished(ctx, { companyId: second })).toEqual([]);
    expect(await unfinished(ctx, { profileId: randomUUID() })).toEqual([]);

    for (const c of [only(second), only(), { ...ctx, workspaceId: randomUUID() }]) {
      expect(await suggested(c)).toEqual([]);
      for (const scope of [{}, { batchId }, { profileId: p.id }, { campaignId: id }]) {
        const list = await changes.list(c, { ...scope, page: PAGE });
        expect(list).toEqual({ items: [], total: 0 });
      }
      const mine = negative(id, 'other');
      expect(await adsRefusal(changes.preview(c, [mine]))).toBe('not_found');
      expect(await adsRefusal(changes.send(c, by.actor, [mine], { confirmed: true }))).toBe(
        'not_found',
      );
      expect(await unfinished(c)).toEqual([]);
      expect(await unfinished(c, { profileId: p.id })).toEqual([]);
      expect(await adsRefusal(unfinished(c, { companyId: first }))).not.toBe('done');
      expect(await adsRefusal(drafts.get(c, made.id))).toBe('not_found');
      const listed = drafts.listings(c, { profileId: p.id, page: PAGE });
      expect(await adsRefusal(listed)).toBe('not_found');
      expect(await adsRefusal(drafts.get(c, randomUUID()))).toBe('not_found');
      const input = { companyId: first, report: 'campaigns' as const, rows: [], apply: true };
      expect(await adsRefusal(imports.run(c, by, input))).toBe('not_found');
    }
    expect((await changes.list(ctx, { page: PAGE })).total).toBe(2);
  });
});
