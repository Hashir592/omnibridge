/** Advertising: what the screens say and check without the server (T-0333). */
import { addDays, formatUkDate, todayLondon } from '../../lib/dates.ts';
import { formatInt, formatPence, formatWhen } from '../../lib/format.ts';
import { PAGE_SIZES, type PageSize } from '../../lib/paging.ts';
import { RANGE_MAX_DAYS } from '../sales-profit-rules.ts';
import type {
  AdProduct,
  AdsCampaignDraft,
  AdsChange,
  AdsEdit,
  AdsEditProblem,
  AdsFreshness,
  AdsMatchType,
  AdsRule,
  AdsRuleCondition,
  AdsRuleFields,
  AdsRuleRun,
  AdsRuleRunItem,
  AdsSort,
  AdsState,
} from './api.ts';

/** Amazon's UK limits in pence: ADS_LIMITS of the contract, which the SPA cannot import (ADR-004). */
export const LIMITS = { bid: [2, 100_000], budget: [100, 100_000_000] } as const;

const DASH = '-';

// ---- The address -------------------------------------------------------------------------------

export const SECTIONS = [
  'campaigns',
  'terms',
  'products',
  'negatives',
  'rules',
  'changes',
] as const;
export type Section = (typeof SECTIONS)[number];
export const PARTS = ['ad-groups', 'targets', 'terms', 'products', 'negatives', 'changes'] as const;
export type Part = (typeof PARTS)[number];
export const PERIOD_DAYS = [7, 14, 30, 60, 90] as const;
const SORTS: readonly AdsSort[] = [
  'spend',
  'sales',
  'orders',
  'clicks',
  'impressions',
  'acos',
  'name',
];

export interface AdsSearch {
  section?: Section;
  /** One campaign opened. */
  campaign?: string;
  /** What of that campaign is shown. */
  part?: Part;
  days?: (typeof PERIOD_DAYS)[number];
  from?: string;
  to?: string;
  compare?: 'last_year';
  profile?: string;
  type?: AdProduct;
  state?: AdsState;
  q?: string;
  sort?: AdsSort;
  order?: 'asc';
  page?: number;
  size?: PageSize;
  /** A run of a rule, opened from the run log. */
  run?: string;
  /** A new campaign that is being made: the address finds it again after a reload. */
  draft?: string;
}

const oneOf = <T>(v: unknown, of: readonly T[]): T | undefined => of.find((x) => x === v);
const text = (v: unknown, max: number) =>
  typeof v === 'string' && v.trim() !== '' && v.length <= max ? v : undefined;
const day = (v: unknown) =>
  typeof v === 'string' && /^\d{4}-\d\d-\d\d$/.test(v) && !Number.isNaN(Date.parse(v))
    ? v
    : undefined;

/** Reads the address; anything unknown in it is dropped. */
export function adsSearch(s: Record<string, unknown>): AdsSearch {
  const page = Number(s.page);
  const from = day(s.from);
  const to = day(s.to);
  const all = {
    section: oneOf(s.section, SECTIONS),
    campaign: text(s.campaign, 60),
    part: oneOf(s.part, PARTS),
    days: oneOf(Number(s.days), PERIOD_DAYS),
    ...(from && to ? { from, to } : {}),
    compare: oneOf(s.compare, ['last_year'] as const),
    profile: text(s.profile, 60),
    type: oneOf(s.type, ['sponsored_products', 'sponsored_brands', 'sponsored_display'] as const),
    state: oneOf(s.state, ['enabled', 'paused', 'archived'] as const),
    q: text(s.q, 100),
    sort: oneOf(s.sort, SORTS),
    order: oneOf(s.order, ['asc'] as const),
    page: Number.isInteger(page) && page > 1 && page <= 100_000 ? page : undefined,
    size: oneOf(Number(s.size), PAGE_SIZES),
    run: text(s.run, 60),
    draft: text(s.draft, 60),
  };
  return Object.fromEntries(Object.entries(all).filter(([, v]) => v !== undefined));
}

/** Why a custom period cannot be asked for, or null. */
export function rangeProblem(s: AdsSearch): string | null {
  if (!s.from || !s.to) return null;
  if (s.to < s.from) return 'The last day is before the first.';
  if ((Date.parse(s.to) - Date.parse(s.from)) / 86_400_000 >= RANGE_MAX_DAYS)
    return 'Choose at most two years.';
  return null;
}

/** The period of the address as the routes ask for it: whole days up to yesterday. */
export function rangeQuery(s: AdsSearch, companyId: string | undefined, today = todayLondon()) {
  const to = s.from && s.to ? s.to : addDays(today, -1);
  const from = s.from && s.to ? s.from : addDays(today, -(s.days ?? 30));
  return {
    from,
    to,
    compare: s.compare ?? ('previous' as const),
    ...(companyId ? { company_id: companyId } : {}),
    ...(s.profile ? { profile_id: s.profile } : {}),
  };
}

// ---- Figures -----------------------------------------------------------------------------------

/** Every ratio that cannot be worked out is a dash, never 0 or infinity (AD-1). */
export const share = (bp: number | null): string =>
  bp === null ? DASH : `${(bp / 100).toFixed(bp < 1000 ? 2 : 1)}%`;
export const roas = (hundredths: number | null): string =>
  hundredths === null ? DASH : (hundredths / 100).toFixed(2);
export const money = (pence: number | null): string => (pence === null ? DASH : formatPence(pence));

/** The change against the other period, or null when there is nothing to compare with. */
export function change(now: number | null, before: number | null): string | null {
  if (now === null || before === null || before === 0) return null;
  const p = ((now - before) / before) * 100;
  return `${p > 0 ? '+' : p < 0 ? '−' : ''}${Math.abs(p).toFixed(1)}%`;
}

export const HOW: Record<string, string> = {
  spend: 'What Amazon charged for clicks, without VAT, from Amazon’s advert reports.',
  sales: 'Sales Amazon credits to a click on an advert, on the day of the click.',
  acos: 'Advertising cost of sales: spend divided by sales.',
  roas: 'Return on ad spend: sales divided by spend.',
  ctr: 'Clicks divided by the times the adverts were shown.',
  cpc: 'Spend divided by clicks.',
};

/** AD-5 and Amazon's Ads licence: one line on when the figures were read and how far they go. */
export function freshnessText(f: AdsFreshness, now = new Date()): string {
  if (f.last_read_at === null || f.to === null) return 'Nothing read yet';
  const read = f.history === 'none' ? 'Uploaded' : 'Last read';
  return `${read} ${formatWhen(f.last_read_at, now)}, up to ${formatUkDate(f.to)}`;
}

export interface FreshNote {
  tone: 'plain' | 'warning';
  text: string;
}
/** What else there is to say about how final and how complete the figures are. */
export function freshnessNotes(f: AdsFreshness, range?: { from: string; to: string }): FreshNote[] {
  const notes: FreshNote[] = [];
  if (f.late)
    notes.push({
      tone: 'warning',
      text: 'The newest day is late: Amazon has not sent its report yet, so the last days are missing.',
    });
  if (f.provisional_from !== null && (!range || range.to >= f.provisional_from))
    notes.push({
      tone: 'plain',
      text: `Provisional from ${formatUkDate(f.provisional_from)}: Amazon still corrects those days.`,
    });
  if (f.history === 'reading' && f.from !== null)
    notes.push({
      tone: range && range.from < f.from ? 'warning' : 'plain',
      text: `Older days are still coming in. Figures start on ${formatUkDate(f.from)} so far.`,
    });
  else if (f.from !== null && range && range.from < f.from)
    notes.push({ tone: 'warning', text: `There are no figures before ${formatUkDate(f.from)}.` });
  return notes;
}

// ---- Names -------------------------------------------------------------------------------------

export const PRODUCT: Record<AdProduct, string> = {
  sponsored_products: 'Sponsored Products',
  sponsored_brands: 'Sponsored Brands',
  sponsored_display: 'Sponsored Display',
};
export const STATE: Record<AdsState, string> = {
  enabled: 'On',
  paused: 'Paused',
  archived: 'Archived',
};
export const MATCH: Record<AdsMatchType, string> = {
  exact: 'Exact',
  phrase: 'Phrase',
  broad: 'Broad',
};
const AUTO: Record<string, string> = {
  close_match: 'Close match',
  loose_match: 'Loose match',
  substitutes: 'Substitutes',
  complements: 'Complements',
};
/** A target as a person reads it: Amazon's group codes get their name in the console. */
export const targetText = (t: { kind: string; text: string }): string =>
  t.kind === 'auto' ? (AUTO[t.text] ?? t.text.replaceAll('_', ' ')) : t.text;

export const BID_STRATEGY: Record<string, string> = {
  down_only: 'Dynamic bids, down only',
  up_and_down: 'Dynamic bids, up and down',
  fixed: 'Fixed bids',
  rule_based: 'Rule-based bidding',
};

// ---- Edits -------------------------------------------------------------------------------------

export const PROBLEM: Record<AdsEditProblem, string> = {
  not_found: 'It is no longer there, or it is archived.',
  out_of_range: 'Amazon UK does not allow this amount for this campaign.',
  not_supported: 'Amazon allows only the budget and on or paused to be changed here.',
  read_only: 'This Ads profile can only be read, so nothing can be changed.',
  already_there: 'It is there already.',
  no_change: 'It has this value already.',
  changed_at_amazon:
    'Somebody changed it at Amazon first, so nothing was overwritten. Look at the new value and try again.',
  refused_by_amazon: 'Amazon refused it. Nothing changed.',
  not_confirmed:
    'Amazon never confirmed it, and it was not found there. Check it at Amazon before you try again.',
  rule_stopped:
    'The rule was switched off, changed or deleted first, or it waited too long. Nothing was sent.',
};

/** The parts of a new campaign, in the order they are made. */
export const DRAFT_PART: Record<AdsCampaignDraft['step'], string> = {
  campaign: 'The campaign',
  ad_group: 'The ad group',
  products: 'The products',
  keywords: 'The bids and keywords',
  negatives: 'The negatives',
  switch_on: 'Switching it on',
};
/** Why a new campaign stopped. */
export const draftProblem = (p: AdsEditProblem): string =>
  p === 'refused_by_amazon'
    ? 'Amazon refused this part. If it stops here again, look at the campaign in the Amazon Ads console.'
    : PROBLEM[p];
/** Why Resume did not work, from the server's code. */
export const resumeFailed = (code: string | undefined): string =>
  code === 'edit_refused'
    ? 'This Ads profile can only be read now, so the campaign cannot go on. Check the connection of Amazon Ads.'
    : code === 'conflict'
      ? 'Somebody resumed it already.'
      : 'It could not go on. Try again in a few minutes.';

export const CHANGE_KIND: Record<AdsChange['kind'], string> = {
  campaign_state: 'Campaign on or paused',
  campaign_budget: 'Budget',
  ad_group_bid: 'Default bid',
  target_state: 'Keyword on or paused',
  target_bid: 'Bid',
  keyword_add: 'Keyword added',
  negative_add: 'Negative added',
  campaign_create: 'Campaign made',
};
export const CHANGE_STATE = {
  waiting: { label: 'Waiting', tone: 'neutral' },
  sending: { label: 'Being sent', tone: 'neutral' },
  done: { label: 'Done', tone: 'success' },
  failed: { label: 'Not done', tone: 'danger' },
} as const;

/** A value of a change: money in pounds, a state or match type in words, nothing as a dash. */
export function valueText(v: number | string | null): string {
  if (v === null) return DASH;
  if (typeof v === 'number') return formatPence(v);
  const names: Partial<Record<string, string>> = { ...STATE, ...MATCH };
  return names[v] ?? v;
}

/** Pounds as typed, inside Amazon's limits, as pence; or what is wrong with it. */
export function amount(
  typed: string,
  [low, high]: readonly [number, number],
): { pence: number; error?: undefined } | { pence?: undefined; error: string } {
  const m = /^\s*£?\s*(\d{1,3}(?:,\d{3})+|\d{1,8})(?:\.(\d{1,2}))?\s*$/.exec(typed);
  if (!m) return { error: 'Enter an amount in pounds, like 1.20' };
  const pence =
    Number((m[1] ?? '').replaceAll(',', '')) * 100 + Number((m[2] ?? '').padEnd(2, '0'));
  if (pence < low) return { error: `At least ${formatPence(low)}` };
  if (pence > high) return { error: `At most ${formatPence(high)}` };
  return { pence };
}
export const pounds = (pence: number): string => (pence / 100).toFixed(2);

const words = (t: string) => t.trim().split(/\s+/).length;
/** Amazon's rules for a keyword; a negative phrase has at most 4 words. */
export function keywordProblem(t: string, negativePhrase = false): string | null {
  const k = t.trim();
  if (k === '') return 'Enter a keyword.';
  if (k.length > 80) return `“${k.slice(0, 30)}…” is over 80 characters.`;
  if (words(k) > 10) return `“${k}” has more than 10 words.`;
  if (negativePhrase && words(k) > 4)
    return `“${k}” has more than 4 words, so it can only be an exact negative.`;
  return null;
}
/** One keyword per line, the same one once. */
export function keywordLines(typed: string): string[] {
  const seen = new Set<string>();
  return typed
    .split(/\r?\n/)
    .map((l) => l.trim().replace(/\s+/g, ' '))
    .filter((l) => l !== '' && !seen.has(l.toLowerCase()) && !!seen.add(l.toLowerCase()));
}

export type { AdsEdit };

// ---- Rules -------------------------------------------------------------------------------------

type Metric = AdsRuleCondition['metric'];
export const METRIC: Record<Metric, string> = {
  spend: 'Spend',
  sales: 'Sales',
  orders: 'Orders',
  clicks: 'Clicks',
  impressions: 'Impressions',
  acos: 'ACOS',
  roas: 'ROAS',
  cpc: 'Cost per click',
};
export const IS: Record<AdsRuleCondition['is'], string> = {
  above: 'above',
  below: 'below',
  at_least: 'at least',
  at_most: 'at most',
};
export const unitOf = (m: Metric): 'money' | 'percent' | 'ratio' | 'count' =>
  m === 'spend' || m === 'sales' || m === 'cpc'
    ? 'money'
    : m === 'acos'
      ? 'percent'
      : m === 'roas'
        ? 'ratio'
        : 'count';

const trim = (n: number) => String(Number(n.toFixed(2)));
export const percentText = (bp: number): string => `${trim(bp / 100)}%`;
function conditionValue(c: AdsRuleCondition): string {
  const unit = unitOf(c.metric);
  if (unit === 'money') return formatPence(c.value);
  if (unit === 'percent') return percentText(c.value);
  return unit === 'ratio' ? (c.value / 100).toFixed(2) : formatInt(c.value);
}
/** A condition as the audit log keeps it, "acos above 4000", in words: "ACOS above 40%". */
export function auditedCondition(text: string): string {
  const [metric, is, value] = text.split(' ');
  if (!metric || !is || !Object.hasOwn(METRIC, metric) || !Object.hasOwn(IS, is)) return text;
  if (!value || !/^\d+$/.test(value)) return text;
  const c = { metric, is, value: Number(value) } as AdsRuleCondition;
  return `${METRIC[c.metric]} ${IS[c.is]} ${conditionValue(c)}`;
}
/** What the user types for a condition, to the contract's whole number; null when it is not one. */
export function conditionNumber(m: Metric, typed: string): number | null {
  const t = typed.trim().replace(/^£|%$/g, '').replaceAll(',', '');
  if (!/^\d{1,7}(\.\d{1,2})?$/.test(t)) return null;
  if (unitOf(m) === 'count') return t.includes('.') ? null : Number(t);
  return Math.round(Number(t) * 100);
}
export const conditionTyped = (c: AdsRuleCondition): string =>
  unitOf(c.metric) === 'count' ? String(c.value) : trim(c.value / 100);

const DAYS = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];
export const dayName = (n: number): string => DAYS[n - 1] ?? '';
const list = (xs: string[]) =>
  xs.length < 2 ? (xs[0] ?? '') : `${xs.slice(0, -1).join(', ')} and ${xs.at(-1) ?? ''}`;

const THING: Record<AdsRule['applies_to'], string> = {
  campaigns: 'campaign',
  ad_groups: 'ad group',
  targets: 'keyword or target',
};

type Said = Omit<AdsRuleFields, 'name'>;
/** A rule as one plain sentence (AD-3). */
export function ruleSentence(r: Said, campaignNames: string[] = []): string {
  const where =
    r.campaign_ids === null
      ? 'in every campaign'
      : campaignNames.length > 0 && campaignNames.length <= 2
        ? `in ${list(campaignNames)}`
        : `in ${String(r.campaign_ids.length)} campaign${r.campaign_ids.length === 1 ? '' : 's'}`;
  const inside = r.applies_to === 'campaigns' ? where.replace(/^in /, 'for ') : where;
  const { action: a, schedule: s } = r;
  if (s.kind === 'budget_days') {
    const budget = a.kind === 'set_budget' ? formatPence(a.amount_pence) : '';
    return `On ${list([...s.days].sort().map(dayName))}, set the daily budget to ${budget} ${inside}. On the other days the usual budget comes back.`;
  }
  const thing = a.kind === 'add_negative_exact' ? 'search term' : THING[r.applies_to];
  const when = list(
    r.conditions.map((c) => {
      const name = METRIC[c.metric];
      const lower = c.metric === 'acos' || c.metric === 'roas' ? name : name.toLowerCase();
      const plural = ['sales', 'orders', 'clicks', 'impressions'].includes(c.metric);
      return `${lower} ${plural ? 'are' : 'is'} ${IS[c.is]} ${conditionValue(c)}`;
    }),
  );
  const does = {
    bid_down: () => `lower its bid by ${a.kind === 'bid_down' ? percentText(a.percent_bp) : ''}`,
    bid_up: () => `raise its bid by ${a.kind === 'bid_up' ? percentText(a.percent_bp) : ''}`,
    pause: () => 'pause it',
    set_budget: () =>
      `set its daily budget to ${a.kind === 'set_budget' ? formatPence(a.amount_pence) : ''}`,
    add_negative_exact: () => 'add it as an exact negative',
  }[a.kind]();
  return `Every day at ${s.time}, for each ${thing} ${where}: when ${when} over the last ${String(r.lookback_days)} day${r.lookback_days === 1 ? '' : 's'}, ${does}.`;
}

/** The limits a rule keeps to, as a second line; null when it moves no money. */
export function ruleLimits(r: Said): string | null {
  if (r.action.kind === 'bid_down' || r.action.kind === 'bid_up')
    return `One run moves a bid by at most ${percentText(r.max_change_bp)}, and never outside ${formatPence(r.min_bid_pence)} to ${formatPence(r.max_bid_pence)}.`;
  if (r.action.kind === 'set_budget' && r.schedule.kind === 'daily')
    return `One run moves a budget by at most ${percentText(r.max_change_bp)}.`;
  return null;
}

/** Why the switch cannot be used, or null (AD-3: only after a dry run of this version). */
export function switchBlocked(r: Pick<AdsRule, 'on' | 'dry_run'>, isAdmin: boolean): string | null {
  if (!isAdmin) return 'Only an admin can switch a rule.';
  if (r.on || r.dry_run) return null;
  return 'Do a dry run first. Every change to a rule needs a new one.';
}

/** Why a change to a rule was refused, from the server's code, with what to do. */
export function ruleRefused(code: string | undefined, making = false): string {
  switch (code) {
    case 'version_conflict':
      return 'Somebody else changed this rule. Look at the new version and do it again.';
    case 'conflict':
      return making
        ? 'This Ads profile has as many rules as it can have. Delete one first.'
        : 'Somebody else changed the list of rules. Look at it again and repeat it.';
    case 'dry_run_needed':
      return 'This version of the rule needs a finished dry run first.';
    case 'edit_refused':
      return 'This Ads profile can only be read now, so its rules cannot run. Check the connection of Amazon Ads.';
    case 'not_found':
      return 'The rule, or a campaign it names, is no longer there. Look at the list again.';
    case 'forbidden':
      return 'Only an admin can change rules.';
    default:
      return 'Try again in a few minutes.';
  }
}

/** A run that takes longer than this is lost, so the screen stops waiting for it. */
const RUN_LOST_MS = 3_600_000;
export const stillRunning = (r: Pick<AdsRuleRun, 'state' | 'started_at'>, now = Date.now()) =>
  r.state === 'running' && now - Date.parse(r.started_at) < RUN_LOST_MS;

export const STOPPED: Record<NonNullable<AdsRuleRun['stopped']>, string> = {
  old_data: 'Stopped: the figures were too old. Nothing was changed.',
  missing_data: 'Stopped: some days of figures were missing. Nothing was changed.',
  too_many_changes: 'Stopped: it wanted more changes than the settings allow. Nothing was changed.',
  paused: 'Stopped: the kill switch of the Ads account is on. Nothing was changed.',
  rule_changed: 'Stopped: the rule was changed while it ran. Nothing was changed.',
  failed: 'Stopped by a fault. Nothing was changed. Try again in a few minutes.',
};
export const SKIPPED: Record<NonNullable<AdsRuleRunItem['skipped']>, string> = {
  changed_recently: 'Left alone: a rule changed it in the last days',
  changed_by_somebody: 'Left alone: a person changed it since the figures',
  other_rule: 'Left alone: another rule comes first',
  no_change: 'Left alone: it has this value already',
  at_limit: 'Left alone: it is at the lowest or highest bid',
};
export const ITEM_ACTION: Record<AdsRuleRunItem['action'], string> = {
  bid: 'Bid',
  pause: 'Pause',
  budget: 'Daily budget',
  negative: 'Exact negative',
};

/** What a run came to, in one line. */
export function runText(r: AdsRuleRun): string {
  if (r.state === 'running') return 'Working it out…';
  if (r.stopped) return STOPPED[r.stopped];
  const n = r.changes;
  const what = `${formatInt(n)} change${n === 1 ? '' : 's'}`;
  return `${r.dry ? `Would make ${n === 0 ? 'no changes' : what}` : n === 0 ? 'No changes' : what}, ${formatInt(r.items_checked)} looked at`;
}

// ---- Uploaded reports --------------------------------------------------------------------------

interface CsvError {
  line: number;
  code: string;
  column: string | null;
}
/** What is wrong with an uploaded report, and what to do about it. */
export function csvErrorText(e: CsvError, more = 0): string {
  const col = e.column ? ` “${e.column}”` : '';
  const line =
    more > 0
      ? `Line ${formatInt(e.line)} and ${formatInt(more)} more:`
      : `Line ${formatInt(e.line)}:`;
  switch (e.code) {
    case 'csv_invalid':
      return 'The CSV is damaged or has invalid characters. Download a fresh CSV from the Ads console.';
    case 'rows_missing':
      return 'The report contains no data rows. Choose a date range with activity and download it again.';
    case 'column_repeated':
      return `The column${col} appears more than once. Remove the duplicate column and check the file again.`;
    case 'row_broken':
      return `${line} the number of columns differs from the header. Check for missing cells or extra commas.`;
    case 'required':
      return `${line} the required cell${col ? ` in${col}` : ''} is empty. Enter the missing value and check the file again.`;
    case 'too_long':
      return `${line} the text${col ? ` in${col}` : ''} is too long. Shorten it and check the file again.`;
    case 'column_missing':
      return `The column${col} is missing.`;
    case 'other_report':
      return 'This file is another report than the one you chose. Choose the right one under Report, then check the file again.';
    case 'report_unknown':
      return 'The columns fit none of the four reports. In the Ads console, download a campaign, targeting, search term or advertised product report.';
    case 'not_daily':
      return 'The file has no date for each row, so it is a summary. In the Ads console, set the time unit to Daily and download the report again.';
    case 'date_in_future':
      return `${line} the date is after today. If the day and the month changed places, download the report again and do not save it in a spreadsheet first.`;
    case 'not_gbp':
      return `${line} the money${col ? ` in${col}` : ''} is not in pounds. Only figures in GBP count here: choose your UK account in the Ads console and download the report again.`;
    case 'currency_missing':
      return `${line} nothing says that the money${col ? ` in${col}` : ''} is in pounds. Download the report again with its Currency column.`;
    default:
      return `${line} the value${col ? ` in${col}` : ''} cannot be read.`;
  }
}

/** The errors as lines to read: what is wrong with the whole file is said once, not per row. */
export function csvErrorLines(errors: readonly CsvError[]): string[] {
  const whole = (e: CsvError) => e.code === 'not_gbp' || e.code === 'currency_missing';
  const same = (a: CsvError, b: CsvError) => a.code === b.code && a.column === b.column;
  return errors
    .filter((e, i) => !whole(e) || errors.findIndex((x) => same(x, e)) === i)
    .map((e) => csvErrorText(e, whole(e) ? errors.filter((x) => same(x, e)).length - 1 : 0));
}
