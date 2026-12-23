/** The words and sums of the Amazon health screen (HLT-1, HLT-6, HLT-7). Pure, so tests read them. */
import type {
  AmazonFeedback,
  AmazonFeedbackSummary,
  AmazonMetric,
  AmazonMetricKey,
  AmazonThresholds,
  FeedbackRating,
} from '../../auth/api.ts';
import { formatUkDate } from '../../lib/dates.ts';
import { formatInt } from '../../lib/format.ts';

type Unit = AmazonMetric['unit'];

/** In the order the server sends them. `below`: bad under its thresholds, not from them up. */
export const METRICS: ReadonlyArray<{
  key: AmazonMetricKey;
  label: string;
  unit: Unit;
  below?: true;
}> = [
  { key: 'order_defect_rate', label: 'Order Defect Rate', unit: 'percent' },
  { key: 'late_shipment_rate', label: 'Late Shipment Rate', unit: 'percent' },
  { key: 'cancel_rate', label: 'Pre-fulfilment Cancel Rate', unit: 'percent' },
  { key: 'valid_tracking_rate', label: 'Valid Tracking Rate', unit: 'percent', below: true },
  { key: 'policy_violations', label: 'Policy violations', unit: 'count' },
];

const isBelow = (key: AmazonMetricKey) => key === 'valid_tracking_rate';
export const metricLabel = (key: AmazonMetricKey): string =>
  METRICS.find((m) => m.key === key)?.label ?? key;

export const metricValue = (n: number, unit: Unit): string =>
  unit === 'count' ? formatInt(n) : `${String(Math.round(n * 100) / 100)}%`;

/** "At risk from 3%" and "Critical from 4%", or one line when both are the same figure. */
export function thresholdText(m: Pick<AmazonMetric, 'key' | 'unit' | 'thresholds'>): {
  main: string;
  sub?: string;
} {
  const word = isBelow(m.key) ? 'below' : 'from';
  const { at_risk, critical } = m.thresholds;
  const red = `Critical ${word} ${metricValue(critical, m.unit)}`;
  return at_risk === critical
    ? { main: red }
    : { main: `At risk ${word} ${metricValue(at_risk, m.unit)}`, sub: red };
}

/**
 * Where the figure and its two thresholds sit on a short scale, in percent of its width. The scale
 * runs half as far past the critical figure as it does before it; a figure beyond it stops at the end.
 */
export function rangeOf(m: Pick<AmazonMetric, 'key' | 'value' | 'thresholds'>) {
  const { at_risk, critical } = m.thresholds;
  const max = isBelow(m.key) ? 100 : Math.max(critical * 1.5, 0.01);
  const min = isBelow(m.key) ? Math.max(0, critical - Math.max(100 - critical, 1)) : 0;
  const at = (n: number) => Math.min(100, Math.max(0, ((n - min) / (max - min)) * 100));
  return {
    atRisk: at(at_risk),
    critical: at(critical),
    value: m.value === null ? null : at(m.value),
  };
}

/** Amazon's own windows, and what is counted against each rate (C5 wording). */
const RECOVERY: Partial<
  Record<AmazonMetricKey, { days: number; one: string; many: string; if: string }>
> = {
  order_defect_rate: {
    days: 60,
    one: 'order with a defect',
    many: 'orders with a defect',
    if: 'With no new defects',
  },
  late_shipment_rate: {
    days: 30,
    one: 'late shipment',
    many: 'late shipments',
    if: 'With no new late shipments',
  },
  cancel_rate: {
    days: 7,
    one: 'cancelled order',
    many: 'cancelled orders',
    if: 'With no new cancellations',
  },
  valid_tracking_rate: {
    days: 30,
    one: 'shipment without valid tracking',
    many: 'shipments without valid tracking',
    if: 'With valid tracking on every new shipment',
  },
};

/** HLT-7, worded as in C5; undefined when there is nothing to estimate. */
export function recoveryText(m: AmazonMetric): string | undefined {
  const w = RECOVERY[m.key];
  if (!m.recovery || !w) return undefined;
  const { leaving, on } = m.recovery;
  const day = formatUkDate(on);
  const goal = metricValue(m.thresholds.at_risk, m.unit);
  const ends = isBelow(m.key) ? `reaches ${goal}` : `falls under ${goal}`;
  const leave =
    leaving === 0
      ? ''
      : `${formatInt(leaving)} ${leaving === 1 ? `${w.one} leaves` : `${w.many} leave`} the ${String(w.days)}-day window by ${day}. `;
  return `${leave}${w.if}, ${metricLabel(m.key)} ${ends} on ${day}.`;
}

/** HLT-5: "Updated 3 h ago". */
export function dataAge(iso: string, now = Date.now()): string {
  const mins = Math.max(1, Math.round((now - Date.parse(iso)) / 60_000));
  if (mins < 60) return `Updated ${String(mins)} min ago`;
  const h = Math.round(mins / 60);
  return h < 48 ? `Updated ${String(h)} h ago` : `Updated ${String(Math.round(h / 24))} days ago`;
}

/** What stands in for a comment: the buyer left only stars, or asked for erasure (DEL-4). */
export const noComment = (f: Pick<AmazonFeedback, 'comment_removed'>): string =>
  f.comment_removed ? 'Comment removed' : 'No comment';

export const ratingOf = (stars: number): FeedbackRating =>
  stars >= 4 ? 'positive' : stars === 3 ? 'neutral' : 'negative';

export const PERIOD: Record<AmazonFeedbackSummary['periods'][number]['period'], string> = {
  '30d': '30 days',
  '90d': '90 days',
  '12m': '12 months',
};

/** A share worked out from the counts. A few in many never reads 0%, nor nearly all 100%. */
export function share(n: number, total: number): string | undefined {
  if (total === 0) return undefined;
  const p = (n / total) * 100;
  if (n > 0 && p < 1) return '<1%';
  if (n < total && p > 99) return '>99%';
  return `${String(Math.round(p))}%`;
}

/* ---------- thresholds form ---------- */

export type ThresholdSide = 'at_risk' | 'critical';
export type ThresholdDraft = Record<AmazonMetricKey, Record<ThresholdSide, string>>;
/** Keyed as the server names a field: "late_shipment_rate.at_risk". */
export type ThresholdErrors = Partial<Record<string, string>>;

export const draftOf = (t: AmazonThresholds): ThresholdDraft =>
  Object.fromEntries(
    METRICS.map(({ key }) => [
      key,
      { at_risk: String(t[key].at_risk), critical: String(t[key].critical) },
    ]),
  ) as ThresholdDraft;

function parse(text: string, unit: Unit): number | string {
  const t = text.trim().replace(/%$/, '').trim();
  if (unit === 'count')
    return /^\d{1,4}$/.test(t) && Number(t) >= 1 && Number(t) <= 1000
      ? Number(t)
      : 'Enter a whole number from 1 to 1000.';
  return /^\d{1,3}(\.\d{1,2})?$/.test(t) && Number(t) <= 100
    ? Number(t)
    : 'Enter 0 to 100, with at most two decimals.';
}

/** The same rules as the server: a wrong field is named before anything is sent. */
export function readThresholds(draft: ThresholdDraft): {
  value: AmazonThresholds | undefined;
  errors: ThresholdErrors;
} {
  const errors: ThresholdErrors = {};
  const out: Partial<AmazonThresholds> = {};
  for (const { key, unit, below } of METRICS) {
    const atRisk = parse(draft[key].at_risk, unit);
    const critical = parse(draft[key].critical, unit);
    if (typeof atRisk === 'string') errors[`${key}.at_risk`] = atRisk;
    if (typeof critical === 'string') errors[`${key}.critical`] = critical;
    if (typeof atRisk === 'string' || typeof critical === 'string') continue;
    if (below ? atRisk < critical : atRisk > critical)
      errors[`${key}.at_risk`] = below
        ? 'At risk cannot be lower than critical.'
        : 'At risk cannot be higher than critical.';
    else out[key] = { at_risk: atRisk, critical };
  }
  return {
    value: Object.keys(errors).length === 0 ? (out as AmazonThresholds) : undefined,
    errors,
  };
}
