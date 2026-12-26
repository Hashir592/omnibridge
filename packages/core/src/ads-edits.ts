/** Edits at Amazon Ads (T-1902: AD-2, AD-4, ADR-116 14). Money is pence. */

/** Amazon's UK limits. */
export const ADS_LIMITS = {
  bid_min_pence: 2,
  bid_max_pence: 100_000,
  daily_budget_min_pence: 100,
  daily_budget_max_pence: 100_000_000,
  lifetime_budget_min_pence: 10_000,
  lifetime_budget_max_pence: 2_000_000_000,
} as const;
/** From this many edits in one request, a confirmation is asked. */
export const ADS_BULK_FROM = 2;

export type AdsEditKind =
  | 'campaign_state'
  | 'campaign_budget'
  | 'ad_group_bid'
  | 'target_state'
  | 'target_bid'
  | 'keyword_add'
  | 'negative_add';

export type AdsEditProblem =
  | 'not_found'
  | 'out_of_range'
  | 'not_supported'
  | 'read_only'
  | 'already_there'
  | 'no_change'
  | 'changed_at_amazon'
  | 'refused_by_amazon'
  | 'not_confirmed'
  /** AD-3: its rule was switched off or changed, or it waited too long to be sent. */
  | 'rule_stopped';

/** One edit, in our own IDs. Which of the values it has follows from its kind. */
export interface AdsEdit {
  kind: AdsEditKind;
  /** The campaign, ad group or target it changes; for an addition, where it goes. */
  id: string;
  /** The value the person or the rule saw. Null: there was none. */
  from: { pence: number | null; word: string | null };
  /** The bid or budget, and the state or match type, that it becomes. */
  to: { pence: number | null; word: string | null };
  /** The text of what is added. */
  text: string | null;
}

/** What an edit is about, as OmniBridge knows it. */
export interface AdsEditPlace {
  product: 'sponsored_products' | 'sponsored_brands' | 'sponsored_display';
  targeting: 'auto' | 'manual' | null;
  /** The profile may be written to: it is Amazon's, picked, connected, and gives the right. */
  writable: boolean;
  /** The row, or anything above it, is archived. */
  archived: boolean;
  negative: boolean;
  budgetPeriod: 'daily' | 'lifetime' | null;
  /** The value the edit changes, now. */
  now: { pence: number | null; word: string | null };
}

const BIDS: readonly AdsEditKind[] = ['ad_group_bid', 'target_bid', 'keyword_add'];

function inRange(edit: AdsEdit, place: AdsEditPlace): boolean {
  const { pence } = edit.to;
  if (pence === null) return true;
  const [min, max] = BIDS.includes(edit.kind)
    ? [ADS_LIMITS.bid_min_pence, ADS_LIMITS.bid_max_pence]
    : place.budgetPeriod === 'lifetime'
      ? [ADS_LIMITS.lifetime_budget_min_pence, ADS_LIMITS.lifetime_budget_max_pence]
      : [ADS_LIMITS.daily_budget_min_pence, ADS_LIMITS.daily_budget_max_pence];
  return pence >= min && pence <= max;
}

/** Sponsored Brands and Display: a campaign's state and budget only. */
function supported({ kind }: AdsEdit, place: AdsEditPlace): boolean {
  if (kind === 'campaign_budget') return place.budgetPeriod !== null;
  if (kind === 'campaign_state') return true;
  if (place.product !== 'sponsored_products') return false;
  if (kind === 'keyword_add') return place.targeting !== 'auto';
  return !place.negative;
}

const same = (a: AdsEdit['to'], b: AdsEdit['to']) => a.pence === b.pence && a.word === b.word;
export const isAdsAddition = (kind: AdsEditKind) =>
  kind === 'keyword_add' || kind === 'negative_add';

/** Why an edit cannot be sent; null when it can. An addition's `already_there` is not looked at. */
export function adsEditProblem(
  edit: AdsEdit,
  place: AdsEditPlace | undefined,
): AdsEditProblem | null {
  if (place === undefined) return 'not_found';
  if (!place.writable) return 'read_only';
  if (place.archived) return 'not_found';
  if (!supported(edit, place)) return 'not_supported';
  if (!inRange(edit, place)) return 'out_of_range';
  if (isAdsAddition(edit.kind)) return null;
  if (same(place.now, edit.to)) return 'no_change';
  return same(place.now, edit.from) ? null : 'changed_at_amazon';
}

/** AD-2: `before` is the bid or budget in use now, an ad group's default for a target without one. */
export const adsMoreThanDouble = (before: number | null, after: number | null): boolean =>
  before !== null && after !== null && after > before * 2;

/** Amazon takes two spellings that differ only in case and spaces for the same keyword. */
export const adsKeywordKey = (text: string): string =>
  text.trim().replace(/\s+/g, ' ').toLowerCase();

const words = (text: string) => adsKeywordKey(text).split(' ');
export const ADS_PHRASE_WORDS = 4;
/** Amazon's own limits for a negative phrase. */
export const adsPhraseAllowed = (term: string): boolean => words(term).length <= ADS_PHRASE_WORDS;
/** Whether a term can be a keyword at all: at most 80 characters and 10 words, and no ASIN. */
export const adsTermAllowed = (term: string): boolean =>
  term.trim().length <= 80 && words(term).length <= 10 && !/^b0[a-z0-9]{8}$/i.test(term.trim());

/** AD-4: whether negatives keep adverts away from a term already. */
export function adsCoveredBy(
  term: string,
  negatives: readonly { text: string; matchType: 'exact' | 'phrase' | 'broad' | null }[],
): boolean {
  const key = adsKeywordKey(term);
  return negatives.some((n) => {
    const text = adsKeywordKey(n.text);
    if (n.matchType === 'exact') return text === key;
    return n.matchType === 'phrase' && ` ${key} `.includes(` ${text} `);
  });
}
