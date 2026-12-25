/** The rule form's text to the body the server takes, with what is wrong with it (AD-3). */
import type { AdsRule, AdsRuleCondition, AdsRuleFields } from './api.ts';
import { amount, conditionNumber, conditionTyped, LIMITS, pounds } from './rules.ts';

type AppliesTo = AdsRuleFields['applies_to'];
export type ActionKind = AdsRuleFields['action']['kind'];

export interface ConditionForm {
  metric: AdsRuleCondition['metric'];
  is: AdsRuleCondition['is'];
  value: string;
}
export interface RuleForm {
  name: string;
  appliesTo: AppliesTo;
  /** Null: every campaign. */
  campaignIds: string[] | null;
  conditions: ConditionForm[];
  lookback: string;
  action: ActionKind;
  percent: string;
  budget: string;
  schedule: 'daily' | 'budget_days';
  time: string;
  days: number[];
  maxChange: string;
  minBid: string;
  maxBid: string;
}

/** What each kind of item can have done to it; the server refuses the rest. */
export const ACTIONS: Record<AppliesTo, ActionKind[]> = {
  targets: ['bid_down', 'bid_up', 'pause'],
  ad_groups: ['bid_down', 'bid_up', 'add_negative_exact'],
  campaigns: ['set_budget', 'pause', 'add_negative_exact'],
};
export const ACTION_LABEL: Record<ActionKind, string> = {
  bid_down: 'Lower the bid',
  bid_up: 'Raise the bid',
  pause: 'Pause it',
  set_budget: 'Set the daily budget',
  add_negative_exact: 'Add search terms as exact negatives',
};
export const APPLIES_LABEL: Record<AppliesTo, string> = {
  targets: 'Keywords and targets',
  ad_groups: 'Ad groups',
  campaigns: 'Campaigns',
};

export const emptyRule = (): RuleForm => ({
  name: '',
  appliesTo: 'targets',
  campaignIds: null,
  conditions: [
    { metric: 'acos', is: 'above', value: '40' },
    { metric: 'clicks', is: 'at_least', value: '20' },
  ],
  lookback: '14',
  action: 'bid_down',
  percent: '15',
  budget: '',
  schedule: 'daily',
  time: '06:00',
  days: [6, 7],
  maxChange: '25',
  minBid: '0.20',
  maxBid: '2.50',
});

export const ruleForm = (r: AdsRule): RuleForm => ({
  name: r.name,
  appliesTo: r.applies_to,
  campaignIds: r.campaign_ids,
  conditions: r.conditions.map((c) => ({ metric: c.metric, is: c.is, value: conditionTyped(c) })),
  lookback: String(r.lookback_days),
  action: r.action.kind,
  percent:
    r.action.kind === 'bid_down' || r.action.kind === 'bid_up'
      ? String(r.action.percent_bp / 100)
      : '15',
  budget: r.action.kind === 'set_budget' ? pounds(r.action.amount_pence) : '',
  schedule: r.schedule.kind,
  time: r.schedule.kind === 'daily' ? r.schedule.time : '06:00',
  days: r.schedule.kind === 'budget_days' ? r.schedule.days : [6, 7],
  maxChange: String(r.max_change_bp / 100),
  minBid: pounds(r.min_bid_pence),
  maxBid: pounds(r.max_bid_pence),
});

export type RuleErrors = Partial<Record<keyof RuleForm, string>>;

const whole = (t: string, low: number, high: number) =>
  /^\d{1,3}$/.test(t.trim()) && Number(t) >= low && Number(t) <= high ? Number(t) : null;
/** 1 to 50 percent, as basis points. */
const percent = (t: string) => {
  const p = t.trim().replace(/%$/, '');
  if (!/^\d{1,2}(\.\d{1,2})?$/.test(p)) return null;
  const bp = Math.round(Number(p) * 100);
  return bp >= 100 && bp <= 5_000 ? bp : null;
};
const PERCENT = 'From 1 to 50 percent';

export function ruleBody(f: RuleForm): { errors: RuleErrors; body: AdsRuleFields } {
  const errors: RuleErrors = {};
  const byDay = f.action === 'set_budget' && f.schedule === 'budget_days';
  const bids = f.action === 'bid_down' || f.action === 'bid_up';
  if (f.name.trim() === '') errors.name = 'Give the rule a name.';
  if (f.campaignIds?.length === 0) errors.campaignIds = 'Choose at least one campaign.';

  const conditions = byDay
    ? []
    : f.conditions.map((c) => ({
        metric: c.metric,
        is: c.is,
        value: conditionNumber(c.metric, c.value) ?? -1,
      }));
  if (!byDay && conditions.length === 0) errors.conditions = 'Add at least one condition.';
  if (conditions.some((c) => c.value < 0))
    errors.conditions = 'Every condition needs a number, for example 40 or 1.50.';

  const lookback = byDay ? 14 : whole(f.lookback, 1, 60);
  if (lookback === null) errors.lookback = 'From 1 to 60 days';
  const by = bids ? percent(f.percent) : 1_000;
  if (by === null) errors.percent = PERCENT;
  const max = byDay || (!bids && f.action !== 'set_budget') ? 2_500 : percent(f.maxChange);
  if (max === null) errors.maxChange = PERCENT;
  const budget = f.action === 'set_budget' ? amount(f.budget, LIMITS.budget) : { pence: 100 };
  if (budget.pence === undefined) errors.budget = budget.error;
  const low = bids ? amount(f.minBid, LIMITS.bid) : { pence: LIMITS.bid[0] };
  const high = bids ? amount(f.maxBid, LIMITS.bid) : { pence: LIMITS.bid[1] };
  if (low.pence === undefined) errors.minBid = low.error;
  if (high.pence === undefined) errors.maxBid = high.error;
  if (low.pence !== undefined && high.pence !== undefined && low.pence > high.pence)
    errors.maxBid = 'Not below the lowest bid';
  if (!byDay && !/^([01]\d|2[0-3]):[0-5]\d$/.test(f.time)) errors.time = 'A time like 06:00';
  if (byDay && (f.days.length === 0 || f.days.length > 6)) errors.days = 'Choose 1 to 6 days.';

  const action: AdsRuleFields['action'] =
    f.action === 'set_budget'
      ? { kind: f.action, amount_pence: budget.pence ?? 0 }
      : f.action === 'bid_down' || f.action === 'bid_up'
        ? { kind: f.action, percent_bp: by ?? 0 }
        : { kind: f.action };
  return {
    errors,
    body: {
      name: f.name.trim(),
      applies_to: f.appliesTo,
      campaign_ids: f.campaignIds,
      conditions,
      lookback_days: lookback ?? 0,
      action,
      schedule: byDay
        ? { kind: 'budget_days', days: [...f.days].sort((a, b) => a - b) }
        : { kind: 'daily', time: f.time },
      max_change_bp: max ?? 0,
      min_bid_pence: low.pence ?? 0,
      max_bid_pence: high.pence ?? 0,
    },
  };
}
