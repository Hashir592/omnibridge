/**
 * MSW mock of the T-1802 routes (Amazon health, feedback, review requests) for the T-0327 screens.
 * It follows packages/contract/src/routes/amazon-health.ts: the tab must be ticked, writes need an
 * admin, and only permitted companies' accounts are answered. Synthetic data only.
 */
import { HttpResponse, http } from 'msw/http';
import type {
  AmazonFeedback,
  AmazonFeedbackSummary,
  AmazonHealthBand,
  AmazonHealthCard,
  AmazonMetric,
  AmazonMetricKey,
  AmazonThresholds,
  ReviewRequestAccount,
  ReviewRequests,
} from '../auth/api.ts';
import { addDays, todayLondon } from '../lib/dates.ts';
import { channelAccounts, orders } from './data.ts';
import { uid } from './ids.ts';
import { DAY, HOUR, ago, rng } from './random.ts';
import { currentSession } from './session.ts';
import type { Tab } from './types.ts';

const DEFAULTS: AmazonThresholds = {
  order_defect_rate: { at_risk: 0.8, critical: 1 },
  late_shipment_rate: { at_risk: 3.2, critical: 4 },
  cancel_rate: { at_risk: 2, critical: 2.5 },
  valid_tracking_rate: { at_risk: 96, critical: 95 },
  policy_violations: { at_risk: 1, critical: 5 },
};
let thresholds = structuredClone(DEFAULTS);

const problem = (status: number, code: string, errors?: Array<{ path: string; message: string }>) =>
  HttpResponse.json({ code, ...(errors ? { errors } : {}) }, { status });

/** The Amazon accounts this user may see on this tab, in one company or Combined. */
function accountsFor(tab: Tab, companyId: string | null) {
  const s = currentSession();
  if (!s.tabs.includes(tab)) return null;
  const allowed = new Set(s.companies.map((c) => c.id));
  return channelAccounts.filter(
    (a) =>
      a.channel === 'amazon' &&
      allowed.has(a.companyId) &&
      (!companyId || a.companyId === companyId),
  );
}

const VALUES: Record<string, Record<AmazonMetricKey, number | null>> = {
  ca_1: {
    order_defect_rate: 0.38,
    late_shipment_rate: 1.9,
    cancel_rate: 0.6,
    valid_tracking_rate: 98.4,
    policy_violations: 0,
  },
  ca_3: {
    order_defect_rate: 0.71,
    late_shipment_rate: 3.6,
    cancel_rate: null,
    valid_tracking_rate: 93.8,
    policy_violations: 1,
  },
};
// HLT-7: the server gives an Estimate for late shipments only (PS-047).
const RECOVERY: Partial<Record<AmazonMetricKey, { leaving: number; inDays: number }>> = {
  late_shipment_rate: { leaving: 3, inDays: 2 },
};
const DAYS: Record<AmazonMetricKey, number | null> = {
  order_defect_rate: 60,
  late_shipment_rate: 30,
  cancel_rate: 7,
  valid_tracking_rate: 30,
  policy_violations: null,
};

function metric(accountId: string, key: AmazonMetricKey): AmazonMetric {
  const value = VALUES[accountId]?.[key] ?? null;
  const t = thresholds[key];
  const past = (limit: number) =>
    value !== null && (key === 'valid_tracking_rate' ? value < limit : value >= limit);
  const band: AmazonHealthBand | null =
    value === null ? null : past(t.critical) ? 'critical' : past(t.at_risk) ? 'at_risk' : 'good';
  const today = todayLondon();
  const days = DAYS[key];
  const r = RECOVERY[key];
  return {
    key,
    unit: key === 'policy_violations' ? 'count' : 'percent',
    value,
    period: days === null ? null : { from: addDays(today, -days), to: addDays(today, -1) },
    band,
    thresholds: t,
    recovery:
      r && (band === 'at_risk' || band === 'critical')
        ? { leaving: r.leaving, on: addDays(today, r.inDays) }
        : null,
  };
}

const GOOD = [
  'Arrived the next day and very well packed.',
  'Exactly as described, thank you.',
  'Lovely quality, will order again.',
];
const COMMENTS: Record<number, string[]> = {
  5: GOOD,
  4: ['Good product, delivery took a little longer than expected.'],
  3: ['Fine, but smaller than the photo suggests.'],
  2: ['Box was damaged and one jar was chipped.'],
  1: [
    'Two of the six jars were broken when the parcel arrived, and the box had clearly been dropped. I asked for a replacement on Monday and am still waiting. The jars that did survive are fine, but I bought these as a set for a gift and it was not ready in time.',
  ],
};

let feedbackRows: AmazonFeedback[] | undefined;
/**
 * Made once, over 12 months: 214 ratings for the first account, and 12 of 1 to 3 stars for the
 * second, which is all Amazon's report documents (PS-046).
 */
function allFeedback(): AmazonFeedback[] {
  feedbackRows ??= [
    { id: 'ca_1', count: 214, seed: 71 },
    { id: 'ca_3', count: 12, seed: 72 },
  ]
    .flatMap(({ id, count, seed }) => {
      const r = rng(seed);
      const a = channelAccounts.find((x) => x.id === id);
      const own = orders.filter((o) => o.channelAccountId === id);
      return Array.from({ length: count }, (_, i): AmazonFeedback => {
        const stars =
          i === 1 && id === 'ca_3'
            ? 1
            : i === 3
              ? 2
              : i === 5
                ? 3
                : id === 'ca_3' || r.chance(0.05)
                  ? r.int(1, 3)
                  : r.int(4, 5);
        const daysAgo = Math.floor(Math.pow(i / count, 1.1) * 360) + 1;
        const o = daysAgo < 20 ? own[i % Math.max(own.length, 1)] : undefined;
        return {
          id: uid(`amazon_feedback_${id}_${String(i)}`),
          channel_account_id: id,
          company_id: a?.companyId ?? '',
          stars,
          left_on: addDays(todayLondon(), -daysAgo),
          comment: i % 9 === 4 ? null : r.pick(COMMENTS[stars] ?? GOOD),
          comment_removed: i === 4,
          order_ref:
            o?.ref ??
            `20${String(r.int(1, 6))}-${String(r.int(1_000_000, 9_999_999))}-${String(r.int(1_000_000, 9_999_999))}`,
          order_id: o?.id ?? null,
        };
      });
    })
    .sort((x, y) => y.left_on.localeCompare(x.left_on));
  return feedbackRows;
}

const ratingOf = (stars: number) =>
  stars >= 4 ? 'positive' : stars === 3 ? 'neutral' : 'negative';

function summary(accountId: string): AmazonFeedbackSummary {
  const mine = allFeedback().filter((f) => f.channel_account_id === accountId);
  const known = mine.some((f) => f.stars >= 4);
  const total = mine.reduce((n, f) => n + f.stars, 0);
  return {
    average_12m: !known ? null : Math.round((total / mine.length) * 10) / 10,
    count_12m: mine.length,
    periods: (
      [
        ['30d', 30],
        ['90d', 90],
        ['12m', 365],
      ] as const
    ).map(([period, days]) => {
      const from = addDays(todayLondon(), -days);
      const inside = mine.filter((f) => f.left_on >= from);
      const count = (k: string) => inside.filter((f) => ratingOf(f.stars) === k).length;
      return {
        period,
        positive: known ? count('positive') : null,
        neutral: count('neutral'),
        negative: count('negative'),
      };
    }),
    recent: mine.slice(0, 5),
    updated_at: ago(7 * HOUR),
  };
}

const settings = new Map<string, Pick<ReviewRequestAccount, 'enabled' | 'excluded_skus'>>([
  ['ca_1', { enabled: true, excluded_skus: ['JAR-GLASS-1L', 'GIFT-CARD-A6'] }],
  ['ca_3', { enabled: false, excluded_skus: [] }],
]);

const reviewAccount = (a: { id: string; companyId: string }): ReviewRequestAccount => ({
  channel_account_id: a.id,
  company_id: a.companyId,
  ...(settings.get(a.id) ?? { enabled: false, excluded_skus: [] }),
  last_30_days:
    a.id === 'ca_1'
      ? { sent: 612, not_eligible: 41, error: 2 }
      : { sent: 0, not_eligible: 0, error: 0 },
});

function recentRequests(ids: Set<string>): ReviewRequests['recent'] {
  if (!ids.has('ca_1')) return [];
  return orders
    .filter((o) => o.channelAccountId === 'ca_1' && o.status === 'delivered')
    .slice(0, 12)
    .map((o, i) => ({
      channel_account_id: 'ca_1',
      order_id: o.id,
      order_ref: o.ref,
      result:
        i === 3 ? ('not_eligible' as const) : i === 6 ? ('error' as const) : ('sent' as const),
      at: ago((i < 8 ? 0.2 : 1.2) * DAY + i * 60_000),
    }));
}

const query = (request: Request) => new URL(request.url).searchParams;

export const amazonHealthHandlers = [
  http.get('*/api/account-health/amazon', ({ request }) => {
    const accounts = accountsFor('account-health', query(request).get('company_id'));
    if (!accounts) return problem(403, 'forbidden');
    return HttpResponse.json({
      accounts: accounts.map((a): AmazonHealthCard => ({
        channel_account_id: a.id,
        company_id: a.companyId,
        account_status: 'normal',
        rating: a.id === 'ca_1' ? 'good' : 'at_risk',
        metrics: (Object.keys(DEFAULTS) as AmazonMetricKey[]).map((k) => metric(a.id, k)),
        updated_at: ago(a.id === 'ca_1' ? 3 * HOUR : 29 * HOUR),
        report_failed_at: a.id === 'ca_1' ? null : ago(5 * HOUR),
        feedback: summary(a.id),
      })),
    });
  }),
  http.get('*/api/account-health/amazon/thresholds', () =>
    accountsFor('account-health', null)
      ? HttpResponse.json({ thresholds, defaults: DEFAULTS })
      : problem(403, 'forbidden'),
  ),
  http.put('*/api/account-health/amazon/thresholds', async ({ request }) => {
    if (!accountsFor('account-health', null) || !currentSession().user.isAdmin)
      return problem(403, 'forbidden');
    const body = (await request.json()) as AmazonThresholds;
    const wrong = (Object.keys(DEFAULTS) as AmazonMetricKey[]).filter((k) =>
      k === 'valid_tracking_rate'
        ? body[k].at_risk < body[k].critical
        : body[k].at_risk > body[k].critical,
    );
    if (wrong.length > 0)
      return problem(
        400,
        'validation_failed',
        wrong.map((k) => ({ path: `${k}.at_risk`, message: 'at_risk is past critical' })),
      );
    thresholds = body;
    return HttpResponse.json(body);
  }),
  http.post('*/api/customer-service/amazon/feedback/:id/clear-text', ({ params }) => {
    const accounts = accountsFor('customer-service', null);
    if (!accounts || !currentSession().user.isAdmin) return problem(403, 'forbidden');
    const rows = allFeedback();
    const i = rows.findIndex(
      (f) => f.id === params.id && accounts.some((a) => a.id === f.channel_account_id),
    );
    const row = rows[i];
    if (!row) return problem(404, 'not_found');
    rows[i] = { ...row, comment: null, comment_removed: true };
    return HttpResponse.json(rows[i]);
  }),
  http.get('*/api/customer-service/amazon/feedback', ({ request }) => {
    const p = query(request);
    const accounts = accountsFor('customer-service', p.get('company_id'));
    if (!accounts) return problem(403, 'forbidden');
    const ids = new Set(accounts.map((a) => a.id));
    const all = allFeedback().filter(
      (f) =>
        ids.has(f.channel_account_id) &&
        (!p.get('channel_account_id') || f.channel_account_id === p.get('channel_account_id')) &&
        (!p.get('rating') || ratingOf(f.stars) === p.get('rating')),
    );
    const limit = Number(p.get('limit') ?? 50);
    const page = Math.max(1, Number(p.get('page') ?? 1));
    return HttpResponse.json({
      items: all.slice((page - 1) * limit, page * limit),
      page,
      limit,
      total: all.length,
      totalCapped: false,
    });
  }),
  http.get('*/api/customer-service/amazon/review-requests', ({ request }) => {
    const accounts = accountsFor('customer-service', query(request).get('company_id'));
    if (!accounts) return problem(403, 'forbidden');
    return HttpResponse.json({
      accounts: accounts.map(reviewAccount),
      recent: recentRequests(new Set(accounts.map((a) => a.id))),
    });
  }),
  http.put(
    '*/api/customer-service/amazon/review-requests/:accountId',
    async ({ params, request }) => {
      const accounts = accountsFor('customer-service', null);
      if (!accounts || !currentSession().user.isAdmin) return problem(403, 'forbidden');
      const a = accounts.find((x) => x.id === params.accountId);
      if (!a) return problem(404, 'not_found');
      settings.set(a.id, (await request.json()) as { enabled: boolean; excluded_skus: string[] });
      return HttpResponse.json(reviewAccount(a));
    },
  ),
];
