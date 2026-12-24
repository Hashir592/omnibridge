import { randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';
import { pageOffset, pageResult } from '@omnibridge/contract';
import type { forecastRoutes } from '@omnibridge/contract';
import { ApiError, inForecastView, type ForecastView } from '@omnibridge/core';
import type { AuditLog, ForecastRepository, ForecastRow } from '@omnibridge/db';
import type { Handlers } from './contract.ts';
import { csv, type Table } from './finance-reports.ts';

/*
 * M20 Forecasting (T-2002: FC-1, FC-2, ADR-115 9). The stock is the workspace's, so there is no
 * company filter; the job that raises the low-stock notices reads the same list.
 */

export interface ForecastOptions {
  repo: Pick<ForecastRepository, 'list'>;
  audit: Pick<AuditLog, 'record'>;
}

const notFound = () => Promise.reject(new ApiError({ status: 404, code: 'not_found' }));

const row = (r: ForecastRow) => ({
  sku_id: r.skuId,
  sku: r.sku,
  title: r.title,
  available: r.available,
  velocity_7: r.velocity7,
  velocity_30: r.velocity30,
  velocity_90: r.velocity90,
  blended_velocity: r.blendedVelocity,
  days_of_cover: r.daysOfCover,
  lead_time_days: r.leadDays,
  safety_days: r.safetyDays,
  target_cover_days: r.targetCoverDays,
  reorder_point: r.reorderPoint,
  suggested_quantity: r.suggestedOrder,
  urgency: r.urgency,
});

const URGENCY = {
  now: 'Reorder now',
  soon: 'Reorder soon',
  needs_settings: 'Needs lead time and safety days',
  ok: 'OK',
  no_sales: 'No sales',
} as const;

function table(rows: readonly ForecastRow[]): Table {
  const cell = (v: number | null) => (v === null ? '' : String(v));
  return {
    header: [
      'sku',
      'title',
      'available',
      'units_per_day_7_days',
      'units_per_day_30_days',
      'units_per_day_90_days',
      'units_per_day_blended',
      'days_of_cover',
      'lead_time_days',
      'safety_days',
      'reorder_point',
      'target_cover_days',
      'suggested_order',
      'urgency',
    ],
    rows: rows.map((r) => [
      r.sku,
      r.title,
      String(r.available),
      String(r.velocity7),
      String(r.velocity30),
      String(r.velocity90),
      String(r.blendedVelocity),
      cell(r.daysOfCover),
      cell(r.leadDays),
      cell(r.safetyDays),
      cell(r.reorderPoint),
      cell(r.targetCoverDays),
      cell(r.suggestedOrder),
      URGENCY[r.urgency],
    ]),
  };
}

/** Without options every call is off. */
export function forecastHandlers(options?: ForecastOptions): Handlers<typeof forecastRoutes> {
  if (options === undefined) return { listForecast: notFound, exportForecast: notFound };
  const { repo, audit } = options;
  const of = (rows: readonly ForecastRow[], view: ForecastView) =>
    rows.filter((r) => inForecastView(view, r.urgency));

  return {
    listForecast: async ({ tenant, query }) => {
      const all = await repo.list(tenant, { q: query.q });
      const rows = of(all, query.view);
      const offset = pageOffset(query);
      return {
        status: 200,
        body: {
          ...(await pageResult({
            items: rows.slice(offset, offset + query.limit).map(row),
            page: query.page,
            limit: query.limit,
            countUpTo: (n) => Promise.resolve(Math.min(rows.length, n)),
          })),
          counts: {
            now: of(all, 'now').length,
            reorder: of(all, 'reorder').length,
            needs_settings: of(all, 'needs_settings').length,
            all: all.length,
          },
        },
      };
    },
    exportForecast: async ({ tenant, session, request, query }) => {
      const rows = of(await repo.list(tenant, { q: query.q }), query.view);
      const bytes = csv(table(rows));
      await audit.record(tenant, {
        action: 'export.created',
        actor: { kind: 'user', userId: session.userId },
        ip: request.ip,
        entityId: randomUUID(),
        after: { kind: `forecast:${query.view}`, row_count: rows.length },
      });
      return {
        status: 200,
        body: {
          stream: Readable.from([bytes]),
          contentType: 'text/csv; charset=utf-8',
          sizeBytes: bytes.length,
        },
      };
    },
  };
}
