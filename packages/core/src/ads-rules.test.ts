import { describe, expect, it } from 'vitest';
import type { AdsSums } from './ads.ts';
import {
  adsBudgetDay,
  adsRuleMatches,
  adsRuleMove,
  adsRuleNextRun,
  adsRuleRange,
  adsRuleWinner,
  type AdsRuleCaps,
  type AdsRuleCondition,
  type AdsRuleMetric,
  type AdsRuleMove,
  type AdsRuleSchedule,
} from './ads-rules.ts';
import { formatLondonDateTime, londonDate } from './time.ts';

/** A seeded generator (mulberry32), so a failing case is the same on every run. */
function prng(seed: number): (max: number) => number {
  let a = seed >>> 0;
  return (max) => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return Math.floor((((t ^ (t >>> 14)) >>> 0) / 4294967296) * max);
  };
}
type Next = ReturnType<typeof prng>;

function pick<T>(next: Next, items: readonly T[]): T {
  const item = items[next(items.length)];
  if (item === undefined) throw new Error('nothing to pick from');
  return item;
}

const sums = (over: Partial<AdsSums> = {}): AdsSums => ({
  impressions: 0,
  clicks: 0,
  spend: 0n,
  sales: 0n,
  orders: 0,
  units: 0,
  ...over,
});
const when = (
  metric: AdsRuleMetric,
  is: AdsRuleCondition['is'],
  value: number,
): AdsRuleCondition => ({ metric, is, value });

const METRICS = [
  'spend',
  'sales',
  'orders',
  'clicks',
  'impressions',
  'acos',
  'roas',
  'cpc',
] as const;
const DIRECTIONS = ['above', 'below', 'at_least', 'at_most'] as const;
/** The directions in which one condition is met. */
const met = (metric: AdsRuleMetric, value: number, figures: AdsSums) =>
  DIRECTIONS.filter((is) => adsRuleMatches([when(metric, is, value)], figures));

const UNDER = ['below', 'at_most'];
const EQUAL = ['at_least', 'at_most'];
const OVER = ['above', 'at_least'];

describe('whether the figures meet the conditions (AD-3)', () => {
  const figures = sums({
    impressions: 9_000,
    clicks: 40,
    spend: 1_000n,
    sales: 4_000n,
    orders: 3,
    units: 5,
  });

  it('[AD-3] above and below leave the value out, at least and at most take it in, for every metric', () => {
    const values: Record<AdsRuleMetric, number> = {
      spend: 1_000,
      sales: 4_000,
      orders: 3,
      clicks: 40,
      impressions: 9_000,
      acos: 2_500,
      roas: 400,
      cpc: 25,
    };
    for (const metric of METRICS) {
      const value = values[metric];
      expect([metric, met(metric, value + 1, figures)]).toEqual([metric, UNDER]);
      expect([metric, met(metric, value, figures)]).toEqual([metric, EQUAL]);
      expect([metric, met(metric, value - 1, figures)]).toEqual([metric, OVER]);
    }
  });

  it('[AD-3] a ratio is compared as it is, not as it is rounded for the screen', () => {
    // ACOS 33.333...%, shown as 33.33%.
    expect(met('acos', 3_333, sums({ spend: 1n, sales: 3n }))).toEqual(OVER);
    // ACOS 66.666...%, shown as 66.67%.
    expect(met('acos', 6_667, sums({ spend: 2n, sales: 3n }))).toEqual(UNDER);
    // ROAS 0.666..., shown as 0.67.
    expect(met('roas', 67, sums({ spend: 3n, sales: 2n }))).toEqual(UNDER);
    // 10.5p a click, shown as 11p.
    expect(met('cpc', 11, sums({ spend: 21n, clicks: 2 }))).toEqual(UNDER);
    expect(met('cpc', 10, sums({ spend: 21n, clicks: 2 }))).toEqual(OVER);
  });

  it('[AD-3] all conditions must be met', () => {
    const yes = when('spend', 'at_least', 1_000);
    const alsoYes = when('acos', 'above', 2_000);
    const no = when('orders', 'at_most', 2);
    expect(adsRuleMatches([yes, alsoYes], figures)).toBe(true);
    expect(adsRuleMatches([yes, no, alsoYes], figures)).toBe(false);
    expect(adsRuleMatches([no], figures)).toBe(false);
  });

  it('[AD-3] no conditions match nothing', () => {
    expect(adsRuleMatches([], figures)).toBe(false);
    expect(adsRuleMatches([], sums())).toBe(false);
  });

  it('[AD-3] zero clicks, zero sales and no data never meet a ratio, in any direction', () => {
    for (const value of [0, 1, 1_000_000_000]) {
      expect(met('acos', value, sums({ spend: 5_000n, clicks: 10 }))).toEqual([]);
      expect(met('roas', value, sums({ sales: 5_000n, clicks: 10 }))).toEqual([]);
      expect(met('cpc', value, sums({ spend: 5_000n, sales: 10n }))).toEqual([]);
      for (const metric of ['acos', 'roas', 'cpc'] as const) {
        expect(met(metric, value, sums())).toEqual([]);
      }
    }
  });

  it('[AD-3] a ratio of 0 is a figure, and so is a count of 0', () => {
    expect(met('acos', 0, sums({ sales: 100n }))).toEqual(EQUAL);
    expect(met('roas', 1, sums({ spend: 100n }))).toEqual(UNDER);
    expect(met('orders', 0, sums())).toEqual(EQUAL);
  });

  it('[AD-3] property: the answer is that of whole division with its remainder', () => {
    const next = prng(1903);
    const figure = () => {
      const size = next(4);
      if (size === 0) return next(3);
      if (size === 1) return next(200);
      return size === 2 ? next(1_000_000) : next(2 ** 31) * next(2 ** 21);
    };
    /** -1, 0 or 1: how top / bottom compares with the value; null without a bottom. */
    const compared = (top: bigint, bottom: bigint, value: bigint) => {
      if (bottom === 0n) return null;
      const whole = top / bottom;
      if (whole !== value) return whole > value ? 1 : -1;
      return top % bottom === 0n ? 0 : 1;
    };
    const seen = { undefined: 0, equal: 0, matched: 0 };
    for (let i = 0; i < 20_000; i += 1) {
      const f = sums({
        impressions: figure(),
        clicks: figure(),
        orders: figure(),
        spend: BigInt(figure()),
        sales: BigInt(figure()),
      });
      const parts: Record<AdsRuleMetric, [bigint, bigint]> = {
        spend: [f.spend, 1n],
        sales: [f.sales, 1n],
        orders: [BigInt(f.orders), 1n],
        clicks: [BigInt(f.clicks), 1n],
        impressions: [BigInt(f.impressions), 1n],
        acos: [f.spend * 10_000n, f.sales],
        roas: [f.sales * 100n, f.spend],
        cpc: [f.spend, BigInt(f.clicks)],
      };
      const conditions = Array.from({ length: 1 + next(3) }, () => {
        const metric = pick(next, METRICS);
        const [top, bottom] = parts[metric];
        // Mostly right at the figure, where a mistake would show.
        const near = bottom === 0n ? 0n : top / bottom;
        const value =
          near < 1_000_000_000n && next(4) > 0
            ? Math.max(0, Number(near) + next(3) - 1)
            : next(1_000_000_000);
        return when(metric, pick(next, DIRECTIONS), value);
      });
      const expected = conditions.every(({ metric, is, value }) => {
        const [top, bottom] = parts[metric];
        const order = compared(top, bottom, BigInt(value));
        if (order === null) seen.undefined += 1;
        if (order === 0) seen.equal += 1;
        if (order === null) return false;
        return { above: [1], below: [-1], at_least: [0, 1], at_most: [-1, 0] }[is].includes(order);
      });
      seen.matched += Number(expected);
      if (adsRuleMatches(conditions, f) !== expected) {
        expect({ conditions, f, matches: !expected }).toEqual({ conditions, f, matches: expected });
      }
    }
    for (const count of Object.values(seen)) expect(count).toBeGreaterThan(500);
  });
});

const caps = (over: Partial<AdsRuleCaps> = {}): AdsRuleCaps => ({
  maxChangeBp: 5_000,
  minBidPence: 2,
  maxBidPence: 100_000,
  ...over,
});
const at = (pence: number | null, state: 'enabled' | 'paused' | 'archived' = 'enabled') => ({
  pence,
  state,
});
const down = (percentBp: number) => ({ kind: 'bid_down', percentBp }) as const;
const up = (percentBp: number) => ({ kind: 'bid_up', percentBp }) as const;
const budget = (amountPence: number) => ({ kind: 'set_budget', amountPence }) as const;
const PAUSE = { kind: 'pause' } as const;
const NO_CHANGE = { skipped: 'no_change' };
const AT_LIMIT = { skipped: 'at_limit' };

describe('what a rule makes of a bid (AD-3)', () => {
  it('[AD-3] goes down or up by the percentage', () => {
    expect(adsRuleMove(down(1_000), caps(), at(200))).toEqual({ pence: 180, capped: false });
    expect(adsRuleMove(up(1_000), caps(), at(200))).toEqual({ pence: 220, capped: false });
  });

  it('[AD-3] rounds toward the bid it has, so the percentage is never passed', () => {
    // 10% of 55p is 5.5p.
    expect(adsRuleMove(down(1_000), caps(), at(55))).toEqual({ pence: 50, capped: false });
    expect(adsRuleMove(up(1_000), caps(), at(55))).toEqual({ pence: 60, capped: false });
  });

  it('[AD-3] is no change when rounding leaves the bid as it was', () => {
    expect(adsRuleMove(down(1_000), caps(), at(9))).toEqual(NO_CHANGE);
    expect(adsRuleMove(up(1_000), caps(), at(9))).toEqual(NO_CHANGE);
    // Also when it is the cap that leaves less than a penny.
    expect(adsRuleMove(down(5_000), caps({ maxChangeBp: 100 }), at(50))).toEqual(NO_CHANGE);
  });

  it('[AD-3] changes by no more than the cap', () => {
    const small = caps({ maxChangeBp: 1_000 });
    expect(adsRuleMove(down(3_000), small, at(200))).toEqual({ pence: 180, capped: true });
    expect(adsRuleMove(up(3_000), small, at(200))).toEqual({ pence: 220, capped: true });
    expect(adsRuleMove(up(1_000), small, at(200))).toEqual({ pence: 220, capped: false });
  });

  it('[AD-3] is not capped when the cap comes to the same penny', () => {
    // 19% and 10% of 10p are both 1p.
    expect(adsRuleMove(down(1_900), caps({ maxChangeBp: 1_000 }), at(10))).toEqual({
      pence: 9,
      capped: false,
    });
  });

  it('[AD-3] stops at the lowest and the highest bid', () => {
    const between = caps({ minBidPence: 90, maxBidPence: 110 });
    expect(adsRuleMove(down(2_000), between, at(100))).toEqual({ pence: 90, capped: true });
    expect(adsRuleMove(up(2_000), between, at(100))).toEqual({ pence: 110, capped: true });
    // Reaching the limit by itself is no cap.
    expect(adsRuleMove(down(1_000), between, at(100))).toEqual({ pence: 90, capped: false });
    expect(adsRuleMove(up(1_000), between, at(100))).toEqual({ pence: 110, capped: false });
  });

  it("[AD-3] stops at Amazon's own limits when the rule's are wider", () => {
    const wide = caps({ minBidPence: 0, maxBidPence: 1_000_000 });
    expect(adsRuleMove(down(5_000), wide, at(3))).toEqual({ pence: 2, capped: false });
    expect(adsRuleMove(down(9_000), { ...wide, maxChangeBp: 9_000 }, at(10))).toEqual({
      pence: 2,
      capped: true,
    });
    expect(adsRuleMove(down(5_000), wide, at(2))).toEqual(AT_LIMIT);
    expect(adsRuleMove(up(5_000), wide, at(99_000))).toEqual({ pence: 100_000, capped: true });
    expect(adsRuleMove(up(5_000), wide, at(100_000))).toEqual(AT_LIMIT);
  });

  it('[AD-3] never moves against its direction', () => {
    const between = caps({ minBidPence: 90, maxBidPence: 110 });
    for (const pence of [90, 89, 10]) {
      expect(adsRuleMove(down(1_000), between, at(pence))).toEqual(AT_LIMIT);
    }
    for (const pence of [110, 111, 900]) {
      expect(adsRuleMove(up(1_000), between, at(pence))).toEqual(AT_LIMIT);
    }
  });

  it('[AD-3] a bid outside the limits comes inside in one step, or is left alone', () => {
    const between = caps({ minBidPence: 90, maxBidPence: 110 });
    expect(adsRuleMove(down(1_000), between, at(120))).toEqual({ pence: 108, capped: false });
    expect(adsRuleMove(down(1_000), between, at(200))).toEqual(AT_LIMIT);
    expect(adsRuleMove(up(1_000), between, at(85))).toEqual({ pence: 93, capped: false });
    expect(adsRuleMove(up(1_000), between, at(50))).toEqual(AT_LIMIT);
    // The percentage would bring it inside, the cap does not let it.
    expect(adsRuleMove(down(5_000), { ...between, maxChangeBp: 1_000 }, at(200))).toEqual(AT_LIMIT);
    // Outside, and less than a penny to move by.
    expect(adsRuleMove(up(100), between, at(50))).toEqual(AT_LIMIT);
  });

  it('[AD-3] a row without a bid of its own is no change', () => {
    expect(adsRuleMove(down(1_000), caps(), at(null))).toEqual(NO_CHANGE);
    expect(adsRuleMove(up(1_000), caps(), at(null))).toEqual(NO_CHANGE);
  });
});

describe('what a rule makes of a budget (AD-3)', () => {
  it('[AD-3] becomes the amount when that is within the cap', () => {
    expect(adsRuleMove(budget(1_200), caps(), at(1_000))).toEqual({ pence: 1_200, capped: false });
    expect(adsRuleMove(budget(500), caps(), at(1_000))).toEqual({ pence: 500, capped: false });
  });

  it('[AD-3] goes toward the amount by no more than the cap, rounded toward what it was', () => {
    const small = caps({ maxChangeBp: 1_000 });
    expect(adsRuleMove(budget(5_000), small, at(1_005))).toEqual({ pence: 1_105, capped: true });
    expect(adsRuleMove(budget(100), small, at(1_005))).toEqual({ pence: 905, capped: true });
  });

  it('[AD-3] the lowest and highest bid have no say in it', () => {
    const bids = caps({ minBidPence: 10, maxBidPence: 20 });
    expect(adsRuleMove(budget(1_200), bids, at(1_000))).toEqual({ pence: 1_200, capped: false });
    const high = caps({ minBidPence: 90_000 });
    expect(adsRuleMove(budget(900), high, at(1_000))).toEqual({ pence: 900, capped: false });
  });

  it('[AD-3] is no change when it is there already, or there is none', () => {
    expect(adsRuleMove(budget(1_000), caps(), at(1_000))).toEqual(NO_CHANGE);
    expect(adsRuleMove(budget(1_000), caps(), at(null))).toEqual(NO_CHANGE);
  });

  it("[AD-3] stays within Amazon's limits for a daily budget", () => {
    expect(adsRuleMove(budget(1), caps(), at(150))).toEqual({ pence: 100, capped: true });
    expect(adsRuleMove(budget(1), caps(), at(100))).toEqual(AT_LIMIT);
    expect(adsRuleMove(budget(900_000_000), caps(), at(90_000_000))).toEqual({
      pence: 100_000_000,
      capped: true,
    });
    expect(adsRuleMove(budget(900_000_000), caps(), at(100_000_000))).toEqual(AT_LIMIT);
    // Below the least there is, and one step does not reach it.
    expect(adsRuleMove(budget(500), caps(), at(50))).toEqual(AT_LIMIT);
  });
});

describe('what a rule makes of a state (AD-3)', () => {
  it('[AD-3] pauses only what is enabled', () => {
    expect(adsRuleMove(PAUSE, caps(), at(null))).toEqual({ state: 'paused' });
    expect(adsRuleMove(PAUSE, caps(), at(50))).toEqual({ state: 'paused' });
    expect(adsRuleMove(PAUSE, caps(), at(50, 'paused'))).toEqual(NO_CHANGE);
  });

  it('[AD-3] a paused item may still get a bid or a budget', () => {
    expect(adsRuleMove(down(1_000), caps(), at(200, 'paused'))).toEqual({
      pence: 180,
      capped: false,
    });
    expect(adsRuleMove(budget(1_200), caps(), at(1_000, 'paused'))).toEqual({
      pence: 1_200,
      capped: false,
    });
  });

  it('[AD-3] an archived item is left as it is, by every move', () => {
    for (const action of [down(1_000), up(1_000), budget(1_200), PAUSE]) {
      for (const pence of [null, 1, 1_000]) {
        expect(adsRuleMove(action, caps(), at(pence, 'archived'))).toEqual(NO_CHANGE);
      }
    }
  });
});

describe('no result passes a limit, whatever the figures (AD-3)', () => {
  /** Mixed: next to nothing, usual, and far over what Amazon takes. */
  const amount = (next: Next) => next(pick(next, [5, 120, 3_000, 200_000, 2 ** 31]));
  const share = (next: Next) => pick(next, [1, 100, 1_000, 2_500, 5_000, 1 + next(5_000)]);
  const someCaps = (next: Next): AdsRuleCaps => {
    const [a, b] = [amount(next), amount(next)];
    return { maxChangeBp: share(next), minBidPence: Math.min(a, b), maxBidPence: Math.max(a, b) };
  };
  /** A move of `by` pence is within `bp` of `from`. */
  const within = (by: number, from: number, bp: number) =>
    BigInt(by) * 10_000n <= BigInt(from) * BigInt(bp);

  interface Limits {
    from: number;
    sign: 1 | -1;
    /** The most basis points it may move by. */
    bp: number;
    min: number;
    max: number;
    /** What the action asks for, without the cap and the limits. */
    asked: (pence: number) => boolean;
  }
  /** Checks a move penny by penny against the limits. Returns which kind of answer it was. */
  function check(move: AdsRuleMove, l: Limits, about: unknown): string {
    const allowed = (pence: number) =>
      (pence - l.from) * l.sign > 0 &&
      within(Math.abs(pence - l.from), l.from, l.bp) &&
      pence >= l.min &&
      pence <= l.max &&
      l.asked(pence);
    if ('pence' in move) {
      // Allowed, the furthest that is, and called capped only if the action asked for more.
      const further = move.pence + l.sign;
      const found = [allowed(move.pence), allowed(further), move.capped];
      expect([about, move, ...found]).toEqual([about, move, true, false, l.asked(further)]);
      return move.capped ? 'capped' : 'moved';
    }
    // Nothing was possible: not the nearest penny, nor the nearest one inside the limits.
    const nearest = l.from + l.sign;
    const inside = l.sign === 1 ? Math.max(nearest, l.min) : Math.min(nearest, l.max);
    expect([about, allowed(nearest), allowed(inside)]).toEqual([about, false, false]);
    const outside = l.from < l.min || l.from > l.max;
    const ended = l.from === (l.sign === 1 ? l.max : l.min);
    expect([about, move]).toEqual([about, outside || ended ? AT_LIMIT : NO_CHANGE]);
    return outside || ended ? 'at_limit' : 'no_change';
  }

  it('[AD-3] property: a bid goes as far as every limit allows, and not a penny further', () => {
    const next = prng(3);
    const seen: Record<string, number> = {};
    for (let i = 0; i < 12_000; i += 1) {
      const [from, limits, percentBp] = [amount(next), someCaps(next), share(next)];
      // Often a bid inside the rule's limits, else most would be outside.
      if (next(2) === 0) {
        limits.minBidPence = Math.min(limits.minBidPence, Math.max(0, from - next(20)));
        limits.maxBidPence = Math.max(limits.maxBidPence, from + next(20));
      }
      const sign = next(2) === 0 ? 1 : -1;
      const action = sign === 1 ? up(percentBp) : down(percentBp);
      const answer = check(
        adsRuleMove(action, limits, at(from)),
        {
          from,
          sign,
          bp: Math.min(percentBp, limits.maxChangeBp),
          min: Math.max(limits.minBidPence, 2),
          max: Math.min(limits.maxBidPence, 100_000),
          asked: (pence) => within(Math.abs(pence - from), from, percentBp),
        },
        { action, limits, from },
      );
      seen[answer] = (seen[answer] ?? 0) + 1;
    }
    for (const answer of ['capped', 'moved', 'at_limit', 'no_change']) {
      expect([answer, (seen[answer] ?? 0) > 300]).toEqual([answer, true]);
    }
  });

  it('[AD-3] property: a budget goes as far toward the amount as every limit allows', () => {
    const next = prng(33);
    const seen: Record<string, number> = {};
    for (let i = 0; i < 12_000; i += 1) {
      const [from, limits] = [amount(next), someCaps(next)];
      const to = next(2) === 0 ? amount(next) : Math.max(0, from + next(41) - 20);
      const move = adsRuleMove(budget(to), limits, at(from));
      if (from === to) {
        expect(move).toEqual(NO_CHANGE);
        continue;
      }
      const sign = to > from ? 1 : -1;
      const answer = check(
        move,
        {
          from,
          sign,
          bp: limits.maxChangeBp,
          min: 100,
          max: 100_000_000,
          asked: (pence) => (to - pence) * sign >= 0,
        },
        { to, limits, from },
      );
      seen[answer] = (seen[answer] ?? 0) + 1;
    }
    for (const answer of ['capped', 'moved', 'at_limit', 'no_change']) {
      expect([answer, (seen[answer] ?? 0) > 300]).toEqual([answer, true]);
    }
  });
});

describe('which of several rules has the item (AD-3)', () => {
  it('[AD-3] pause wins, then the first in the list', () => {
    const first = { position: 1, wants: 'other' } as const;
    const second = { position: 2, wants: 'other' } as const;
    const third = { position: 3, wants: 'pause' } as const;
    const fourth = { position: 4, wants: 'pause' } as const;
    expect(adsRuleWinner([second, first])).toBe(first);
    expect(adsRuleWinner([first, second, fourth, third])).toBe(third);
    expect(adsRuleWinner([third, first])).toBe(third);
    expect(adsRuleWinner([second])).toBe(second);
    const nobody: { position: number; wants: 'pause' | 'other' }[] = [];
    expect(adsRuleWinner(nobody)).toBeUndefined();
  });

  it('[AD-3] property: the order they come in does not matter', () => {
    const next = prng(333);
    for (let i = 0; i < 2_000; i += 1) {
      const wants = Array.from({ length: 1 + next(6) }, (_, n) => ({
        position: n + 1,
        wants: pick(next, ['pause', 'other', 'other'] as const),
      }));
      const expected = wants.find((w) => w.wants === 'pause') ?? wants[0];
      const mixed = wants
        .map((want) => ({ want, key: next(1_000_000) }))
        .sort((a, b) => a.key - b.key)
        .map(({ want }) => want);
      expect(adsRuleWinner(mixed)).toBe(expected);
    }
  });
});

const daily = (time: string): AdsRuleSchedule => ({ kind: 'daily', time });
const onDays = (...days: number[]) => ({ kind: 'budget_days' as const, days });
const budgetDays = onDays(1, 7);
const nextRun = (schedule: AdsRuleSchedule, after: string) =>
  adsRuleNextRun(schedule, new Date(after)).toISOString();

describe('when a rule runs next (AD-3)', () => {
  it('[AD-3] later today, else tomorrow, on the London clock', () => {
    expect(nextRun(daily('09:00'), '2027-01-15T08:59:59.999Z')).toBe('2027-01-15T09:00:00.000Z');
    expect(nextRun(daily('09:00'), '2027-01-15T10:00:00.000Z')).toBe('2027-01-16T09:00:00.000Z');
    expect(nextRun(daily('09:00'), '2027-07-15T07:00:00.000Z')).toBe('2027-07-15T08:00:00.000Z');
    // Already the 16th in London.
    expect(nextRun(daily('09:00'), '2027-07-15T23:30:00.000Z')).toBe('2027-07-16T08:00:00.000Z');
  });

  it('[AD-3] is strictly after: at the moment of a run it is the next one', () => {
    expect(nextRun(daily('09:00'), '2027-01-15T09:00:00.000Z')).toBe('2027-01-16T09:00:00.000Z');
    expect(nextRun(budgetDays, '2027-01-15T00:00:00.000Z')).toBe('2027-01-16T00:00:00.000Z');
  });

  it('[AD-3] spring: a time that does not exist runs at the first moment after the gap', () => {
    // On 28/03/2027 the clock goes from 01:00 to 02:00, at 01:00 UTC.
    for (const time of ['01:00', '01:30', '01:59', '02:00']) {
      expect(nextRun(daily(time), '2027-03-27T12:00:00.000Z')).toBe('2027-03-28T01:00:00.000Z');
    }
    expect(nextRun(daily('00:59'), '2027-03-27T12:00:00.000Z')).toBe('2027-03-28T00:59:00.000Z');
    expect(nextRun(daily('02:30'), '2027-03-27T12:00:00.000Z')).toBe('2027-03-28T01:30:00.000Z');
    expect(nextRun(daily('01:30'), '2027-03-28T01:00:00.000Z')).toBe('2027-03-29T00:30:00.000Z');
  });

  it('[AD-3] autumn: a time that happens twice runs the first time only', () => {
    // On 31/10/2027 the clock goes from 02:00 back to 01:00, at 01:00 UTC.
    expect(nextRun(daily('01:30'), '2027-10-30T12:00:00.000Z')).toBe('2027-10-31T00:30:00.000Z');
    for (const after of ['00:30', '00:45', '01:00', '01:29', '01:30', '02:00']) {
      expect(nextRun(daily('01:30'), `2027-10-31T${after}:00.000Z`)).toBe(
        '2027-11-01T01:30:00.000Z',
      );
    }
    expect(nextRun(daily('02:00'), '2027-10-31T00:30:00.000Z')).toBe('2027-10-31T02:00:00.000Z');
  });

  it('[AD-3] a day-of-week budget is looked at every London midnight', () => {
    expect(nextRun(budgetDays, '2027-01-15T12:00:00.000Z')).toBe('2027-01-16T00:00:00.000Z');
    expect(nextRun(budgetDays, '2027-07-15T12:00:00.000Z')).toBe('2027-07-15T23:00:00.000Z');
    expect(nextRun(budgetDays, '2027-07-15T23:00:00.000Z')).toBe('2027-07-16T23:00:00.000Z');
    // The days on which the clocks change.
    expect(nextRun(budgetDays, '2027-03-28T00:00:00.000Z')).toBe('2027-03-28T23:00:00.000Z');
    expect(nextRun(budgetDays, '2027-10-30T23:00:00.000Z')).toBe('2027-11-01T00:00:00.000Z');
  });

  it('[AD-3] from run to run there is exactly one on every London day of a year', () => {
    const days = Array.from({ length: 365 }, (_, n) =>
      new Date(Date.UTC(2027, 0, 1 + n)).toISOString().slice(0, 10),
    );
    const times = ['00:00', '00:59', '01:00', '01:30', '01:59', '02:00', '09:00', '23:59'];
    for (const schedule of [...times.map(daily), budgetDays]) {
      let run = new Date('2026-12-31T23:59:59.999Z');
      const ran = days.map(() => {
        run = adsRuleNextRun(schedule, run);
        return londonDate(run);
      });
      expect([schedule, ran]).toEqual([schedule, days]);
    }
  });

  it('[AD-3] property: is after the moment asked for, the nearest one, and at the right time', () => {
    const next = prng(1330);
    const start = Date.UTC(2027, 0, 1);
    const changes = [Date.UTC(2027, 2, 28, 1), Date.UTC(2027, 9, 31, 1)];
    for (let i = 0; i < 4_000; i += 1) {
      // Half of them within 2 days of a clock change.
      const after = new Date(
        next(2) === 0
          ? pick(next, changes) + (next(4 * 1_440) - 2 * 1_440) * 60_000
          : start + next(365 * 1_440) * 60_000 + next(60_000),
      );
      const early = next(2) === 0 ? next(180) : next(1_440);
      const time = new Date(early * 60_000).toISOString().slice(11, 16);
      const run = adsRuleNextRun(daily(time), after);
      expect(run.getTime()).toBeGreaterThan(after.getTime());
      expect(run.getTime() - after.getTime()).toBeLessThanOrEqual(25 * 3_600_000);
      // Asked again from just before it, it is the same run: none was passed over.
      expect(adsRuleNextRun(daily(time), new Date(run.getTime() - 1))).toEqual(run);
      const shown = formatLondonDateTime(run).slice(11);
      const skipped = time.startsWith('01') && run.getTime() === changes[0];
      expect([time, run, shown]).toEqual([time, run, skipped ? '02:00' : time]);
    }
  });
});

describe('the days of a rule (AD-3)', () => {
  it('[AD-3] a budget holds on its own days, 1 is Monday and 7 is Sunday', () => {
    // 04/01/2027 is a Monday.
    const week = ['04', '05', '06', '07', '08', '09', '10'].map((d) => `2027-01-${d}`);
    expect(week.map((day) => adsBudgetDay(budgetDays, day))).toEqual([
      true,
      false,
      false,
      false,
      false,
      false,
      true,
    ]);
    for (const [n, day] of week.entries()) {
      expect(week.filter((d) => adsBudgetDay(onDays(n + 1), d))).toEqual([day]);
    }
  });

  it('[AD-3] the figures cover that many days, the last one included', () => {
    expect(adsRuleRange(1, '2027-01-15')).toEqual({ from: '2027-01-15', to: '2027-01-15' });
    expect(adsRuleRange(30, '2027-01-15')).toEqual({ from: '2026-12-17', to: '2027-01-15' });
    // Over the end of February in a leap year, and over a clock change.
    expect(adsRuleRange(2, '2028-03-01')).toEqual({ from: '2028-02-29', to: '2028-03-01' });
    expect(adsRuleRange(7, '2027-03-30')).toEqual({ from: '2027-03-24', to: '2027-03-30' });
  });
});
