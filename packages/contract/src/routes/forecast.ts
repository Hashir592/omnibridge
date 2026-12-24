import { z } from 'zod';
import { FileDownloadSchema } from '../download.ts';
import { pagedOf, pageQuery } from '../pages.ts';
import { defineRoute } from '../route.ts';

/*
 * M20 Forecasting (T-2002: FC-1 to FC-3, ADR-115 9). Statistical formulas only, per plain Master
 * SKU: a bundle's sales are its component's units. It counts the units that left the shared stock
 * on every channel, so without FBA (INV-9), and like the stock it is the same for every member of
 * the workspace who has the tab. Every figure is an estimate: mark the page so.
 */

const forecastTab = {
  auth: 'session',
  tab: 'forecasting',
  adminOnly: false,
  companyScoped: false,
} as const;

const Units = z.number().int();
const Days = z.number().int().min(0);
/** Units a day to 1 decimal, for display: never calculate with it. */
const PerDay = z.number().min(0);

/**
 * `now`: the cover is below lead time + safety days (FC-2). `soon`: at most 14 days above that.
 * `needs_settings`: it sells, but has no lead time and safety days, so nothing can be said and no
 * notice is raised. `ok`: enough cover. `no_sales`: none in 90 days.
 */
export const ForecastUrgencySchema = z
  .enum(['now', 'soon', 'needs_settings', 'ok', 'no_sales'])
  .meta({ id: 'ForecastUrgency' });

export const ForecastRowSchema = z
  .object({
    sku_id: z.uuid(),
    sku: z.string(),
    title: z.string(),
    /** Negative when oversold. */
    available: Units,
    /** A SKU younger than the window is divided by its own age, at least 7 days. */
    velocity_7: PerDay,
    velocity_30: PerDay,
    velocity_90: PerDay,
    /** 0.5 x 7 days + 0.3 x 30 days + 0.2 x 90 days. */
    blended_velocity: PerDay,
    /** Whole days, rounded down. Null without sales. */
    days_of_cover: Days.nullable(),
    /** Both null: neither is set. They are set on the SKU's catalogue page. */
    lead_time_days: Days.nullable(),
    safety_days: Days.nullable(),
    target_cover_days: Days.nullable(),
    /** Null without lead time and safety days. */
    reorder_point: Units.nullable(),
    /** Null without target cover days. */
    suggested_quantity: Units.nullable(),
    urgency: ForecastUrgencySchema,
  })
  .meta({ id: 'ForecastRow' });

/** `now`; `reorder`: now or soon; `needs_settings`; or every active SKU. */
const ForecastViewSchema = z
  .enum(['now', 'reorder', 'needs_settings', 'all'])
  .meta({ id: 'ForecastView' });

const filter = {
  view: ForecastViewSchema.default('reorder'),
  /** How a SKU starts, or a part of its title, any case. */
  q: z.string().trim().min(1).max(100).optional(),
};

/** FC-2: the most urgent first, then the least cover. */
export const listForecast = defineRoute({
  id: 'listForecast',
  method: 'GET',
  path: '/forecasting',
  summary: 'What to reorder, by urgency',
  query: pageQuery.extend(filter),
  responses: {
    200: pagedOf(ForecastRowSchema).extend({
      /** One count per view, with the search applied. */
      counts: z.object({
        now: Units.min(0),
        reorder: Units.min(0),
        needs_settings: Units.min(0),
        all: Units.min(0),
      }),
    }),
  },
  ...forecastTab,
});

/** FC-2: the same rows in the same order, on no page. Audited. */
export const exportForecast = defineRoute({
  id: 'exportForecast',
  method: 'GET',
  path: '/forecasting/export',
  summary: 'The forecast (CSV)',
  query: z.object(filter),
  responses: { 200: FileDownloadSchema },
  ...forecastTab,
});

export const forecastRoutes = [listForecast, exportForecast] as const;
