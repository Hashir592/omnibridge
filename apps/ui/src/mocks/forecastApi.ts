/**
 * MSW mock of the T-2002 forecast routes, following packages/contract/src/routes/forecast.ts:
 * the server's order, one count per view, and nulls where a SKU has no lead time and safety days
 * (FC-1, FC-2). Lead time, safety and target days come from the catalogue mock, so setting them on
 * a SKU's page shows here. Synthetic data only.
 */
import { HttpResponse, http } from 'msw/http';
import type { ForecastRow, ForecastView } from '../routes/forecasting-api.ts';
import { catalogueState } from './catalogue.ts';
import { ROWS } from './forecast.ts';
import { currentSession } from './session.ts';

/** Every tenth SKU starts without lead time and safety days, until somebody edits it. */
const startsUnset = new Map(
  ROWS.flatMap((r, i): Array<[string, string | undefined]> => {
    if (i % 10 !== 4) return [];
    return [[r.id, catalogueState().skus.find((s) => s.id === r.id)?.updatedAt]];
  }),
);
/** One SKU has sold more than there is. */
const OVERSOLD = ROWS[2]?.id;

const ORDER: Record<ForecastRow['urgency'], number> = {
  now: 0,
  soon: 1,
  needs_settings: 2,
  ok: 3,
  no_sales: 4,
};

function rows(): ForecastRow[] {
  const { skus } = catalogueState();
  return ROWS.flatMap((r): ForecastRow[] => {
    const sku = skus.find((s) => s.id === r.id);
    if (!sku?.active) return [];
    const { lead_time_days: lead, safety_days: safety, target_cover_days: target } = sku.reorder;
    const unset =
      lead + safety === 0 || (startsUnset.has(r.id) && startsUnset.get(r.id) === sku.updatedAt);
    const available = r.id === OVERSOLD ? -3 : r.available;
    const cover = r.blended > 0 ? Math.max(0, Math.floor(available / r.blended)) : null;
    const spare = cover === null ? 0 : cover - lead - safety;
    return [
      {
        sku_id: r.id,
        sku: sku.sku,
        title: sku.title,
        available,
        velocity_7: r.v7,
        velocity_30: r.v30,
        velocity_90: r.v90,
        blended_velocity: r.blended,
        days_of_cover: cover,
        lead_time_days: unset ? null : lead,
        safety_days: unset ? null : safety,
        target_cover_days: target === 0 ? null : target,
        reorder_point: unset ? null : Math.ceil(r.blended * (lead + safety)),
        suggested_quantity:
          target === 0 ? null : Math.max(0, Math.ceil(r.blended * target - available)),
        urgency:
          cover === null
            ? 'no_sales'
            : unset
              ? 'needs_settings'
              : spare < 0
                ? 'now'
                : spare <= 14
                  ? 'soon'
                  : 'ok',
      },
    ];
  }).sort(
    (a, b) =>
      ORDER[a.urgency] - ORDER[b.urgency] ||
      (a.days_of_cover ?? 0) - (b.days_of_cover ?? 0) ||
      a.sku.localeCompare(b.sku),
  );
}

const inView = (view: ForecastView) => (r: ForecastRow) =>
  view === 'all' ||
  r.urgency === view ||
  (view === 'reorder' && ['now', 'soon'].includes(r.urgency));
const VIEWS: readonly ForecastView[] = ['now', 'reorder', 'needs_settings', 'all'];

function matching(p: URLSearchParams) {
  const q = (p.get('q') ?? '').trim().toLowerCase();
  const found = rows().filter(
    (r) => r.sku.toLowerCase().startsWith(q) || r.title.toLowerCase().includes(q),
  );
  const view = VIEWS.find((v) => v === p.get('view')) ?? 'reorder';
  return { found, items: found.filter(inView(view)) };
}

const allowed = () => currentSession().tabs.includes('forecasting');
const forbidden = () =>
  HttpResponse.json(
    { type: 'about:blank', title: 'Forbidden', status: 403, code: 'forbidden' },
    { status: 403, headers: { 'content-type': 'application/problem+json' } },
  );

export const forecastHandlers = [
  http.get('*/api/forecasting', ({ request }) => {
    if (!allowed()) return forbidden();
    const p = new URL(request.url).searchParams;
    const { found, items } = matching(p);
    const page = Number(p.get('page') ?? 1);
    const limit = Number(p.get('limit') ?? 50);
    const count = (view: ForecastView) => found.filter(inView(view)).length;
    return HttpResponse.json({
      items: items.slice((page - 1) * limit, page * limit),
      page,
      limit,
      total: items.length,
      totalCapped: false,
      counts: {
        now: count('now'),
        reorder: count('reorder'),
        needs_settings: count('needs_settings'),
        all: count('all'),
      },
    });
  }),
  http.get('*/api/forecasting/export', ({ request }) => {
    if (!allowed()) return forbidden();
    const { items } = matching(new URL(request.url).searchParams);
    const text = [
      'SKU,Status,Available,Days of cover,Reorder point,Suggested order',
      ...items.map((r) =>
        [
          r.sku,
          r.urgency,
          r.available,
          r.days_of_cover ?? '',
          r.reorder_point ?? '',
          r.suggested_quantity ?? '',
        ].join(','),
      ),
    ].join('\n');
    return new HttpResponse(`${text}\n`, {
      headers: { 'content-type': 'text/csv; charset=utf-8' },
    });
  }),
];
