import { describe, expect, it } from 'vitest';
import {
  adsCoveredBy,
  adsEditProblem,
  adsKeywordKey,
  adsMoreThanDouble,
  adsPhraseAllowed,
  adsTermAllowed,
  isAdsAddition,
  type AdsEdit,
  type AdsEditKind,
  type AdsEditPlace,
} from './ads-edits.ts';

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

const KINDS: readonly AdsEditKind[] = [
  'campaign_state',
  'campaign_budget',
  'ad_group_bid',
  'target_state',
  'target_bid',
  'keyword_add',
  'negative_add',
];
const NONE = { pence: null, word: null };
const money = (pence: number | null) => ({ pence, word: null });
const word = (text: string) => ({ pence: null, word: text });

/** A manual Sponsored Products campaign with a daily budget, that may be changed. */
const place = (over: Partial<AdsEditPlace> = {}): AdsEditPlace => ({
  product: 'sponsored_products',
  targeting: 'manual',
  writable: true,
  archived: false,
  negative: false,
  budgetPeriod: 'daily',
  now: NONE,
  ...over,
});
const edit = (kind: AdsEditKind, from: AdsEdit['from'], to: AdsEdit['to']): AdsEdit => ({
  kind,
  id: 'row',
  from,
  to,
  text: isAdsAddition(kind) ? 'garden hose' : null,
});

/** An edit of each kind, and the value its row has now, with which it can be sent. */
function good(kind: AdsEditKind): { edit: AdsEdit; now: AdsEditPlace['now'] } {
  switch (kind) {
    case 'campaign_state':
    case 'target_state':
      return { edit: edit(kind, word('enabled'), word('paused')), now: word('enabled') };
    case 'keyword_add':
      return { edit: edit(kind, NONE, { pence: 50, word: 'exact' }), now: NONE };
    case 'negative_add':
      return { edit: edit(kind, NONE, word('exact')), now: NONE };
    default:
      return { edit: edit(kind, money(500), money(600)), now: money(500) };
  }
}
const problemOf = (kind: AdsEditKind, over: Partial<AdsEditPlace> = {}) => {
  const { edit: asked, now } = good(kind);
  return adsEditProblem(asked, place({ now, ...over }));
};
/** The problem of a new amount, on a row that has another one now. */
const amount = (kind: AdsEditKind, pence: number, over: Partial<AdsEditPlace> = {}) =>
  adsEditProblem(
    edit(kind, money(500_000_001), { pence, word: kind === 'keyword_add' ? 'exact' : null }),
    place({ now: money(500_000_001), ...over }),
  );

describe('why an edit cannot be sent (AD-2)', () => {
  it('[AD-2] an edit of every kind can be sent when nothing is in its way', () => {
    for (const kind of KINDS) expect([kind, problemOf(kind)]).toEqual([kind, null]);
  });

  it('[AD-2] a row that is not there or is archived is not found, one that may only be read is read-only', () => {
    for (const kind of KINDS) {
      expect(adsEditProblem(good(kind).edit, undefined)).toBe('not_found');
      expect(problemOf(kind, { archived: true })).toBe('not_found');
      expect(problemOf(kind, { writable: false })).toBe('read_only');
    }
  });

  it('[AD-2] of several problems the first in the fixed order is named, for every mix of them', () => {
    // A bid: 1 is below the least bid, 50 is fine.
    for (let mix = 0; mix < 64; mix += 1) {
      const [readOnly, archived, unsupported, outOfRange, noChange, changed] = [
        1, 2, 4, 8, 16, 32,
      ].map((bit) => (mix & bit) !== 0);
      const to = outOfRange ? 1 : 50;
      const now = noChange ? to : 40;
      const asked = edit('target_bid', money(changed ? 39 : now), money(to));
      const about = place({
        writable: !readOnly,
        archived: archived ?? false,
        product: unsupported ? 'sponsored_brands' : 'sponsored_products',
        now: money(now),
      });
      const first = readOnly
        ? 'read_only'
        : archived
          ? 'not_found'
          : unsupported
            ? 'not_supported'
            : outOfRange
              ? 'out_of_range'
              : noChange
                ? 'no_change'
                : changed
                  ? 'changed_at_amazon'
                  : null;
      expect([mix, adsEditProblem(asked, about)]).toEqual([mix, first]);
    }
  });

  it('[AD-2] a value that is there already is no change, another one than was seen has changed at Amazon', () => {
    const bid = edit('target_bid', money(50), money(60));
    expect(adsEditProblem(bid, place({ now: money(60) }))).toBe('no_change');
    expect(adsEditProblem(bid, place({ now: money(55) }))).toBe('changed_at_amazon');
    // It had a bid of its own, and uses the ad group's now; and the other way round.
    expect(adsEditProblem(bid, place({ now: money(null) }))).toBe('changed_at_amazon');
    const first = edit('target_bid', money(null), money(60));
    expect(adsEditProblem(first, place({ now: money(null) }))).toBeNull();
    expect(adsEditProblem(first, place({ now: money(50) }))).toBe('changed_at_amazon');

    const pause = edit('campaign_state', word('enabled'), word('paused'));
    expect(adsEditProblem(pause, place({ now: word('paused') }))).toBe('no_change');
    const resume = edit('campaign_state', word('paused'), word('enabled'));
    expect(adsEditProblem(resume, place({ now: word('enabled') }))).toBe('no_change');
  });

  it('[AD-2] an addition has no value before it, so none is compared', () => {
    for (const kind of ['keyword_add', 'negative_add'] as const) {
      expect(problemOf(kind, { now: good(kind).edit.to })).toBeNull();
      expect(problemOf(kind, { now: money(999) })).toBeNull();
    }
  });
});

describe("Amazon's UK limits (AD-2)", () => {
  it('[AD-2] a bid is £0.02 to £1,000.00, both included', () => {
    for (const kind of ['ad_group_bid', 'target_bid', 'keyword_add'] as const) {
      // The budget's period has no say in it.
      for (const budgetPeriod of ['daily', 'lifetime', null] as const) {
        const bid = (pence: number) => amount(kind, pence, { budgetPeriod });
        expect([0, 1, 2, 3].map(bid)).toEqual(['out_of_range', 'out_of_range', null, null]);
        expect([99_999, 100_000, 100_001].map(bid)).toEqual([null, null, 'out_of_range']);
      }
    }
  });

  it('[AD-2] a daily budget is £1.00 to £1,000,000.00, both included', () => {
    const budget = (pence: number) => amount('campaign_budget', pence);
    expect([0, 99, 100, 101].map(budget)).toEqual(['out_of_range', 'out_of_range', null, null]);
    expect([99_999_999, 100_000_000, 100_000_001].map(budget)).toEqual([
      null,
      null,
      'out_of_range',
    ]);
  });

  it('[AD-2] a lifetime budget is £100.00 to £20,000,000.00, both included', () => {
    const budget = (pence: number) =>
      amount('campaign_budget', pence, { budgetPeriod: 'lifetime' });
    expect([100, 9_999, 10_000, 10_001].map(budget)).toEqual([
      'out_of_range',
      'out_of_range',
      null,
      null,
    ]);
    expect([1_999_999_999, 2_000_000_000, 2_000_000_001].map(budget)).toEqual([
      null,
      null,
      'out_of_range',
    ]);
  });

  it('[AD-2] a keyword without a bid of its own has nothing to be out of range', () => {
    expect(
      adsEditProblem(edit('keyword_add', NONE, { pence: null, word: 'broad' }), place()),
    ).toBeNull();
  });

  it('[AD-2] property: an amount is out of range only outside its two limits', () => {
    const next = prng(1902);
    const cases = [
      ['target_bid', 'daily', 2, 100_000],
      ['campaign_budget', 'daily', 100, 100_000_000],
      ['campaign_budget', 'lifetime', 10_000, 2_000_000_000],
    ] as const;
    for (const [kind, budgetPeriod, min, max] of cases) {
      for (let i = 0; i < 1_000; i += 1) {
        // Half of them near the lower limit, the rest up to twice the upper one.
        const pence = next(2) === 0 ? next(min * 2) : next(max * 2);
        if (pence === 500_000_001) continue;
        expect([pence, amount(kind, pence, { budgetPeriod })]).toEqual([
          pence,
          pence < min || pence > max ? 'out_of_range' : null,
        ]);
      }
    }
  });
});

describe('what can be changed where (AD-2)', () => {
  it("[AD-2] Sponsored Brands and Display take a campaign's state and budget, and nothing else", () => {
    for (const product of ['sponsored_brands', 'sponsored_display'] as const) {
      const taken = KINDS.filter((kind) => problemOf(kind, { product }) === null);
      expect(taken).toEqual(['campaign_state', 'campaign_budget']);
      const refused = KINDS.filter((kind) => problemOf(kind, { product }) === 'not_supported');
      expect(refused).toEqual(KINDS.slice(2));
    }
  });

  it('[AD-2] a budget whose period is not known cannot be changed, a state can', () => {
    expect(problemOf('campaign_budget', { budgetPeriod: null })).toBe('not_supported');
    expect(problemOf('campaign_state', { budgetPeriod: null })).toBeNull();
  });

  it('[AD-2] an automatic campaign takes no keyword, but negatives and bids', () => {
    const taken = KINDS.filter((kind) => problemOf(kind, { targeting: 'auto' }) === null);
    expect(taken).toEqual(KINDS.filter((kind) => kind !== 'keyword_add'));
    expect(problemOf('keyword_add', { targeting: 'auto' })).toBe('not_supported');
  });

  it('[AD-2] a negative has no bid and cannot be paused', () => {
    expect(problemOf('target_state', { negative: true })).toBe('not_supported');
    expect(problemOf('target_bid', { negative: true })).toBe('not_supported');
  });

  it('[AD-2] only a new keyword and a new negative are additions', () => {
    expect(KINDS.filter(isAdsAddition)).toEqual(['keyword_add', 'negative_add']);
  });
});

describe('more than double (AD-2)', () => {
  it('[AD-2] is strictly more than twice what it was', () => {
    expect(adsMoreThanDouble(50, 99)).toBe(false);
    expect(adsMoreThanDouble(50, 100)).toBe(false);
    expect(adsMoreThanDouble(50, 101)).toBe(true);
    expect(adsMoreThanDouble(50, 10)).toBe(false);
  });

  it('[AD-2] anything is more than double nothing, but 0 is not', () => {
    expect(adsMoreThanDouble(0, 1)).toBe(true);
    expect(adsMoreThanDouble(0, 0)).toBe(false);
  });

  it('[AD-2] is never so when one of the two is not known', () => {
    for (const [before, after] of [
      [null, 100_000],
      [50, null],
      [0, null],
      [null, null],
    ] as const) {
      expect(adsMoreThanDouble(before, after)).toBe(false);
    }
  });

  it('[AD-2] property: twice the amount never asks, one penny more always does', () => {
    const next = prng(2);
    for (let i = 0; i < 1_000; i += 1) {
      const before = next(1_000_000_000);
      expect([before, adsMoreThanDouble(before, before * 2)]).toEqual([before, false]);
      expect([before, adsMoreThanDouble(before, before * 2 + 1)]).toEqual([before, true]);
    }
  });
});

/** The same words, typed another way: other case, more spaces, a tab. */
function retyped(next: (max: number) => number, words: readonly string[]): string {
  const gap = () => [' ', '  ', '\t', ' \n '][next(4)] ?? ' ';
  const typed = words.map((w) => (next(2) === 0 ? w.toUpperCase() : w));
  return `${next(2) === 0 ? '' : gap()}${typed.join(gap())}${next(2) === 0 ? '' : gap()}`;
}
/** Few and short, so that one is often part of another: `hose` in `hoses`. */
const WORDS = ['hose', 'hoses', 'garden', 'den', 'a', '30m'] as const;
const someWords = (next: (max: number) => number, most: number) =>
  Array.from({ length: 1 + next(most) }, () => WORDS[next(WORDS.length)] ?? 'a');

describe('the same keyword (AD-2)', () => {
  it('[AD-2] ignores case, repeated spaces and spaces around it, and nothing else', () => {
    expect(adsKeywordKey('  Garden \t HOSE\n30m ')).toBe('garden hose 30m');
    expect(adsKeywordKey('garden hose')).not.toBe(adsKeywordKey('gardenhose'));
    expect(adsKeywordKey('garden hose')).not.toBe(adsKeywordKey('hose garden'));
    expect(adsKeywordKey('garden-hose')).not.toBe(adsKeywordKey('garden hose'));
  });

  it('[AD-2] property: however the words are typed the key is the same, and its own key', () => {
    const next = prng(80);
    for (let i = 0; i < 1_000; i += 1) {
      const words = someWords(next, 6);
      const key = adsKeywordKey(retyped(next, words));
      expect(key).toBe(words.join(' '));
      expect(adsKeywordKey(key)).toBe(key);
    }
  });
});

describe('the negative keyword finder (AD-4)', () => {
  it('[AD-4] a negative phrase has at most 4 words, however they are spaced', () => {
    expect(adsPhraseAllowed('hose')).toBe(true);
    expect(adsPhraseAllowed('green garden hose 30m')).toBe(true);
    expect(adsPhraseAllowed('  green   garden hose  30m ')).toBe(true);
    expect(adsPhraseAllowed('long green garden hose 30m')).toBe(false);
  });

  it('[AD-4] a term of more than 80 characters or 10 words cannot be a keyword', () => {
    expect(adsTermAllowed('x'.repeat(80))).toBe(true);
    expect(adsTermAllowed('x'.repeat(81))).toBe(false);
    const words = (n: number) => Array.from({ length: n }, () => 'a').join(' ');
    expect(adsTermAllowed(words(10))).toBe(true);
    expect(adsTermAllowed(words(11))).toBe(false);
  });

  it('[AD-4] an ASIN is no keyword, words that only look like one are', () => {
    for (const asin of ['B0EXAMPLE1', 'b0example1', ' b0example1 ']) {
      expect(adsTermAllowed(asin)).toBe(false);
    }
    for (const term of ['b0example', 'b0example12', 'b0example1 hose', 'xb0example1', 'b0 hose']) {
      expect(adsTermAllowed(term)).toBe(true);
    }
  });

  it('[AD-4] an exact negative covers only the whole term', () => {
    const exact = [{ text: 'Garden  Hose', matchType: 'exact' }] as const;
    expect(adsCoveredBy('garden hose', exact)).toBe(true);
    expect(adsCoveredBy(' GARDEN hose ', exact)).toBe(true);
    expect(adsCoveredBy('garden hose 30m', exact)).toBe(false);
    expect(adsCoveredBy('garden', exact)).toBe(false);
  });

  it('[AD-4] a phrase negative covers its words in order, on whole words only', () => {
    const phrase = [{ text: 'Garden  Hose', matchType: 'phrase' }] as const;
    for (const term of [
      'garden hose',
      'garden hose 30m',
      'green garden hose',
      'a GARDEN  hose b',
    ]) {
      expect([term, adsCoveredBy(term, phrase)]).toEqual([term, true]);
    }
    for (const term of ['garden hoses', 'mygarden hose', 'hose garden', 'garden green hose']) {
      expect([term, adsCoveredBy(term, phrase)]).toEqual([term, false]);
    }
  });

  it('[AD-4] a broad negative, or one without a match type, covers nothing', () => {
    for (const matchType of ['broad', null] as const) {
      expect(adsCoveredBy('garden hose', [{ text: 'garden hose', matchType }])).toBe(false);
    }
  });

  it('[AD-4] one negative that covers it is enough, and none is not', () => {
    const others = [
      { text: 'hose', matchType: 'broad' },
      { text: 'sprinkler', matchType: 'phrase' },
    ] as const;
    expect(adsCoveredBy('garden hose', [])).toBe(false);
    expect(adsCoveredBy('garden hose', others)).toBe(false);
    expect(adsCoveredBy('garden hose', [...others, { text: 'hose', matchType: 'phrase' }])).toBe(
      true,
    );
  });

  it('[AD-4] property: covers as a comparison word by word does', () => {
    const next = prng(4);
    let covered = 0;
    for (let i = 0; i < 3_000; i += 1) {
      const term = someWords(next, 5);
      const negative = someWords(next, 3);
      const phrase = term.some((_, at) => negative.every((w, n) => term[at + n] === w));
      const exact = phrase && term.length === negative.length;
      const [typed, text] = [retyped(next, term), retyped(next, negative)];
      expect([typed, text, adsCoveredBy(typed, [{ text, matchType: 'phrase' }])]).toEqual([
        typed,
        text,
        phrase,
      ]);
      expect([typed, text, adsCoveredBy(typed, [{ text, matchType: 'exact' }])]).toEqual([
        typed,
        text,
        exact,
      ]);
      covered += Number(phrase);
    }
    // Both answers came up often enough to mean something.
    expect(covered).toBeGreaterThan(300);
    expect(covered).toBeLessThan(2_700);
  });
});
