import { randomUUID } from 'node:crypto';
import { ApiError, type AdsEdit } from '@omnibridge/core';
import { AdsEditRefused, type AdsEditRefusal } from '@omnibridge/db';
import { describe, expect, it } from 'vitest';
import { advertisingHandlers, type AdvertisingOptions } from './advertising.ts';

/** T-1902: what the routes hand on and answer; the rules and the rows have tests of their own. */
describe('advertising routes (AD-2, ADS-5)', () => {
  const [campaign, adGroup, target, company, user] = Array.from({ length: 5 }, () => randomUUID());
  /** 23:30 on 31 May in UTC is 1 June in London. */
  const now = () => new Date('2026-05-31T23:30:00.000Z');
  const context = {
    tenant: { workspaceId: randomUUID(), companyIds: [company] },
    session: { userId: user },
    request: { ip: '192.0.2.1' },
  };

  /** The handlers over repositories that only have what a test gives them. */
  const route = (options: {
    changes?: object;
    drafts?: object;
    imports?: object;
    rules?: object;
    tryRule?: (ctx: unknown, run: unknown) => Promise<void>;
  }): Record<string, (input: object) => Promise<{ status: number; body: unknown }>> =>
    advertisingHandlers({ figures: {}, now, ...options } as unknown as AdvertisingOptions) as never;
  const call = (
    handlers: ReturnType<typeof route>,
    id: string,
    input: object,
  ): Promise<{ status: number; body: unknown }> => {
    const handler = handlers[id];
    if (handler === undefined) throw new Error(`no handler ${id}`);
    return handler({ ...context, ...input });
  };
  const error = (p: Promise<unknown>) =>
    p.then(
      () => 'answered',
      (err: unknown) =>
        err instanceof ApiError ? `${String(err.status)} ${err.code}` : String(err),
    );

  it('[AD-2] hands every kind of edit on with what the person saw, and who sent it', async () => {
    const got: unknown[] = [];
    const handlers = route({
      changes: {
        send: (_ctx: unknown, by: unknown, edits: AdsEdit[], options: unknown) => {
          got.push(by, options, ...edits.map((e) => [e.kind, e.id, e.from, e.to, e.text]));
          return Promise.resolve({ batchId: adGroup, queued: edits.length });
        },
      },
    });
    const edits = [
      { kind: 'campaign_state', campaign_id: campaign, from_state: 'enabled', state: 'paused' },
      { kind: 'campaign_budget', campaign_id: campaign, from_pence: 500, amount_pence: 600 },
      { kind: 'ad_group_bid', ad_group_id: adGroup, from_pence: null, bid_pence: 30 },
      { kind: 'target_state', target_id: target, from_state: 'paused', state: 'enabled' },
      { kind: 'target_bid', target_id: target, from_pence: 20, bid_pence: 30 },
      { kind: 'keyword_add', ad_group_id: adGroup, text: 'mug', match_type: 'broad', bid_pence: 9 },
      {
        kind: 'negative_add',
        campaign_id: campaign,
        ad_group_id: adGroup,
        text: 'a',
        match_type: 'exact',
      },
      {
        kind: 'negative_add',
        campaign_id: campaign,
        ad_group_id: null,
        text: 'b',
        match_type: 'phrase',
      },
    ];
    expect(await call(handlers, 'sendAdsEdits', { body: { edits, confirmed: true } })).toEqual({
      status: 202,
      body: { batch_id: adGroup, queued: 8 },
    });
    const none = { pence: null, word: null };
    const money = (pence: number | null) => ({ pence, word: null });
    const word = (value: string) => ({ pence: null, word: value });
    expect(got).toEqual([
      { userId: user, ip: '192.0.2.1' },
      { confirmed: true },
      ['campaign_state', campaign, word('enabled'), word('paused'), null],
      ['campaign_budget', campaign, money(500), money(600), null],
      ['ad_group_bid', adGroup, money(null), money(30), null],
      ['target_state', target, word('paused'), word('enabled'), null],
      ['target_bid', target, money(20), money(30), null],
      ['keyword_add', adGroup, none, { pence: 9, word: 'broad' }, 'mug'],
      ['negative_add', adGroup, none, word('exact'), 'a'],
      ['negative_add', campaign, none, word('phrase'), 'b'],
    ]);
  });

  it('[AD-2][ADS-5] each refusal has its own answer', async () => {
    const answers: Record<AdsEditRefusal, string> = {
      not_found: '404 not_found',
      edit_refused: '409 edit_refused',
      confirmation_required: '409 confirmation_required',
      not_stopped: '409 conflict',
      ads_connected: '409 ads_connected',
      dry_run_needed: '409 dry_run_needed',
      too_many_rules: '409 conflict',
      rules_changed: '409 conflict',
    };
    for (const [code, answer] of Object.entries(answers) as [AdsEditRefusal, string][]) {
      const handlers = route({
        changes: { send: () => Promise.reject(new AdsEditRefused(code)) },
      });
      const sent = call(handlers, 'sendAdsEdits', { body: { edits: [], confirmed: false } });
      expect(await error(sent)).toBe(answer);
    }
  });

  it('[AD-2] a campaign starts today at the earliest, by the London day', async () => {
    const got: unknown[] = [];
    const handlers = route({
      drafts: {
        create: (_ctx: unknown, _by: unknown, input: { keywords: unknown }) => {
          got.push(input.keywords);
          return Promise.reject(new AdsEditRefused('edit_refused'));
        },
      },
    });
    const body = { targeting: 'auto', listing_ids: [], negatives: [], switch_on: true };
    const create = (start_date: string) =>
      error(call(handlers, 'createAdsCampaign', { body: { ...body, start_date } }));
    expect(await create('2026-05-31')).toBe('400 validation_failed');
    expect(got).toEqual([]);
    expect(await create('2026-06-01')).toBe('409 edit_refused');
    // An automatic campaign has no keywords.
    expect(got).toEqual([[]]);
  });

  it('[AD-3] a rule goes in and comes out as it was sent, and its dry run is queued', async () => {
    const [rule, run, account] = [randomUUID(), randomUUID(), randomUUID()];
    const at = new Date('2026-05-31T08:00:00.000Z');
    const words = {
      name: 'Dear keywords',
      applies_to: 'targets',
      campaign_ids: [campaign],
      conditions: [{ metric: 'acos', is: 'above', value: 4_000 }],
      lookback_days: 14,
      schedule: { kind: 'daily', time: '09:00' },
      max_change_bp: 2_000,
      min_bid_pence: 10,
      max_bid_pence: 500,
    };
    const queued: unknown[] = [];
    const handlers = route({
      rules: {
        create: (_ctx: unknown, by: unknown, profileId: string, input: object) => {
          expect(by).toEqual({ userId: user, ip: '192.0.2.1' });
          return Promise.resolve({
            ...input,
            id: rule,
            profileId,
            companyId: company,
            position: 3,
            on: false,
            version: 1,
            dryRun: { runId: run, at },
            nextRunAt: null,
            lastRun: null,
          });
        },
        dryRun: (_ctx: unknown, id: string, version: number) => {
          expect([id, version]).toEqual([rule, 1]);
          const noted = { id: run, ruleId: rule, ruleName: 'Dear keywords', ruleVersion: 1 };
          const empty = { itemsChecked: 0, itemsMatched: 0, changes: 0, range: null };
          const open = { dry: true, state: 'running', stopped: null, startedAt: at };
          return Promise.resolve({
            run: { ...noted, ...empty, ...open, finishedAt: null },
            channelAccountId: account,
          });
        },
      },
      tryRule: (_ctx, asked) => {
        queued.push(asked);
        return Promise.resolve();
      },
    });
    for (const action of [
      { kind: 'bid_down', percent_bp: 1_000 },
      { kind: 'set_budget', amount_pence: 1_500 },
      { kind: 'pause' },
      { kind: 'add_negative_exact' },
    ]) {
      const body = { profile_id: adGroup, ...words, action };
      expect(await call(handlers, 'createAdsRule', { body })).toEqual({
        status: 201,
        body: {
          ...body,
          id: rule,
          company_id: company,
          position: 3,
          on: false,
          version: 1,
          dry_run: { run_id: run, at: at.toISOString() },
          next_run_at: null,
          last_run: null,
        },
      });
    }
    const tried = { params: { ruleId: rule }, body: { expected_version: 1 } };
    expect(await call(handlers, 'dryRunAdsRule', tried)).toMatchObject({
      status: 202,
      body: { id: run, state: 'running', finished_at: null },
    });
    expect(queued).toEqual([{ id: run, channelAccountId: account }]);
  });

  it('[ADS-5] a file with one wrong row, or of another report, is not stored, and the row is named', async () => {
    const got: [rows: number, apply: boolean][] = [];
    const totals = {
      impressions: 0,
      clicks: 0,
      spend: 0n,
      sales: 0n,
      orders: 0,
      units: 0,
    };
    const handlers = route({
      imports: {
        run: (_ctx: unknown, _by: unknown, input: { rows: unknown[]; apply: boolean }) => {
          got.push([input.rows.length, input.apply]);
          return Promise.resolve({ range: null, daysReplaced: 0, totals });
        },
      },
    });
    const HEAD =
      'Date,Currency,Campaign Name,Impressions,Clicks,Spend,7 Day Total Orders (#),7 Day Total Sales';
    const good = '2026-05-30,GBP,Mugs,9,3,£1.50,1,£9.00';
    const upload = async (rows: string[], over: object = {}) => {
      const body = { company_id: company, report: 'campaigns', dry_run: false, ...over };
      const { body: answer } = await call(handlers, 'importAdsReport', {
        body: { ...body, csv: [HEAD, ...rows].join('\n') },
      });
      const { applied, errors, rows: lines, valid } = answer as Record<string, unknown>;
      return [applied, errors, lines, valid];
    };
    const wrong = [{ line: 3, code: 'amount_invalid', column: 'spend' }];
    expect(await upload([good, good.replace('£1.50', '£x')])).toEqual([false, wrong, 2, 1]);
    const other = [{ line: 1, code: 'other_report', column: null }];
    expect(await upload([good], { report: 'products' })).toEqual([false, other, 1, 1]);
    // Today, 1 June in London, is the last day a file can have.
    const future = [{ line: 2, code: 'date_in_future', column: 'date' }];
    expect(await upload([good.replace('05-30', '06-02')])).toEqual([false, future, 1, 0]);
    expect(await upload([good], { dry_run: true })).toEqual([false, [], 1, 1]);
    expect(got.map(([, apply]) => apply)).not.toContain(true);
    expect(await upload([good.replace('05-30', '06-01')])).toEqual([true, [], 1, 1]);
    expect(got.at(-1)).toEqual([1, true]);
  });
});
