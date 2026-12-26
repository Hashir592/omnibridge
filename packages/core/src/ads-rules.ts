import { ADS_LIMITS } from './ads-edits.ts';
import type { AdsSums } from './ads.ts';
import { addDays } from './recurrence.ts';
import { formatLondonDateTime, londonDate, londonInstant } from './time.ts';
import type { DayRange } from './vat-periods.ts';

/** Advertising rules (T-1903: AD-3, ADR-116 15). Money is pence, a percentage basis points. */

export type AdsRuleMetric =
  'spend' | 'sales' | 'orders' | 'clicks' | 'impressions' | 'acos' | 'roas' | 'cpc';

export interface AdsRuleCondition {
  metric: AdsRuleMetric;
  is: 'above' | 'below' | 'at_least' | 'at_most';
  /** In the metric's unit: pence, a count, basis points for `acos`, hundredths for `roas`. */
  value: number;
}

export type AdsRuleAction =
  | { kind: 'bid_down' | 'bid_up'; percentBp: number }
  | { kind: 'pause' }
  | { kind: 'set_budget'; amountPence: number }
  | { kind: 'add_negative_exact' };

export type AdsRuleSchedule =
  /** Every day at this `HH:MM`, on the London clock. */
  | { kind: 'daily'; time: string }
  /** 1 is Monday. */
  | { kind: 'budget_days'; days: number[] };

export interface AdsRuleCaps {
  /** The most one run may move a bid or a budget. */
  maxChangeBp: number;
  minBidPence: number;
  maxBidPence: number;
}

export type AdsRuleMove =
  /** `capped`: a cap or a limit made it another value than the action asks for. */
  { pence: number; capped: boolean } | { state: 'paused' } | { skipped: 'no_change' | 'at_limit' };

/** Each metric as a fraction, so that nothing is rounded before it is compared. */
const FRACTIONS: Record<AdsRuleMetric, (s: AdsSums) => [top: bigint, bottom: bigint]> = {
  spend: (s) => [s.spend, 1n],
  sales: (s) => [s.sales, 1n],
  orders: (s) => [BigInt(s.orders), 1n],
  clicks: (s) => [BigInt(s.clicks), 1n],
  impressions: (s) => [BigInt(s.impressions), 1n],
  acos: (s) => [s.spend * 10_000n, s.sales],
  roas: (s) => [s.sales * 100n, s.spend],
  cpc: (s) => [s.spend, BigInt(s.clicks)],
};

function isMet({ metric, is, value }: AdsRuleCondition, sums: AdsSums): boolean {
  const [top, bottom] = FRACTIONS[metric](sums);
  if (bottom <= 0n) return false;
  const over = top - BigInt(value) * bottom;
  switch (is) {
    case 'above':
      return over > 0n;
    case 'below':
      return over < 0n;
    case 'at_least':
      return over >= 0n;
    case 'at_most':
      return over <= 0n;
  }
}

/** All conditions must be met. None at all match nothing: a rule never takes everything. */
export const adsRuleMatches = (conditions: readonly AdsRuleCondition[], sums: AdsSums): boolean =>
  conditions.length > 0 && conditions.every((condition) => isMet(condition, sums));

/** Rounded down, so a move by it never passes the percentage. */
const share = (pence: number, bp: number) => Number((BigInt(pence) * BigInt(bp)) / 10_000n);

/** From `now` toward `wanted`, as far as the cap and the limits allow. */
function toward(
  wanted: number,
  now: number,
  down: boolean,
  { bp, min, max }: { bp: number; min: number; max: number },
): AdsRuleMove {
  if (down ? now <= min : now >= max) return { skipped: 'at_limit' };
  const most = share(now, bp);
  const pence = down ? Math.max(wanted, now - most, min) : Math.min(wanted, now + most, max);
  // It began outside the limits on the other side, and one step does not bring it inside.
  if (pence < min || pence > max) return { skipped: 'at_limit' };
  return pence === now ? { skipped: 'no_change' } : { pence, capped: pence !== wanted };
}

/** What the action makes of a bid, a budget or a state as it is now. */
export function adsRuleMove(
  action: Exclude<AdsRuleAction, { kind: 'add_negative_exact' }>,
  caps: AdsRuleCaps,
  now: { pence: number | null; state: 'enabled' | 'paused' | 'archived' },
): AdsRuleMove {
  if (now.state === 'archived') return { skipped: 'no_change' };
  if (action.kind === 'pause') {
    return now.state === 'enabled' ? { state: 'paused' } : { skipped: 'no_change' };
  }
  const { pence } = now;
  if (pence === null) return { skipped: 'no_change' };
  if (action.kind === 'set_budget') {
    if (action.amountPence === pence) return { skipped: 'no_change' };
    return toward(action.amountPence, pence, action.amountPence < pence, {
      bp: caps.maxChangeBp,
      min: ADS_LIMITS.daily_budget_min_pence,
      max: ADS_LIMITS.daily_budget_max_pence,
    });
  }
  const down = action.kind === 'bid_down';
  const change = share(pence, action.percentBp);
  return toward(down ? pence - change : pence + change, pence, down, {
    bp: caps.maxChangeBp,
    min: Math.max(caps.minBidPence, ADS_LIMITS.bid_min_pence),
    max: Math.min(caps.maxBidPence, ADS_LIMITS.bid_max_pence),
  });
}

/** Of what several rules want for one item: pause wins, then the first in the list. */
export function adsRuleWinner<T extends { position: number; wants: 'pause' | 'other' }>(
  wants: readonly T[],
): T | undefined {
  const pauses = wants.filter((w) => w.wants === 'pause');
  return (pauses.length > 0 ? pauses : [...wants]).sort((a, b) => a.position - b.position)[0];
}

/** `londonInstant`, but a time the spring change skips is the first moment after the gap. */
function runAt(day: string, time: string): Date {
  const at = londonInstant(day, time);
  const exists = formatLondonDateTime(at).endsWith(time);
  // The clock skips a whole hour, so that moment is where the hour would have begun.
  return exists ? at : londonInstant(day, `${time.slice(0, 2)}:00`);
}

/** The first run strictly after this moment. */
export function adsRuleNextRun(schedule: AdsRuleSchedule, after: Date): Date {
  const time = schedule.kind === 'daily' ? schedule.time : '00:00';
  const today = londonDate(after);
  const run = runAt(today, time);
  return run > after ? run : runAt(addDays(today, 1), time);
}

/** Whether the rule's own budget holds on this London day; on the others the usual one does. */
export function adsBudgetDay(
  schedule: Extract<AdsRuleSchedule, { kind: 'budget_days' }>,
  day: string,
): boolean {
  // Sunday is 0 in JavaScript and 7 here.
  return schedule.days.includes(new Date(`${day}T00:00:00Z`).getUTCDay() || 7);
}

/** The days a rule adds up, the last one included. */
export const adsRuleRange = (lookbackDays: number, lastDay: string): DayRange => ({
  from: addDays(lastDay, 1 - lookbackDays),
  to: lastDay,
});
