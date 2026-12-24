import { byUrgency, forecastSku, type SkuForecast, type TenantContext } from '@omnibridge/core';
import { sql, type Kysely } from 'kysely';
import type { MainDb } from './schema.ts';
import { withTenantTransaction } from './tenant.ts';

const DAY_MS = 24 * 60 * 60 * 1000;

/** One plain Master SKU's forecast, with what it is worked out from. */
export interface ForecastRow extends SkuForecast {
  skuId: string;
  title: string;
  /** Negative when oversold. */
  available: number;
  leadDays: number | null;
  safetyDays: number | null;
  targetCoverDays: number | null;
}

/**
 * M20 Forecasting (T-2002: FC-1, FC-2, ADR-115 9). Demand is read from the stock log: what each
 * order line took from the shared stock, in component units (CAT-3), on every channel. So Amazon's
 * own shelf is not in it (INV-9), and like the stock it is the same for every member (ARCHITECTURE
 * 6.1): the log is not cut to the companies a user sees.
 */
export class ForecastRepository {
  readonly #db: Kysely<MainDb>;
  readonly #now: () => Date;

  constructor(db: Kysely<MainDb>, options: { now?: () => Date } = {}) {
    this.#db = db;
    this.#now = options.now ?? (() => new Date());
  }

  /** Every active plain SKU, or those a search finds, the most urgent first. */
  list(ctx: TenantContext, filter: { q?: string | undefined } = {}): Promise<ForecastRow[]> {
    const now = this.#now();
    const since = (days: number) => new Date(now.getTime() - days * DAY_MS);
    const like = `%${(filter.q ?? '').replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
    return withTenantTransaction(this.#db, ctx, async (trx) => {
      const { rows } = await sql<{
        id: string;
        sku: string;
        title: string;
        created_at: Date;
        available: string;
        lead_time_days: string;
        safety_days: string;
        target_cover_days: string;
        sold_7: string;
        sold_30: string;
        sold_90: string;
      }>`
        WITH line AS (
          -- What a line took in the end: a cancelled or moved one took nothing, a dispatch only
          -- turns reserved into gone. A refund is a movement of its own and stays a sale. It counts
          -- on the day it was sold. Below 0 is the rest of a line sold before the window.
          SELECT m.master_sku_id, min(m.created_at) AS sold_at,
                 greatest(0, sum(m.reserved_change - m.on_hand_change)) AS units
            FROM app.stock_movements m
           WHERE m.workspace_id = ${ctx.workspaceId}::uuid AND m.created_at > ${since(90)}
             AND m.created_at <= ${now} AND m.source_kind IN ('order_line', 'remap')
           GROUP BY m.master_sku_id, coalesce(m.order_line_id, m.source_id)),
        sold AS (
          SELECT master_sku_id, sum(units) AS d90,
                 sum(units) FILTER (WHERE sold_at > ${since(30)}) AS d30,
                 sum(units) FILTER (WHERE sold_at > ${since(7)}) AS d7
            FROM line GROUP BY master_sku_id)
        SELECT s.id, s.sku, s.title, s.created_at, s.lead_time_days, s.safety_days,
               s.target_cover_days,
               coalesce(lv.on_hand, 0) - coalesce(lv.reserved, 0) AS available,
               coalesce(sold.d7, 0) AS sold_7, coalesce(sold.d30, 0) AS sold_30,
               coalesce(sold.d90, 0) AS sold_90
          FROM app.master_skus s
          LEFT JOIN app.stock_levels lv
            ON lv.workspace_id = s.workspace_id AND lv.master_sku_id = s.id
          LEFT JOIN sold ON sold.master_sku_id = s.id
         WHERE s.workspace_id = ${ctx.workspaceId}::uuid AND s.active
           AND s.bundle_component_id IS NULL
           AND (s.sku ILIKE ${like} OR s.title ILIKE ${like})`.execute(trx);
      return rows
        .map((r): ForecastRow => {
          const [lead, safety, target] = [
            Number(r.lead_time_days),
            Number(r.safety_days),
            Number(r.target_cover_days),
          ];
          // The catalogue keeps 0 for "not set". One of the two alone is a setting (ADR-115 9).
          const unset = lead + safety === 0;
          const given = {
            available: Number(r.available),
            leadDays: unset ? null : lead,
            safetyDays: unset ? null : safety,
            targetCoverDays: target === 0 ? null : target,
          };
          const forecast = forecastSku({
            sku: r.sku,
            sold7: Number(r.sold_7),
            sold30: Number(r.sold_30),
            sold90: Number(r.sold_90),
            ageDays: Math.max(0, Math.ceil((now.getTime() - r.created_at.getTime()) / DAY_MS)),
            ...given,
          });
          return { skuId: r.id, title: r.title, ...given, ...forecast };
        })
        .sort(byUrgency);
    });
  }
}
