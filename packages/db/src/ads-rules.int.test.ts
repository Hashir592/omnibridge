import { randomUUID } from 'node:crypto';
import { addDays, type AdsRuleAction, type TenantContext } from '@omnibridge/core';
import { startRoleCluster, type RoleCluster } from '@omnibridge/testkit';
import { Kysely, PostgresDialect } from 'kysely';
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  AdsChangeRepository,
  adsEditLevel,
  AdsEditRefused,
  type AdsChangeResult,
  type AdsSeen,
} from './ads-changes.ts';
import { AdsRuleEngine } from './ads-rule-runs.ts';
import { AdsRuleRepository, type AdsRuleInput } from './ads-rules.ts';
import { AdsWarehouse } from './ads-warehouse.ts';
import { FinanceRefused } from './finance-shared.ts';
import { migrateMain } from './migrate.ts';
import { OutboundWriteRepository } from './outbound.ts';
import type { MainDb } from './schema.ts';

/** A Tuesday, 10:00 in London. */
const NOW = new Date('2026-12-15T10:00:00.000Z');
const HOUR = 3_600_000;
const EVERY = { offset: 0, limit: 500 };

const CUT: AdsRuleInput = {
  name: 'Dear keywords',
  appliesTo: 'targets',
  campaignIds: null,
  conditions: [{ metric: 'acos', is: 'above', value: 4_000 }],
  lookbackDays: 14,
  action: { kind: 'bid_down', percentBp: 1_000 },
  schedule: { kind: 'daily', time: '09:00' },
  maxChangeBp: 2_000,
  minBidPence: 10,
  maxBidPence: 500,
};
const PAUSE: AdsRuleInput = { ...CUT, name: 'Stop', action: { kind: 'pause' } };
/** £15 on Wednesday, Friday and Saturday. */
const WEEKEND: AdsRuleInput = {
  ...CUT,
  name: 'More at the weekend',
  appliesTo: 'campaigns',
  conditions: [],
  action: { kind: 'set_budget', amountPence: 1_500 },
  schedule: { kind: 'budget_days', days: [3, 5, 6] },
  maxChangeBp: 5_000,
};

/** T-1903 (AD-3, ADR-116 15) on real PostgreSQL: a rule can never spend or cut more than allowed. */
describe('Advertising rules (T-1903)', () => {
  let cluster: RoleCluster;
  let db: Kysely<MainDb>;
  let owner: pg.Pool;
  let changes: AdsChangeRepository;
  let rules: AdsRuleRepository;
  let engine: AdsRuleEngine;
  let clock = NOW;
  let ctx: TenantContext;
  let by: { userId: string };
  let company = '';
  /** Fails the next so many writes, as a worker that stops half way. */
  let breakAt: number | undefined;

  const put = async (table: string, row: Record<string, unknown>) => {
    const all = { workspace_id: ctx.workspaceId, ...row };
    const keys = Object.keys(all);
    await owner.query(
      `INSERT INTO app.${table} (${keys.join(', ')})
       VALUES (${keys.map((_, i) => `$${String(i + 1)}`).join(', ')})`,
      Object.values(all),
    );
  };
  const rowsOf = async <T extends pg.QueryResultRow>(text: string, values: unknown[] = []) =>
    (await owner.query<T>(text, values)).rows;

  // ---- A shop with adverts ---------------------------------------------------------------------

  interface Profile {
    id: string;
    company: string;
    account: string;
  }
  const profile = async (companyId = company): Promise<Profile> => {
    const [account, id] = [randomUUID(), randomUUID()];
    await put('channel_accounts', {
      id: account,
      company_id: companyId,
      provider: 'amazon_ads',
      display_name: 'Adverts',
    });
    await put('ads_accounts', {
      channel_account_id: account,
      company_id: companyId,
      authorised_at: NOW,
      created_at: NOW,
    });
    await put('ads_profiles', {
      id,
      company_id: companyId,
      source: 'amazon',
      channel_account_id: account,
      amazon_profile_id: String(parseInt(id.replaceAll('-', '').slice(0, 12), 16)),
      name: 'UK',
      picked: true,
      can_edit: true,
      structure_read_at: clock,
      created_at: NOW,
      updated_at: NOW,
    });
    const p = { id, company: companyId, account };
    await read(p);
    return p;
  };
  const of = (p: Profile) => ({ profile_id: p.id, company_id: p.company });
  /** Yesterday's figures are there, and so is today's list, as each morning. */
  const read = async (p: Profile, from = '2026-10-01', to?: string) => {
    const last = to ?? addDays(clock.toISOString().slice(0, 10), -1);
    await owner.query('DELETE FROM app.ads_coverage WHERE profile_id = $1', [p.id]);
    for (const dataset of ['campaigns', 'targets', 'search_terms']) {
      await put('ads_coverage', {
        ...of(p),
        dataset,
        from_day: from,
        to_day: last,
        read_at: clock,
      });
    }
    await owner.query('UPDATE app.ads_profiles SET structure_read_at = $2 WHERE id = $1', [
      p.id,
      clock,
    ]);
  };
  const campaign = async (p: Profile, name = 'Mugs', over: Record<string, unknown> = {}) => {
    const id = randomUUID();
    await put('ads_campaigns', {
      ...of(p),
      id,
      amazon_campaign_id: `C-${id}`,
      name,
      ad_product: 'sponsored_products',
      targeting: 'manual',
      state: 'enabled',
      budget_period: 'daily',
      budget_pence: 1_000,
      read_at: NOW,
      ...over,
    });
    return id;
  };
  const adGroup = async (p: Profile, campaignId: string, over: Record<string, unknown> = {}) => {
    const id = randomUUID();
    await put('ads_ad_groups', {
      ...of(p),
      id,
      campaign_id: campaignId,
      amazon_ad_group_id: `G-${id}`,
      name: 'Group',
      state: 'enabled',
      default_bid_pence: 60,
      read_at: NOW,
      ...over,
    });
    return { campaign_id: campaignId, ad_group_id: id };
  };
  type Place = Awaited<ReturnType<typeof adGroup>>;
  const target = async (p: Profile, at: Place, over: Record<string, unknown> = {}) => {
    const id = randomUUID();
    await put('ads_targets', {
      ...of(p),
      ...at,
      id,
      amazon_target_id: `T-${id}`,
      negative: false,
      kind: 'keyword',
      text: 'mug',
      match_type: 'exact',
      state: 'enabled',
      bid_pence: 100,
      read_at: NOW,
      ...over,
    });
    return id;
  };
  interface Figures {
    spend: number;
    sales: number;
    orders?: number;
    clicks?: number;
  }
  /** ACOS 50%: more than CUT allows. */
  const DEAR: Figures = { spend: 1_000, sales: 2_000, orders: 2, clicks: 40 };
  const sums = (f: Figures) => ({
    impressions: 1_000,
    clicks: f.clicks ?? 10,
    spend_pence: f.spend,
    orders: f.orders ?? 0,
    units: f.orders ?? 0,
    sales_pence: f.sales,
  });
  const targetDay = (p: Profile, at: Place, id: string, f: Figures, day = '2026-12-14') =>
    put('ads_target_days', { ...of(p), ...at, target_id: id, day, ...sums(f) });
  const campaignDay = (p: Profile, id: string, f: Figures, day = '2026-12-14') =>
    put('ads_campaign_days', { ...of(p), campaign_id: id, day, ...sums(f) });
  let n = 0;
  const termDay = (p: Profile, at: Place, term: string, f: Figures, day = '2026-12-14') =>
    put('ads_term_days', { ...of(p), ...at, day, n: (n += 1), term, ...sums(f) });

  /** One campaign with one ad group, and a target for each of the figures. */
  const shop = async (figures: Figures[] = [DEAR]) => {
    const p = await profile();
    const c = await campaign(p);
    const g = await adGroup(p, c);
    const targets: string[] = [];
    for (const f of figures) {
      const id = await target(p, g);
      await targetDay(p, g, id, f);
      targets.push(id);
    }
    return { p, c, g, targets, t: targets[0] ?? '' };
  };

  // ---- Rules -----------------------------------------------------------------------------------

  const make = (p: Profile, over: Partial<AdsRuleInput> = {}, base = CUT) =>
    rules.create(ctx, by, p.id, { ...base, ...over });
  const dry = async (id: string) => {
    const rule = (await rules.list(ctx)).find((r) => r.id === id);
    const { run } = await rules.dryRun(ctx, id, rule?.version ?? 0);
    await engine.tryOut(ctx, run.id);
    return rules.run(ctx, run.id, EVERY);
  };
  const live = async (p: Profile, over: Partial<AdsRuleInput> = {}, base = CUT) => {
    const { id, version } = await make(p, over, base);
    await dry(id);
    return rules.switch(ctx, by, id, { on: true, expectedVersion: version });
  };
  /** The time comes, with the figures of that morning, and every rule that is due runs. */
  const at = async (p: Profile, when: string, { reads = true } = {}) => {
    clock = new Date(when);
    if (reads) await read(p);
    const out = [];
    for (const due of await engine.due(ctx)) out.push(await engine.run(ctx, due.ruleId));
    return out;
  };
  const TOMORROW = '2026-12-16T09:00:00.000Z';
  const last = async (id: string) => {
    const { items } = await rules.runs(ctx, { ruleId: id, dry: false, page: EVERY });
    const [newest] = items;
    if (newest === undefined) throw new Error('no run');
    return rules.run(ctx, newest.id, EVERY);
  };

  const made = (p: Profile) =>
    rowsOf<{ id: string; why: string; old: number; new: number; word: string; problem: string }>(
      `SELECT id, rule_why AS why, old_pence::int AS old, new_pence::int AS new, new_word AS word,
              problem FROM app.ads_changes WHERE profile_id = $1 ORDER BY created_at, position`,
      [p.id],
    );
  /** What the worker does with what waits: Amazon takes it, or gives this answer. */
  const amazon = async (
    answer: Extract<AdsChangeResult, { done: false }>['problem'] | null = null,
  ) => {
    const waiting = await rowsOf<{ write_id: string }>(
      `SELECT DISTINCT write_id FROM app.ads_changes WHERE done_at IS NULL AND problem IS NULL`,
    );
    let done = 0;
    for (const { write_id } of waiting) {
      const open = await changes.open(ctx, write_id);
      if (open === undefined) continue;
      // One that was sent and that its rule no longer wants is only looked for (F-M19-T1903-01).
      const ids = open.changes.filter((c) => !(c.sent && c.over)).map((c) => c.id);
      if (!(await changes.markSent(ctx, ids, clock))) throw new Error('withdrawn');
      for (const c of open.changes) {
        const level = adsEditLevel(c.kind);
        const seen = async (): Promise<AdsSeen | undefined> => {
          if (level === 'addition' || answer !== null) return undefined;
          const [table, money] = {
            campaign: ['ads_campaigns', 'budget_pence'],
            ad_group: ['ads_ad_groups', 'default_bid_pence'],
            target: ['ads_targets', 'bid_pence'],
          }[level] as [string, string];
          const [row] = await rowsOf<{ state: 'enabled' | 'paused'; pence: number }>(
            `SELECT state, ${money}::int AS pence FROM app.${table} WHERE id = $1`,
            [c.rowId],
          );
          const state = (c.new.word ?? row?.state ?? 'enabled') as 'enabled' | 'paused';
          const pence = c.new.pence ?? row?.pence ?? null;
          return { level, rows: [{ id: c.rowId, state, pence, ours: true }] };
        };
        const result: AdsChangeResult =
          answer === null
            ? {
                id: c.id,
                done: true,
                ...(level === 'addition' ? { amazonId: `A-${randomUUID()}` } : {}),
              }
            : { id: c.id, done: false, problem: answer };
        await changes.settle(ctx, open.profileId, [result], await seen());
        done += 1;
      }
    }
    return done;
  };
  const budgetOf = async (id: string) =>
    (
      await rowsOf<{ b: number }>(
        'SELECT budget_pence::int AS b FROM app.ads_campaigns WHERE id = $1',
        [id],
      )
    )[0]?.b;
  const bidOf = async (id: string) =>
    (
      await rowsOf<{ b: number }>('SELECT bid_pence::int AS b FROM app.ads_targets WHERE id = $1', [
        id,
      ])
    )[0]?.b;
  const refusal = (p: Promise<unknown>) =>
    p.then(
      () => 'done',
      (err: unknown) =>
        err instanceof AdsEditRefused || err instanceof FinanceRefused ? err.code : String(err),
    );
  /** Somebody changes a value in Amazon's own console, and the next read finds it. */
  const outside = (p: Profile, level: AdsSeen['level'], id: string, pence: number) =>
    changes.settle(ctx, p.id, [], { level, rows: [{ id, state: 'enabled', pence, ours: false }] });

  beforeAll(async () => {
    cluster = await startRoleCluster('db-main', 'omnibridge', ['ob_owner', 'ob_worker']);
    await migrateMain(cluster.connection('ob_owner'));
    owner = new pg.Pool({ connectionString: cluster.container.getConnectionUri(), max: 2 });
    db = new Kysely<MainDb>({
      dialect: new PostgresDialect({
        pool: new pg.Pool({ ...cluster.connection('ob_worker'), max: 4 }),
      }),
    });
    const now = () => clock;
    const writes = new OutboundWriteRepository(db);
    changes = new AdsChangeRepository(db, {
      now,
      enqueue: async (own, input) => {
        if (breakAt !== undefined) {
          breakAt -= 1;
          if (breakAt < 0) throw new Error('the worker stopped');
        }
        return writes.insert(own, input, clock);
      },
    });
    rules = new AdsRuleRepository(db, { changes, now });
    engine = new AdsRuleEngine(db, { changes, now });
  }, 300_000);

  beforeEach(async () => {
    clock = NOW;
    breakAt = undefined;
    const [workspace, user] = [randomUUID(), randomUUID()];
    company = randomUUID();
    by = { userId: user };
    await owner.query('UPDATE app.ads_profiles SET picked = false');
    await owner.query(
      `INSERT INTO app.workspaces (id, name, modules)
       VALUES ($1, 'Rules test', '{"advertising": true}')`,
      [workspace],
    );
    await owner.query(`INSERT INTO app.users (id, email, name) VALUES ($1, $2, 'Admin')`, [
      user,
      `${user}@example.test`,
    ]);
    ctx = { workspaceId: workspace, companyIds: [company] };
    await put('companies', {
      id: company,
      legal_name: 'Ads Ltd',
      trading_name: 'Ads',
      address_line1: '1 Road',
      address_city: 'Town',
      address_postcode: 'TE1 1ST',
    });
  });

  afterAll(async () => {
    await db.destroy();
    await owner.end();
    await cluster.container.stop();
  });

  // ---- What a run changes ------------------------------------------------------------------------

  it('[AD-3] a daily rule cuts the bid of what meets its conditions, and the log keeps the figures and both values', async () => {
    const cheap = { spend: 100, sales: 2_000, orders: 2 };
    const { p, c, targets } = await shop([DEAR, cheap, { spend: 900, sales: 0 }]);
    const rule = await live(p);
    expect(rule).toMatchObject({ on: true, nextRunAt: new Date(TOMORROW) });
    expect(await at(p, '2026-12-16T08:59:00.000Z')).toEqual([]);
    expect(await at(p, TOMORROW)).toMatchObject([{ changes: 1, stopped: null }]);
    expect(await made(p)).toMatchObject([{ why: 'daily', old: 100, new: 90, problem: null }]);
    await amazon();
    expect(await Promise.all(targets.map(bidOf))).toEqual([90, 100, 100]);

    const { run, items } = await last(rule.id);
    // Without sales there is no ACOS, so that one never matches.
    expect(run).toMatchObject({
      ruleName: 'Dear keywords',
      ruleVersion: 1,
      dry: false,
      state: 'done',
      range: { from: '2026-12-02', to: '2026-12-15' },
      itemsChecked: 3,
      itemsMatched: 1,
      changes: 1,
    });
    expect(items).toMatchObject([
      {
        label: 'mug',
        campaign: { id: c, name: 'Mugs' },
        action: 'bid',
        old: 100,
        new: 90,
        metrics: { spend: 1_000n, sales: 2_000n, orders: 2, clicks: 40, acosBp: 5_000 },
        capped: false,
        skipped: null,
        state: 'done',
      },
    ]);
    expect(await changes.list(ctx, { ruleId: rule.id, page: EVERY })).toMatchObject({
      total: 1,
      items: [{ by: { kind: 'rule', ruleId: rule.id, name: 'Dear keywords' } }],
    });
  });

  it('[AD-3] looks only at what is on, in its campaigns, and has figures; ad groups and campaigns have their own', async () => {
    const { p, c, g } = await shop();
    const paused = await target(p, g, { state: 'paused' });
    const silent = await target(p, g);
    const off = await campaign(p, 'Off', { state: 'paused' });
    const offGroup = await adGroup(p, off);
    const inOff = await target(p, offGroup);
    const other = await campaign(p, 'Other');
    const otherGroup = await adGroup(p, other);
    const inOther = await target(p, otherGroup);
    await targetDay(p, g, paused, DEAR);
    await targetDay(p, offGroup, inOff, DEAR);
    await targetDay(p, otherGroup, inOther, DEAR);
    for (const id of [c, off, other]) await campaignDay(p, id, DEAR);

    const checked = async (over: Partial<AdsRuleInput>) => {
      const { run, items } = await dry((await make(p, over)).id);
      return [run.itemsChecked, run.changes, items.map((i) => [i.campaign.name, i.old, i.new])];
    };
    expect(await checked({ campaignIds: [c] })).toEqual([1, 1, [['Mugs', 100, 90]]]);
    expect((await checked({ campaignIds: null })).slice(0, 2)).toEqual([2, 2]);
    expect(await checked({ campaignIds: [other], appliesTo: 'ad_groups' })).toEqual([
      1,
      1,
      [['Other', 60, 54]],
    ]);
    const spent = [{ metric: 'orders', is: 'at_most', value: 5 } as const];
    expect(
      await checked({ appliesTo: 'campaigns', action: { kind: 'pause' }, campaignIds: [c, off] }),
    ).toEqual([1, 1, [['Mugs', 'enabled', 'paused']]]);
    expect(
      await checked({
        appliesTo: 'campaigns',
        action: { kind: 'set_budget', amountPence: 1_900 },
        conditions: spent,
        campaignIds: [c],
      }),
    ).toEqual([1, 1, [['Mugs', 1_000, 1_200]]]);
    // No row in the reports is no data: "at most 5 orders" does not take it.
    const { items } = await dry((await make(p, { conditions: spent })).id);
    expect(items).toHaveLength(2);
    expect(await bidOf(silent)).toBe(100);
    expect(await made(p)).toEqual([]);
  });

  it('[AD-3] property: whatever the bids and the rule, no change passes the cap, the lowest or the highest bid', async () => {
    const p = await profile();
    const g = await adGroup(p, await campaign(p));
    let seed = 1_903;
    const next = (max: number) => {
      seed = (seed * 48_271) % 2_147_483_647;
      return seed % max;
    };
    for (let i = 0; i < 60; i += 1) {
      const id = await target(p, g, { bid_pence: 2 + next(700) });
      await targetDay(p, g, id, DEAR);
    }
    for (let i = 0; i < 12; i += 1) {
      const minBidPence = 2 + next(200);
      const over: Partial<AdsRuleInput> = {
        action: { kind: next(2) === 0 ? 'bid_down' : 'bid_up', percentBp: 100 + next(4_900) },
        maxChangeBp: 100 + next(4_900),
        minBidPence,
        maxBidPence: minBidPence + next(500),
      };
      const rule = await make(p, over);
      const { items } = await dry(rule.id);
      expect(items).toHaveLength(60);
      for (const item of items) {
        if (item.skipped !== null) continue;
        const [from, to] = [Number(item.old), Number(item.new)];
        const fine =
          Math.abs(to - from) * 10_000 <= from * rule.maxChangeBp &&
          to >= rule.minBidPence &&
          to <= rule.maxBidPence;
        expect([over, from, to, fine]).toEqual([over, from, to, true]);
      }
    }
  });

  it('[AD-3][AD-4] a term becomes an exact negative where the rule looks, and not when it is kept away already', async () => {
    const p = await profile();
    const c = await campaign(p);
    const g = await adGroup(p, c);
    const wasted = { spend: 700, sales: 0, clicks: 12 };
    for (const term of ['Free Mug', 'free mug', 'mug repair kit', 'b0abcdefgh']) {
      await termDay(p, g, term, wasted);
    }
    await target(p, g, { negative: true, match_type: 'phrase', text: 'repair', bid_pence: null });
    const over: Partial<AdsRuleInput> = {
      appliesTo: 'ad_groups',
      action: { kind: 'add_negative_exact' },
      conditions: [
        // Two spellings of one term are one term, so together they cost this.
        { metric: 'spend', is: 'above', value: 1_000 },
        { metric: 'orders', is: 'at_most', value: 0 },
      ],
    };
    const rule = await live(p, over);
    expect(await at(p, TOMORROW)).toMatchObject([{ changes: 1 }]);
    expect(await amazon()).toBe(1);
    const negatives = await rowsOf(
      `SELECT text, match_type, ad_group_id FROM app.ads_targets
        WHERE profile_id = $1 AND negative AND text <> 'repair'`,
      [p.id],
    );
    expect(negatives).toMatchObject([{ match_type: 'exact', ad_group_id: g.ad_group_id }]);
    expect(await at(p, '2026-12-17T09:00:00.000Z')).toMatchObject([{ changes: 0 }]);
    expect((await last(rule.id)).items).toMatchObject([
      { action: 'negative', skipped: 'no_change' },
    ]);

    const whole = await dry(
      (
        await make(p, {
          ...over,
          appliesTo: 'campaigns',
          conditions: [{ metric: 'spend', is: 'above', value: 1 }],
        })
      ).id,
    );
    // The phrase stands in the ad group, so the campaign can still get its own; an ASIN never can.
    expect(whole.items.filter((i) => i.skipped === null).map((i) => i.label.toLowerCase())).toEqual(
      ['free mug', 'mug repair kit'],
    );
  });

  it('[AD-3] a negative that somebody took away at Amazon does not come back within the 7 days', async () => {
    const p = await profile();
    const c = await campaign(p);
    const g = await adGroup(p, c);
    await termDay(p, g, 'Free Mug', { spend: 700, sales: 0, clicks: 12 });
    const rule = await live(p, {
      appliesTo: 'ad_groups',
      action: { kind: 'add_negative_exact' },
      conditions: [{ metric: 'spend', is: 'above', value: 100 }],
      lookbackDays: 60,
    });
    await at(p, TOMORROW);
    await amazon();
    /** The morning's list, with its negative or without it. */
    const list = async (negatives: boolean) => {
      const [negative] = await rowsOf<{ id: string }>(
        'SELECT amazon_target_id AS id FROM app.ads_targets WHERE profile_id = $1 AND negative',
        [p.id],
      );
      await new AdsWarehouse(db).storeStructure(
        ctx,
        p.id,
        {
          campaigns: [
            {
              id: `C-${c}`,
              name: 'Mugs',
              adProduct: 'sponsored_products',
              targeting: 'manual',
              state: 'enabled',
              budget: { period: 'daily', pence: 1_000 },
              startDate: null,
              endDate: null,
              bidStrategy: null,
            },
          ],
          adGroups: [
            {
              id: `G-${g.ad_group_id}`,
              campaignId: `C-${c}`,
              name: 'Group',
              state: 'enabled',
              defaultBidPence: 60,
            },
          ],
          targets: negatives
            ? [
                {
                  id: negative?.id ?? '',
                  campaignId: `C-${c}`,
                  adGroupId: `G-${g.ad_group_id}`,
                  negative: true,
                  kind: 'keyword',
                  text: 'Free Mug',
                  matchType: 'exact',
                  state: 'enabled',
                  bidPence: null,
                },
              ]
            : [],
        },
        clock,
      );
    };
    clock = new Date('2026-12-25T05:00:00.000Z');
    await list(true);
    clock = new Date('2026-12-26T05:00:00.000Z');
    await list(false);
    expect(await at(p, '2026-12-26T09:00:00.000Z')).toMatchObject([{ changes: 0 }]);
    expect((await last(rule.id)).items).toMatchObject([{ skipped: 'changed_by_somebody' }]);
    // On the eighth day the rule may judge it again.
    expect(await at(p, '2027-01-01T09:00:00.000Z')).toMatchObject([{ changes: 0 }]);
    expect(await at(p, '2027-01-02T09:00:00.000Z')).toMatchObject([{ changes: 1 }]);
  });

  // ---- The guards (ADR-116 15) -------------------------------------------------------------------

  it.each([
    [
      'with the Advertising module off',
      (on: boolean) =>
        owner.query('SELECT app.workspace_set_module($1, $2, $3)', [
          ctx.workspaceId,
          'advertising',
          on,
        ]),
    ],
    [
      'in a suspended workspace',
      (on: boolean) =>
        owner.query('UPDATE app.workspaces SET status = $2 WHERE id = $1', [
          ctx.workspaceId,
          on ? 'active' : 'suspended',
        ]),
    ],
  ])('[AD-3][PLAT-2] %s nothing runs or is sent, and the usual budgets go back', async (_, set) => {
    const { p, c, t } = await shop();
    await live(p, {}, WEEKEND);
    await at(p, DAY(18));
    await amazon();
    expect(await budgetOf(c)).toBe(1_500);
    await live(p);
    await at(p, DAY(18, 9));
    const [cut] = (await made(p)).filter((m) => m.why === 'daily');
    expect(cut).toMatchObject({ new: 90, problem: null });

    await set(false);
    expect(await at(p, DAY(19, 9))).toEqual([]);
    const [{ id: ruleId } = { id: '' }] = await rules.list(ctx);
    expect(await engine.run(ctx, ruleId)).toBeNull();
    await engine.care(ctx);
    await amazon();
    expect(await bidOf(t)).toBe(100);
    expect((await made(p)).filter((m) => m.why === 'daily')).toMatchObject([
      { problem: 'rule_stopped' },
    ]);
    // Saturday is a day of the schedule, but the rules have stopped.
    expect(await budgetOf(c)).toBe(1_000);

    // They go on by themselves.
    await set(true);
    expect(await at(p, DAY(19, 10))).toHaveLength(2);
  });

  it('[AD-3] only a version that had a finished dry run can be switched on, and an edit switches it off', async () => {
    const { p } = await shop();
    const rule = await make(p);
    expect(rule).toMatchObject({
      on: false,
      version: 1,
      dryRun: null,
      nextRunAt: null,
      position: 1,
    });
    const on = (version: number) =>
      refusal(rules.switch(ctx, by, rule.id, { on: true, expectedVersion: version }));
    expect(await on(1)).toBe('dry_run_needed');
    const { run } = await rules.dryRun(ctx, rule.id, 1);
    expect(await on(1)).toBe('dry_run_needed');
    await engine.tryOut(ctx, run.id);
    expect(await on(2)).toBe('version_conflict');
    expect(await on(1)).toBe('done');

    const edited = await rules.update(ctx, by, rule.id, { ...CUT, lookbackDays: 7 }, 1);
    expect(edited).toMatchObject({ on: false, version: 2, dryRun: null, lookbackDays: 7 });
    expect(await on(2)).toBe('dry_run_needed');
    expect(await refusal(rules.update(ctx, by, rule.id, CUT, 1))).toBe('version_conflict');
    expect(await at(p, TOMORROW)).toEqual([]);

    // A dry run of a version that is gone says so, and does not count for the new one.
    const { run: late } = await rules.dryRun(ctx, rule.id, 2);
    await rules.update(ctx, by, rule.id, CUT, 2);
    await engine.tryOut(ctx, late.id);
    expect((await rules.run(ctx, late.id, EVERY)).run).toMatchObject({
      state: 'stopped',
      stopped: 'rule_changed',
    });
    expect(await on(3)).toBe('dry_run_needed');
    expect(await made(p)).toEqual([]);
  });

  it('[AD-3] a dry run changes nothing, and says what the real run then does', async () => {
    const { p } = await shop([DEAR, DEAR, { spend: 1, sales: 100 }]);
    const rule = await make(p);
    const plan = await dry(rule.id);
    expect(plan.run).toMatchObject({ dry: true, state: 'done', changes: 2, itemsChecked: 3 });
    expect(plan.items).toMatchObject([
      { old: 100, new: 90, changeId: null, state: null },
      { old: 100, new: 90, changeId: null, state: null },
    ]);
    expect(await made(p)).toEqual([]);
    await rules.switch(ctx, by, rule.id, { on: true, expectedVersion: 1 });
    await at(p, TOMORROW);
    const real = await last(rule.id);
    const what = (r: typeof plan) =>
      r.items.map((i) => [i.label, i.old, i.new, i.capped, i.skipped]);
    expect(what(real)).toEqual(what(plan));
    expect(real.items.every((i) => i.changeId !== null)).toBe(true);
  });

  it('[AD-3][SAFE-2] old data, missing data, a switch that is on or lost rights: nothing is changed, and the run says why', async () => {
    const { p } = await shop();
    const rule = await live(p);
    const stops = async (
      day: number,
      prepare: () => Promise<unknown>,
      undo?: () => Promise<unknown>,
    ) => {
      const when = `2026-12-${String(day)}T09:00:00.000Z`;
      clock = new Date(when);
      await read(p);
      await prepare();
      const [out] = await at(p, when, { reads: false });
      await undo?.();
      return out?.stopped;
    };
    const set = (text: string, ...values: unknown[]) => owner.query(text, values);
    // The figures end three days ago; two days are allowed.
    expect(await stops(16, () => read(p, '2026-10-01', '2026-12-13'))).toBe('old_data');
    expect(await stops(17, () => read(p, '2026-12-10'))).toBe('missing_data');
    expect(await stops(18, () => set('DELETE FROM app.ads_coverage'))).toBe('missing_data');
    // The bids themselves were read too long ago.
    expect(
      await stops(19, () =>
        set(`UPDATE app.ads_profiles SET structure_read_at = '2026-12-17T08:00:00Z'`),
      ),
    ).toBe('old_data');
    expect(
      await stops(
        20,
        () => set('UPDATE app.channel_accounts SET paused_at = $1 WHERE id = $2', NOW, p.account),
        () => set('UPDATE app.channel_accounts SET paused_at = NULL'),
      ),
    ).toBe('paused');
    expect(
      await stops(
        21,
        () => set('UPDATE app.ads_profiles SET can_edit = false WHERE id = $1', p.id),
        () => set('UPDATE app.ads_profiles SET can_edit = true WHERE id = $1', p.id),
      ),
    ).toBe('failed');
    expect(await made(p)).toEqual([]);
    expect((await last(rule.id)).run).toMatchObject({ state: 'stopped', changes: 0 });
    // It goes on by itself once all is well.
    expect(await stops(22, () => Promise.resolve())).toBeNull();
    expect(await made(p)).toHaveLength(1);
  });

  it('[AD-3] more changes than the setting allows: none is made', async () => {
    const { p } = await shop([DEAR, DEAR, DEAR]);
    const limit = (max: number) =>
      put('ads_settings', {
        negative_min_spend_pence: 1_000,
        negative_days: 30,
        provisional_days: 14,
        rule_wait_days: 7,
        rule_max_changes: max,
        updated_at: NOW,
      });
    await limit(3);
    const rule = await live(p);
    await owner.query('UPDATE app.ads_settings SET rule_max_changes = 2 WHERE workspace_id = $1', [
      ctx.workspaceId,
    ]);
    expect(await at(p, TOMORROW)).toMatchObject([{ changes: 0, stopped: 'too_many_changes' }]);
    expect(await made(p)).toEqual([]);
    // A dry run that would change too much does not let the rule on.
    await rules.switch(ctx, by, rule.id, { on: false, expectedVersion: 1 });
    const wide = await make(p);
    expect((await dry(wide.id)).run).toMatchObject({ stopped: 'too_many_changes', changes: 3 });
    expect(await refusal(rules.switch(ctx, by, wide.id, { on: true, expectedVersion: 1 }))).toBe(
      'dry_run_needed',
    );
  });

  it('[AD-3] the standard limit is 100: 100 changes are made, 101 are not', async () => {
    const { p, g } = await shop(Array.from({ length: 100 }, () => DEAR));
    await live(p);
    expect(await at(p, TOMORROW)).toMatchObject([{ changes: 100, stopped: null }]);
    await owner.query('UPDATE app.ads_changes SET done_at = $1 WHERE profile_id = $2', [
      clock,
      p.id,
    ]);
    for (let i = 0; i < 101; i += 1) await targetDay(p, g, await target(p, g), DEAR, '2026-12-15');
    expect(await at(p, '2026-12-17T09:00:00.000Z')).toMatchObject([
      { changes: 0, stopped: 'too_many_changes' },
    ]);
    expect(await made(p)).toHaveLength(100);
  });

  it('[AD-3] the same item is not changed again for 7 days, so cuts do not pile up', async () => {
    const { p, g, t } = await shop();
    await live(p);
    const bids: (number | undefined)[] = [];
    for (let day = 16; day <= 24; day += 1) {
      await targetDay(p, g, t, DEAR, `2026-12-${String(day - 1)}`);
      await at(p, `2026-12-${String(day)}T09:00:00.000Z`);
      await amazon();
      bids.push(await bidOf(t));
    }
    expect(bids).toEqual([90, 90, 90, 90, 90, 90, 90, 81, 81]);
  });

  it('[AD-3] what a person changed here or at Amazon is left alone, and its value is never overwritten', async () => {
    const { p, targets } = await shop([DEAR, DEAR, DEAR]);
    const [mine, console, free] = targets as [string, string, string];
    const rule = await live(p);
    clock = new Date('2026-12-15T12:00:00.000Z');
    await changes.send(
      ctx,
      by,
      [
        {
          kind: 'target_bid',
          id: mine,
          from: { pence: 100, word: null },
          to: { pence: 150, word: null },
          text: null,
        },
      ],
      { confirmed: true },
    );
    await amazon();
    await outside(p, 'target', console, 170);
    await at(p, TOMORROW);
    await amazon();
    expect(await Promise.all([mine, console, free].map(bidOf))).toEqual([150, 170, 90]);
    expect((await last(rule.id)).items.map((i) => [i.old, i.new, i.skipped]).sort()).toEqual([
      [100, 90, null],
      [150, null, 'changed_by_somebody'],
      [170, null, 'changed_by_somebody'],
    ]);
  });

  it('[AD-3] two rules on one item: pause wins, then the first in the list, whichever runs first', async () => {
    const { p, t } = await shop();
    const first = await live(p, { name: 'First', schedule: { kind: 'daily', time: '09:30' } });
    const second = await live(p, { action: { kind: 'bid_up', percentBp: 500 } });
    const skips = async (id: string) => (await last(id)).items.map((i) => i.skipped);
    // The second runs half an hour earlier, and still leaves the item to the first.
    await at(p, TOMORROW);
    expect(await skips(second.id)).toEqual(['other_rule']);
    const stop = await live(p, { schedule: { kind: 'daily', time: '09:45' } }, PAUSE);
    await at(p, '2026-12-16T09:30:00.000Z');
    expect(await skips(first.id)).toEqual(['other_rule']);
    await at(p, '2026-12-16T09:45:00.000Z');
    expect(await skips(stop.id)).toEqual([null]);
    expect(await made(p)).toMatchObject([{ word: 'paused' }]);

    // The other order, and without the pause.
    await rules.switch(ctx, by, stop.id, { on: false, expectedVersion: 1 });
    const list = await rules.order(ctx, by, p.id, [second.id, stop.id, first.id]);
    expect(list.map((r) => [r.id, r.position])).toEqual([
      [second.id, 1],
      [stop.id, 2],
      [first.id, 3],
    ]);
    await owner.query(`UPDATE app.ads_changes SET created_at = '2026-11-01'`);
    await at(p, '2026-12-17T09:00:00.000Z');
    expect(await skips(second.id)).toEqual([null]);
    expect(await bidOf(t)).toBe(100);
  });

  it('[AD-3] a run that is started twice, or stops half way, changes each item once', async () => {
    const { p } = await shop([DEAR, DEAR]);
    const rule = await live(p);
    clock = new Date(TOMORROW);
    await read(p);
    breakAt = 0;
    await expect(engine.run(ctx, rule.id)).rejects.toThrow('stopped');
    expect(await made(p)).toEqual([]);
    expect((await rules.runs(ctx, { dry: false, page: EVERY })).total).toBe(0);
    breakAt = undefined;
    const both = await Promise.all([engine.run(ctx, rule.id), engine.run(ctx, rule.id)]);
    expect(both.filter((r) => r !== null)).toHaveLength(1);
    expect(await engine.run(ctx, rule.id)).toBeNull();
    expect(await made(p)).toHaveLength(2);
    expect((await rules.runs(ctx, { dry: false, page: EVERY })).total).toBe(1);
  });

  it('[AD-3] a run that failed for good says so, and the rule goes on the next day', async () => {
    const { p } = await shop();
    const rule = await live(p);
    clock = new Date(TOMORROW);
    expect(await engine.failed(ctx, rule.id)).toMatchObject({ stopped: 'failed', changes: 0 });
    expect((await rules.list(ctx))[0]).toMatchObject({
      on: true,
      nextRunAt: new Date('2026-12-17T09:00:00.000Z'),
      lastRun: { state: 'stopped' },
    });
    expect(await engine.failed(ctx, rule.id)).toBeNull();
  });

  it('[AD-3] what is not sent is taken back when the rule is switched off, changed or deleted, or has waited a day', async () => {
    const takenBack = async (what: (id: string) => Promise<unknown>) => {
      await owner.query('UPDATE app.ads_profiles SET picked = false');
      clock = NOW;
      const { p } = await shop();
      const rule = await live(p);
      await at(p, TOMORROW);
      await what(rule.id);
      expect(await amazon()).toBe(0);
      return (await made(p)).map((c) => c.problem);
    };
    expect(
      await takenBack((id) => rules.switch(ctx, by, id, { on: false, expectedVersion: 99 })),
    ).toEqual(['rule_stopped']);
    expect(await takenBack((id) => rules.update(ctx, by, id, CUT, 1))).toEqual(['rule_stopped']);
    expect(await takenBack((id) => rules.remove(ctx, by, id))).toEqual(['rule_stopped']);
    expect(
      await takenBack(() => {
        clock = new Date(clock.getTime() + 24 * HOUR + 1);
        return Promise.resolve();
      }),
    ).toEqual(['rule_stopped']);
  });

  it('[AD-3] an edit withdrawn after the worker looked at Amazon is not marked as sent', async () => {
    const { p } = await shop();
    const rule = await live(p);
    await at(p, TOMORROW);
    const [change] = await made(p);
    await rules.switch(ctx, by, rule.id, { on: false, expectedVersion: 1 });
    expect(await changes.markSent(ctx, [change?.id ?? ''], clock)).toBe(false);
  });

  // ---- Budgets by day of the week ----------------------------------------------------------------

  const holding = async (p: Profile) =>
    (await rowsOf('SELECT 1 FROM app.ads_rule_budgets WHERE profile_id = $1', [p.id])).length;
  const DAY = (day: number, hour = 0) =>
    `2026-12-${String(day)}T${String(hour).padStart(2, '0')}:00:00.000Z`;

  it('[AD-3] a budget schedule sets its budget on its days and puts the usual one back after them', async () => {
    const p = await profile();
    const c = await campaign(p);
    const rule = await live(p, {}, WEEKEND);
    const budgets: (number | undefined)[] = [];
    // Wednesday the 16th to Sunday the 20th. It needs no figures.
    await owner.query('DELETE FROM app.ads_coverage');
    for (let day = 16; day <= 20; day += 1) {
      await at(p, DAY(day), { reads: false });
      await amazon();
      budgets.push(await budgetOf(c));
    }
    expect(budgets).toEqual([1_500, 1_000, 1_500, 1_500, 1_000]);
    const { run, items } = await last(rule.id);
    expect(run).toMatchObject({ state: 'done', changes: 1, range: null });
    expect(items).toMatchObject([
      { action: 'budget', old: 1_500, new: 1_000, metrics: null, state: 'done' },
    ]);
    await engine.care(ctx);
    expect(await holding(p)).toBe(0);
  });

  it('[AD-3] the usual budget comes back after a missed day, and when the rule is switched off, changed or deleted', async () => {
    const back = async (what: (p: Profile, id: string) => Promise<unknown>) => {
      await owner.query('UPDATE app.ads_profiles SET picked = false');
      clock = NOW;
      const p = await profile();
      const c = await campaign(p);
      const rule = await live(p, {}, WEEKEND);
      await at(p, DAY(16));
      await amazon();
      expect(await budgetOf(c)).toBe(1_500);
      await what(p, rule.id);
      await amazon();
      return budgetOf(c);
    };
    // The worker was down all Thursday, and Friday to Sunday too.
    expect(await back((p) => at(p, DAY(21, 7)))).toBe(1_000);
    expect(
      await back((_, id) => rules.switch(ctx, by, id, { on: false, expectedVersion: 1 })),
    ).toBe(1_000);
    expect(await back((_, id) => rules.update(ctx, by, id, WEEKEND, 1))).toBe(1_000);
    expect(await back((_, id) => rules.remove(ctx, by, id))).toBe(1_000);
  });

  it('[AD-3] switched off while its edit is at Amazon: the usual budget follows once the answer is known', async () => {
    const p = await profile();
    const c = await campaign(p);
    const rule = await live(p, {}, WEEKEND);
    await at(p, DAY(16));
    const [sent] = await made(p);
    await changes.markSent(ctx, [sent?.id ?? ''], clock);
    await rules.switch(ctx, by, rule.id, { on: false, expectedVersion: 1 });
    expect(await made(p)).toHaveLength(1);
    await amazon();
    expect(await budgetOf(c)).toBe(1_500);
    clock = new Date(DAY(16, 1));
    await engine.care(ctx);
    await engine.care(ctx);
    expect((await made(p)).map((x) => [x.why, x.old, x.new])).toEqual([
      ['budget_days', 1_000, 1_500],
      ['restore', 1_500, 1_000],
    ]);
    await amazon();
    expect(await budgetOf(c)).toBe(1_000);
  });

  it('[AD-3] an edit that never got an answer: the next read says which budget it is', async () => {
    for (const taken of [true, false]) {
      await owner.query('UPDATE app.ads_profiles SET picked = false');
      clock = NOW;
      const p = await profile();
      const c = await campaign(p);
      const rule = await live(p, {}, WEEKEND);
      await at(p, DAY(16));
      await amazon('not_confirmed');
      await rules.switch(ctx, by, rule.id, { on: false, expectedVersion: 1 });
      expect(await made(p)).toHaveLength(1);
      clock = new Date(DAY(16, 5));
      await outside(p, 'campaign', c, taken ? 1_500 : 1_000);
      await read(p);
      await engine.care(ctx);
      expect((await made(p)).map((x) => x.new)).toEqual(taken ? [1_500, 1_000] : [1_500]);
    }
  });

  it('[AD-3] a budget that somebody changed on the rule’s day stays, also on the next days', async () => {
    const p = await profile();
    const c = await campaign(p);
    await live(p, {}, WEEKEND);
    await at(p, DAY(18));
    await amazon();
    await outside(p, 'campaign', c, 2_200);
    await at(p, DAY(19));
    expect(await amazon()).toBe(0);
    await at(p, DAY(20));
    expect(await amazon()).toBe(0);
    expect(await budgetOf(c)).toBe(2_200);
    // From now on that is the usual budget.
    await at(p, DAY(23));
    await amazon();
    expect(await budgetOf(c)).toBe(1_500);
    await at(p, DAY(24));
    await amazon();
    expect(await budgetOf(c)).toBe(2_200);
  });

  it('[AD-3] the cap counts from the usual budget, also on the second day', async () => {
    const p = await profile();
    const c = await campaign(p);
    await live(p, { maxChangeBp: 1_000 }, WEEKEND);
    await at(p, DAY(18));
    await amazon();
    await at(p, DAY(19));
    await amazon();
    expect(await budgetOf(c)).toBe(1_100);
  });

  it('[AD-3] one schedule follows the other: the second takes over, and the usual budget still comes back', async () => {
    for (const reversed of [false, true]) {
      await owner.query('UPDATE app.ads_profiles SET picked = false');
      clock = NOW;
      const p = await profile();
      const c = await campaign(p);
      const [one, two] = [
        { amount: 1_300, days: [5] },
        { amount: 1_500, days: [6] },
      ].map(({ amount, days }): Partial<AdsRuleInput> => ({
        action: { kind: 'set_budget', amountPence: amount },
        schedule: { kind: 'budget_days', days },
      }));
      for (const over of reversed ? [two, one] : [one, two]) await live(p, over, WEEKEND);
      const budgets: (number | undefined)[] = [];
      for (const day of [18, 19, 20]) {
        await at(p, DAY(day));
        await engine.care(ctx);
        await amazon();
        budgets.push(await budgetOf(c));
      }
      expect([reversed, budgets]).toEqual([reversed, [1_300, 1_500, 1_000]]);
    }
  });

  it('[AD-3] the next day’s schedule that takes nothing over does not keep the budget of the one before', async () => {
    const day = (amount: number, days: number[]): Partial<AdsRuleInput> => ({
      action: { kind: 'set_budget', amountPence: amount },
      schedule: { kind: 'budget_days', days },
    });
    await put('ads_settings', {
      negative_min_spend_pence: 1_000,
      negative_days: 30,
      provisional_days: 14,
      rule_wait_days: 7,
      rule_max_changes: 100,
      updated_at: NOW,
    });
    const saturday = async ({ amount = 1_500, late = false, most = 100 }) => {
      await owner.query('UPDATE app.ads_profiles SET picked = false');
      clock = NOW;
      const p = await profile();
      const c = await campaign(p);
      await live(p, day(1_300, [5]), WEEKEND);
      const next = await live(p, day(amount, [6]), WEEKEND);
      await rules.switch(ctx, by, next.id, { on: false, expectedVersion: 1 });
      await at(p, DAY(18));
      await amazon();
      expect(await budgetOf(c)).toBe(1_300);
      if (late) clock = new Date(DAY(19));
      await rules.switch(ctx, by, next.id, { on: true, expectedVersion: 1 });
      await campaign(p, 'Bowls');
      await owner.query(
        'UPDATE app.ads_settings SET rule_max_changes = $2 WHERE workspace_id = $1',
        [ctx.workspaceId, most],
      );
      await at(p, DAY(19));
      await engine.care(ctx);
      await amazon();
      const now = await budgetOf(c);
      await at(p, DAY(20));
      await engine.care(ctx);
      await amazon();
      return [now, await budgetOf(c)];
    };
    // Switched on only on its own day: it begins the next time.
    expect(await saturday({ late: true })).toEqual([1_000, 1_000]);
    // Its run wants more changes than the setting allows.
    expect(await saturday({ most: 1 })).toEqual([1_000, 1_000]);
    // It wants the budget that is there already, so it holds that one.
    expect(await saturday({ amount: 1_300 })).toEqual([1_300, 1_000]);
  });

  it('[AD-3] a budget that Amazon would not take back is tried once a day until it does', async () => {
    const p = await profile();
    const c = await campaign(p);
    await live(p, {}, WEEKEND);
    await at(p, DAY(16));
    await amazon();
    await at(p, DAY(17));
    await amazon('refused_by_amazon');
    for (const hour of [1, 2, 3]) {
      clock = new Date(DAY(17, hour));
      await engine.care(ctx);
    }
    expect(await made(p)).toHaveLength(2);
    clock = new Date(DAY(18, 1));
    await owner.query('UPDATE app.ads_rules SET is_on = false, next_run_at = NULL');
    await engine.care(ctx);
    await amazon();
    expect(await budgetOf(c)).toBe(1_000);
  });

  it('[AD-3] a dry run of a budget schedule shows its day, whatever day it is', async () => {
    const p = await profile();
    await campaign(p);
    await campaign(p, 'Lifetime', { budget_period: 'lifetime', budget_pence: 50_000 });
    const { run, items } = await dry((await make(p, {}, WEEKEND)).id);
    expect(run).toMatchObject({ state: 'done', changes: 1, itemsChecked: 1 });
    expect(items).toMatchObject([{ old: 1_000, new: 1_500 }]);
    expect(await holding(p)).toBe(0);
  });

  it('[AD-3] a daily budget rule leaves a campaign alone while a schedule holds its budget', async () => {
    const p = await profile();
    const c = await campaign(p);
    await campaignDay(p, c, DEAR);
    const daily = await live(p, {
      appliesTo: 'campaigns',
      action: { kind: 'set_budget', amountPence: 900 },
    });
    await live(p, {}, WEEKEND);
    await at(p, DAY(16));
    // The daily rule is first in the list and wants it, so the schedule gives way.
    expect(await made(p)).toEqual([]);
    await rules.switch(ctx, by, daily.id, { on: false, expectedVersion: 1 });
    await at(p, DAY(18));
    await amazon();
    expect(await budgetOf(c)).toBe(1_500);
    await rules.switch(ctx, by, daily.id, { on: true, expectedVersion: 1 });
    await at(p, DAY(18, 9));
    expect((await last(daily.id)).items).toMatchObject([{ skipped: 'other_rule' }]);
    expect(await budgetOf(c)).toBe(1_500);
  });

  // F-M19-T1903-03 (ADR-121 7): the change of the daily rule gets its 7 days to show an effect.
  it('[AD-3] a schedule leaves a budget alone for 7 days after a daily rule changed it, and the log says why', async () => {
    const p = await profile();
    const c = await campaign(p);
    await campaignDay(p, c, DEAR);
    const daily = await live(p, {
      appliesTo: 'campaigns',
      action: { kind: 'set_budget', amountPence: 900 },
    });
    // Thursday the 17th: the daily rule makes 9.00 of 10.00.
    await at(p, DAY(17, 9));
    await amazon();
    expect(await budgetOf(c)).toBe(900);
    await rules.switch(ctx, by, daily.id, { on: false, expectedVersion: 1 });
    const weekend = await live(p, {}, WEEKEND);
    // Friday, Saturday and Wednesday. The 7 days are whole London days: until the 23rd.
    for (const day of [18, 19, 23]) {
      await at(p, DAY(day));
      await amazon();
      expect(await budgetOf(c)).toBe(900);
      expect((await last(weekend.id)).items).toMatchObject([
        { action: 'budget', skipped: 'changed_recently' },
      ]);
    }
    await at(p, DAY(25));
    await amazon();
    expect(await budgetOf(c)).toBe(1_350);
    expect(await holding(p)).toBe(1);
  });

  // ADR-121 (8): a month can be compared with the same month a year before.
  it('[AD-3] the run log goes after 13 months, with its items; what a weekday budget goes back to stays', async () => {
    const p = await profile();
    const c = await campaign(p);
    const rule = await live(p, {}, WEEKEND);
    await at(p, DAY(16));
    await amazon();
    expect(await budgetOf(c)).toBe(1_500);
    const logged = async () =>
      (
        await rowsOf<{ runs: number; items: number }>(
          `SELECT (SELECT count(*) FROM app.ads_rule_runs WHERE profile_id = $1)::int AS runs,
                  (SELECT count(*) FROM app.ads_rule_run_items WHERE profile_id = $1)::int AS items`,
          [p.id],
        )
      )[0];
    const [before, sent] = [await logged(), await made(p)];
    expect(before).toEqual({ runs: 2, items: 2 });
    // The worker was down for over a year, so the usual budget is still to go back.
    const run = `UPDATE app.ads_rule_runs SET started_at = $2::timestamptz WHERE profile_id = $1`;
    clock = new Date('2028-01-31T09:00:00.000Z');
    await owner.query(run, [p.id, '2026-12-31T09:00:00.000Z']);
    expect(await engine.dropOldRuns(ctx)).toBe(0);
    expect(await logged()).toEqual(before);
    await owner.query(run, [p.id, '2026-12-31T08:59:59.000Z']);
    expect(await engine.dropOldRuns(ctx)).toBe(2);
    expect(await logged()).toEqual({ runs: 0, items: 0 });
    // The edits are kept, and the budget still goes back.
    expect(await made(p)).toEqual(sent);
    expect(await holding(p)).toBe(1);
    await rules.switch(ctx, by, rule.id, { on: false, expectedVersion: 1 });
    await engine.care(ctx);
    await amazon();
    expect(await budgetOf(c)).toBe(1_000);
  });

  // ---- The list, the log and who sees them -------------------------------------------------------

  it('[AD-3][AUD-3] the list keeps its order, a deleted rule keeps its log, and each change is audited', async () => {
    const { p } = await shop();
    const made3: string[] = [];
    for (const name of ['a', 'b', 'c']) made3.push((await live(p, { name })).id);
    const [a, b, c] = made3 as [string, string, string];
    await at(p, TOMORROW);
    expect(await refusal(rules.order(ctx, by, p.id, [a, b]))).toBe('rules_changed');
    expect(await refusal(rules.order(ctx, by, p.id, [a, b, b]))).toBe('rules_changed');
    expect(await refusal(rules.order(ctx, by, p.id, [a, b, randomUUID()]))).toBe('rules_changed');
    await rules.order(ctx, by, p.id, [c, a, b]);
    await rules.remove(ctx, by, a);
    expect((await rules.list(ctx)).map((r) => [r.name, r.position])).toEqual([
      ['c', 1],
      ['b', 2],
    ]);
    expect(await refusal(rules.remove(ctx, by, a))).toBe('not_found');
    expect((await last(a)).run).toMatchObject({ ruleName: 'a', changes: 1 });
    expect((await changes.list(ctx, { ruleId: a, page: EVERY })).items[0]?.by).toMatchObject({
      name: 'a',
    });
    const log = await rowsOf<{ action: string; actor: string }>(
      `SELECT action, user_id AS actor FROM app.audit_events
        WHERE workspace_id = $1 AND action LIKE 'advertising.rule%'`,
      [ctx.workspaceId],
    );
    // Three made, switched on and put in order; one deleted.
    expect(log.map((l) => l.action.replace('advertising.', '')).sort()).toEqual([
      ...Array<string>(3).fill('rule_created'),
      'rule_deleted',
      ...Array<string>(3).fill('rule_switched'),
      'rules_ordered',
    ]);
    expect(new Set(log.map((l) => l.actor))).toEqual(new Set([by.userId]));
  });

  it('[AD-3] another company’s rules, runs and campaigns are not there', async () => {
    const { p, c } = await shop();
    const rule = await live(p);
    await at(p, TOMORROW);
    const { run } = await last(rule.id);
    const other: TenantContext = { ...ctx, companyIds: [] };
    expect(await rules.list(other)).toEqual([]);
    expect((await rules.runs(other, { page: EVERY })).total).toBe(0);
    expect(await refusal(rules.run(other, run.id, EVERY))).toBe('not_found');
    expect(await refusal(rules.create(other, by, p.id, CUT))).toBe('not_found');
    expect(await refusal(rules.dryRun(other, rule.id, 1))).toBe('not_found');
    // A campaign of another profile cannot be in a rule.
    await owner.query('UPDATE app.ads_profiles SET picked = false');
    const second = await profile();
    expect(await refusal(make(second, { campaignIds: [c] }))).toBe('not_found');
  });

  it('[AD-3] what Amazon refused is told once', async () => {
    const { p } = await shop();
    await live(p);
    await at(p, TOMORROW);
    expect(await engine.care(ctx)).toEqual([]);
    await amazon('refused_by_amazon');
    expect(await engine.care(ctx)).toMatchObject([
      { companyId: company, channelAccountId: p.account },
    ]);
    expect(await engine.care(ctx)).toEqual([]);
  });

  it('[AD-3] every action goes with its own kind of edit', async () => {
    const { p, c } = await shop();
    await campaignDay(p, c, DEAR);
    const kind = async (appliesTo: AdsRuleInput['appliesTo'], action: AdsRuleAction) =>
      (await dry((await make(p, { appliesTo, action })).id)).items.map((i) => i.action);
    expect(await kind('targets', { kind: 'bid_up', percentBp: 500 })).toEqual(['bid']);
    expect(await kind('ad_groups', { kind: 'bid_down', percentBp: 500 })).toEqual(['bid']);
    expect(await kind('targets', { kind: 'pause' })).toEqual(['pause']);
    expect(await kind('campaigns', { kind: 'pause' })).toEqual(['pause']);
    expect(await kind('campaigns', { kind: 'set_budget', amountPence: 1_100 })).toEqual(['budget']);
  });
});
