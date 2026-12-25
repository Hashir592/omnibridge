import { describe, expect, it } from 'vitest';
import type { AdsFreshness, AdsRule } from './api.ts';
import { ruleBody, emptyRule, ruleForm, type RuleForm } from './rule-body.ts';
import {
  adsSearch,
  amount,
  change,
  conditionNumber,
  csvErrorText,
  freshnessNotes,
  freshnessText,
  keywordLines,
  keywordProblem,
  LIMITS,
  money,
  rangeProblem,
  rangeQuery,
  roas,
  ruleLimits,
  ruleSentence,
  share,
  switchBlocked,
} from './rules.ts';
import { campaignBody, emptyCampaign, stepErrors } from './wizard-body.ts';

const TODAY = '2026-12-25';

describe('the figures', () => {
  it('[AD-1] a ratio that cannot be worked out is a dash, never 0 or infinity', () => {
    for (const text of [share(null), roas(null), money(null)]) expect(text).toBe('-');
    expect(share(0)).toBe('0.00%');
    expect(share(3_694)).toBe('36.9%');
    expect(roas(271)).toBe('2.71');
    expect(change(500, 0)).toBeNull();
    expect(change(null, 5)).toBeNull();
    expect(change(110, 100)).toBe('+10.0%');
    expect(change(90, 100)).toBe('−10.0%');
  });

  const fresh: AdsFreshness = {
    last_read_at: '2026-12-25T05:10:00.000Z',
    from: '2026-09-01',
    to: '2026-12-24',
    provisional_from: '2026-12-11',
    history: 'done',
    late: false,
  };
  it('[AD-5] says when they were read, what is Provisional, what is late and what is missing', () => {
    const now = new Date('2026-12-25T12:00:00Z');
    expect(freshnessText(fresh, now)).toBe('Last read 05:10, up to 24/12/2026');
    expect(freshnessText({ ...fresh, last_read_at: null }, now)).toBe('Nothing read yet');
    expect(freshnessText({ ...fresh, history: 'none' }, now)).toMatch(/^Uploaded /);
    const texts = (f: AdsFreshness, from: string, to: string) =>
      freshnessNotes(f, { from, to }).map((n) => n.text);
    expect(texts(fresh, '2026-12-01', '2026-12-24')).toEqual([
      'Provisional from 11/12/2026: Amazon still corrects those days.',
    ]);
    // A range that ends before the Provisional days is final.
    expect(texts(fresh, '2026-11-01', '2026-11-30')).toEqual([]);
    expect(texts(fresh, '2026-08-01', '2026-08-31')).toEqual([
      'There are no figures before 01/09/2026.',
    ]);
    expect(texts({ ...fresh, late: true }, '2026-11-01', '2026-11-30')[0]).toMatch(/is late/);
    expect(texts({ ...fresh, history: 'reading' }, '2026-11-01', '2026-11-30')).toEqual([
      'Older days are still coming in. Figures start on 01/09/2026 so far.',
    ]);
  });

  it('[AD-1] a period ends yesterday, and a wrong one is not asked for', () => {
    expect(rangeQuery({ days: 7 }, 'co_1', TODAY)).toMatchObject({
      from: '2026-12-18',
      to: '2026-12-24',
      company_id: 'co_1',
    });
    expect(rangeProblem({ from: '2026-12-10', to: '2026-12-01' })).not.toBeNull();
    expect(rangeProblem({ from: '2024-01-01', to: '2026-12-01' })).not.toBeNull();
    expect(adsSearch({ section: 'nonsense', days: 13, page: -2, part: 'x' })).toEqual({});
    expect(adsSearch({ section: 'rules', run: 'r1', draft: 'd1' })).toEqual({
      section: 'rules',
      run: 'r1',
      draft: 'd1',
    });
  });
});

describe('what a seller types', () => {
  it('[AD-2] an amount in pounds is pence inside Amazon’s limits', () => {
    expect(amount('1,250.5', LIMITS.budget).pence).toBe(125_050);
    expect(amount('£0.02', LIMITS.bid).pence).toBe(2);
    expect(amount('0.01', LIMITS.bid).error).toBe('At least £0.02');
    for (const t of ['', 'abc', '-1', '1.234', '1e3'])
      expect(amount(t, LIMITS.bid).pence, t).toBeUndefined();
  });

  it('[AD-2] [AD-4] keywords: one a line, once each, inside Amazon’s limits', () => {
    expect(keywordLines(' Glass  Jar \n\nglass jar\r\nTea pot')).toEqual(['Glass Jar', 'Tea pot']);
    expect(keywordProblem('a b c d e', true)).toMatch(/only be an exact negative/);
    expect(keywordProblem('a b c d e')).toBeNull();
    expect(keywordProblem('x'.repeat(81))).toMatch(/80 characters/);
    expect(keywordProblem('a b c d e f g h i j k')).toMatch(/10 words/);
  });

  it('[ADS-5] a row that cannot be read names its line and column', () => {
    expect(csvErrorText({ line: 12, code: 'invalid', column: 'spend' })).toBe(
      'Line 12: the value in “spend” cannot be read.',
    );
    expect(csvErrorText({ line: 1, code: 'column_missing', column: 'date' })).toBe(
      'The column “date” is missing.',
    );
  });
});

describe('the campaign wizard', () => {
  const f = {
    ...emptyCampaign('p1', TODAY),
    name: ' Winter ',
    listings: [{ id: 'l1', name: 'A' }],
  };
  it('[AD-2] each step says what is missing', () => {
    expect(stepErrors({ ...f, name: ' ', budget: '0.50' }, 'campaign', TODAY)).toEqual({
      name: 'Give the campaign a name.',
      budget: 'At least £1.00',
    });
    expect(stepErrors({ ...f, start: '2026-12-24' }, 'campaign', TODAY).start).toBeDefined();
    expect(stepErrors({ ...f, listings: [] }, 'products', TODAY).listings).toBeDefined();
    expect(stepErrors({ ...f, targeting: 'manual' }, 'keywords', TODAY).keywords).toBeDefined();
    expect(stepErrors(f, 'keywords', TODAY)).toEqual({});
  });

  it('[AD-2] automatic targeting sends no keywords, manual sends them', () => {
    const typed = { ...f, keywords: 'tea pot\ncup', negatives: 'free' };
    const auto = campaignBody(typed);
    expect(auto).toMatchObject({
      name: 'Winter',
      targeting: 'auto',
      daily_budget_pence: 1_000,
      listing_ids: ['l1'],
      negatives: [{ text: 'free', match_type: 'exact' }],
    });
    expect(auto).not.toHaveProperty('keywords');
    expect(campaignBody({ ...typed, targeting: 'manual' })).toMatchObject({
      keywords: [
        { text: 'tea pot', match_type: 'exact', bid_pence: null },
        { text: 'cup', match_type: 'exact', bid_pence: null },
      ],
    });
  });
});

describe('the rules', () => {
  const named: RuleForm = { ...emptyRule(), name: 'Dear keywords' };
  it('[AD-3] a rule reads as one plain sentence, with its limits', () => {
    const { body, errors } = ruleBody(named);
    expect(errors).toEqual({});
    expect(ruleSentence(body)).toBe(
      'Every day at 06:00, for each keyword or target in every campaign: when ACOS is above 40% and clicks are at least 20 over the last 14 days, lower its bid by 15%.',
    );
    expect(ruleLimits(body)).toBe(
      'One run moves a bid by at most 25%, and never outside £0.20 to £2.50.',
    );
    const weekend = ruleBody({
      ...named,
      appliesTo: 'campaigns',
      campaignIds: ['c1'],
      action: 'set_budget',
      budget: '40',
      schedule: 'budget_days',
      days: [7, 6],
    });
    expect(weekend.errors).toEqual({});
    expect(weekend.body.conditions).toEqual([]);
    expect(ruleSentence(weekend.body, ['Gift ideas'])).toBe(
      'On Saturday and Sunday, set the daily budget to £40.00 for Gift ideas. On the other days the usual budget comes back.',
    );
  });

  it('[AD-3] a rule that cannot work is not sent', () => {
    const wrong = (patch: Partial<RuleForm>) =>
      Object.keys(ruleBody({ ...named, ...patch }).errors);
    expect(wrong({ name: '' })).toEqual(['name']);
    expect(wrong({ conditions: [] })).toEqual(['conditions']);
    expect(wrong({ conditions: [{ metric: 'acos', is: 'above', value: 'x' }] })).toEqual([
      'conditions',
    ]);
    expect(wrong({ campaignIds: [] })).toEqual(['campaignIds']);
    expect(wrong({ percent: '51' })).toEqual(['percent']);
    expect(wrong({ percent: '0' })).toEqual(['percent']);
    expect(wrong({ lookback: '61' })).toEqual(['lookback']);
    expect(wrong({ minBid: '3', maxBid: '1' })).toEqual(['maxBid']);
    expect(wrong({ time: '24:10' })).toEqual(['time']);
  });

  it('[AD-3] a saved rule opens in the form as it was saved', () => {
    const { body } = ruleBody(named);
    const rule = { ...body, id: 'r', version: 3 } as unknown as AdsRule;
    expect(ruleBody(ruleForm(rule)).body).toEqual(body);
    expect(conditionNumber('acos', '40%')).toBe(4_000);
  });

  it('[AD-3] the switch waits for a dry run of this version, and says why', () => {
    const tested = { run_id: 'x', at: '2026-12-01T00:00:00.000Z' };
    expect(switchBlocked({ on: false, dry_run: null }, true)).toMatch(/dry run first/);
    expect(switchBlocked({ on: false, dry_run: tested }, true)).toBeNull();
    expect(switchBlocked({ on: true, dry_run: tested }, false)).toMatch(/Only an admin/);
  });
});
