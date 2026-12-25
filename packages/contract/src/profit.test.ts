import { describe, expect, it } from 'vitest';
import type { z } from 'zod';
import {
  createProfitCluster,
  exportProfitBreakdown,
  forecastRoutes,
  ForecastRowSchema,
  getHome,
  getOrderProfit,
  getProfitSummary,
  homeRoutes,
  HomeSchema,
  listForecast,
  listHomeOrders,
  listProfitBreakdown,
  OrderProfitSchema,
  ProfitBreakdownRowSchema,
  ProfitFiguresSchema,
  profitRoutes,
  updateProfitCluster,
} from './index.ts';
import { routeMetadataProblems, type AnyRoute } from './route.ts';

const ONE = '00000000-0000-4000-8000-000000000001';
const TWO = '00000000-0000-4000-8000-000000000002';

/** Every key of a schema, whatever it is nested in. */
function keysOf(schema: z.ZodType): string[] {
  const found: string[] = [];
  JSON.stringify(schema.toJSONSchema({ unrepresentable: 'any' }), (key, value: unknown) => {
    if (key === 'properties') found.push(...Object.keys(value as object));
    return value;
  });
  return found;
}

describe('the Sales & Profit contract (M20: T-2001)', () => {
  it('[PRF-1][PRF-6] every route is on the Sales & Profit tab and company-scoped', () => {
    for (const route of profitRoutes as readonly AnyRoute[]) {
      expect(routeMetadataProblems(route), route.id).toEqual([]);
      expect([route.auth, route.tab, route.companyScoped], route.id).toEqual([
        'session',
        'sales-profit',
        true,
      ]);
    }
    // Whoever only packs orders does not see what they earn.
    expect(getOrderProfit.tab).toBe('sales-profit');
  });

  it('[PRF-3] only an admin changes the clusters', () => {
    const admin = (profitRoutes as readonly AnyRoute[]).filter((r) => r.adminOnly).map((r) => r.id);
    expect(admin).toEqual(['createProfitCluster', 'updateProfitCluster', 'deleteProfitCluster']);
  });

  it('[PRF-3] the presets, 30 days and the previous period unless asked otherwise', () => {
    expect(getProfitSummary.query.parse({})).toEqual({
      period: 'last_30_days',
      compare: 'previous',
    });
    for (const period of ['today', 'yesterday', 'last_7_days', 'this_month', 'last_month']) {
      expect(getProfitSummary.query.safeParse({ period }).success, period).toBe(true);
    }
    expect(getProfitSummary.query.safeParse({ period: 'this_quarter' }).success).toBe(true);
    expect(getProfitSummary.query.safeParse({ period: 'this_year' }).success).toBe(false);
    expect(getProfitSummary.query.safeParse({ compare: 'last_year' }).success).toBe(true);
  });

  it('[PRF-3] a custom period has both days, in order, at most 731 of them', () => {
    for (const route of [getProfitSummary, listProfitBreakdown, exportProfitBreakdown]) {
      const ok = (q: object) => route.query.safeParse(q).success;
      const [from, to] = ['2026-01-01', '2026-12-31'];
      expect(ok({ period: 'custom', from, to }), route.id).toBe(true);
      expect(ok({ period: 'custom', from, to: from })).toBe(true);
      expect(ok({ period: 'custom', from: '2025-01-01', to: '2027-01-01' })).toBe(true);
      expect(ok({ period: 'custom', from: '2025-01-01', to: '2027-01-02' })).toBe(false);
      expect(ok({ period: 'custom', from: to, to: from })).toBe(false);
      expect(ok({ period: 'custom' })).toBe(false);
      expect(ok({ period: 'custom', from })).toBe(false);
      expect(ok({ period: 'custom', to })).toBe(false);
      // Dates with a preset would be ignored without a word.
      expect(ok({ period: 'today', from, to })).toBe(false);
      expect(ok({ from })).toBe(false);
    }
  });

  it('[PRF-4][EBAY-11] a breakdown has money and margin: no share, rank, orders or other ratio', () => {
    expect(keysOf(ProfitBreakdownRowSchema).sort()).toEqual(
      [
        'id',
        'name',
        'title',
        'provider',
        'company_id',
        'channel_accounts',
        'units',
        'figures',
        'before_contribution_profit_pence',
        'allocated',
        'gross_sales_pence',
        'refunds_pence',
        'output_vat_pence',
        'channel_fees_pence',
        'ad_spend_pence',
        'cogs_pence',
        'label_cost_pence',
        'contribution_profit_pence',
        'margin_bp',
      ].sort(),
    );
  });

  it('[PRF-1] ad spend can be missing and a loss is negative', () => {
    const figures = {
      orders: 1,
      units: 2,
      gross_sales_pence: 1200,
      refunds_pence: 0,
      output_vat_pence: 200,
      channel_fees_pence: 300,
      ad_spend_pence: null,
      cogs_pence: 900,
      label_cost_pence: 100,
      contribution_profit_pence: -300,
      margin_bp: -3000,
    };
    expect(ProfitFiguresSchema.parse(figures)).toEqual(figures);
    expect(ProfitFiguresSchema.safeParse({ ...figures, cogs_pence: 0.5 }).success).toBe(false);
  });

  it('[PRF-6] the card holds the example of C4', () => {
    const line = (ex_vat_pence: number, vat_pence: number, inc_vat_pence: number) => ({
      ex_vat_pence,
      vat_pence,
      inc_vat_pence,
    });
    const card = {
      order_id: ONE,
      sales: line(4747, 950, 5697),
      channel_fees: line(-872, -174, -1046),
      label_cost: line(-595, -119, -714),
      cogs: line(-1937, -387, -2324),
      profit: line(1343, 270, 1613),
      margin_bp: 2829,
      ad_spend_estimate: null,
      signals: {
        fees_estimated: false,
        fees_missing: false,
        lines_without_cogs: 0,
        labels_without_cost: 0,
        vat_provisional: false,
        marketplace_vat: false,
      },
    };
    expect(OrderProfitSchema.parse(card)).toEqual(card);
    expect(OrderProfitSchema.safeParse({ ...card, channel_fees: null }).success).toBe(true);
    expect(OrderProfitSchema.safeParse({ ...card, sales: null }).success).toBe(false);
  });

  it('[PRF-3] a cluster has a name and at least one account, each once', () => {
    const ok = (body: object) => createProfitCluster.body.safeParse(body).success;
    expect(ok({ name: 'Own shops', channel_account_ids: [ONE, TWO] })).toBe(true);
    expect(ok({ name: '  ', channel_account_ids: [ONE] })).toBe(false);
    expect(ok({ name: 'Own shops', channel_account_ids: [] })).toBe(false);
    expect(ok({ name: 'Own shops', channel_account_ids: [ONE, ONE] })).toBe(false);
    expect(ok({ name: 'Own shops', channel_account_ids: [ONE], company_id: TWO })).toBe(false);
    const change = { name: 'Own shops', channel_account_ids: [ONE] };
    expect(updateProfitCluster.body.safeParse(change).success).toBe(false);
    expect(updateProfitCluster.body.safeParse({ ...change, expected_version: 0 }).success).toBe(
      true,
    );
  });
});

describe('the Forecasting contract (M20: T-2002)', () => {
  it('[FC-1] both routes are on the Forecasting tab, shared like the stock', () => {
    for (const route of forecastRoutes as readonly AnyRoute[]) {
      expect(routeMetadataProblems(route), route.id).toEqual([]);
      expect([route.tab, route.adminOnly, route.companyScoped], route.id).toEqual([
        'forecasting',
        false,
        false,
      ]);
    }
  });

  it('[FC-2] what to reorder is the view unless asked otherwise', () => {
    expect(listForecast.query.parse({})).toMatchObject({ view: 'reorder', page: 1, limit: 50 });
    expect(listForecast.query.safeParse({ view: 'ok' }).success).toBe(false);
  });

  it('[FC-1] a SKU without its settings has no reorder point and no quantity', () => {
    const row = {
      sku_id: ONE,
      sku: 'MUG-1',
      title: 'Mug',
      available: -2,
      velocity_7: 1.2,
      velocity_30: 1,
      velocity_90: 0.8,
      blended_velocity: 1.1,
      days_of_cover: 0,
      lead_time_days: null,
      safety_days: null,
      target_cover_days: null,
      reorder_point: null,
      suggested_quantity: null,
      urgency: 'needs_settings',
    };
    expect(ForecastRowSchema.parse(row)).toEqual(row);
  });
});

describe('the Home contract (M20: T-2002)', () => {
  it('[HOME-1][HOME-2] everybody has a Home; the quick view needs the Orders tab', () => {
    for (const route of homeRoutes as readonly AnyRoute[]) {
      expect(routeMetadataProblems(route), route.id).toEqual([]);
    }
    expect([getHome.auth, getHome.tab, getHome.companyScoped]).toEqual(['session', 'none', true]);
    expect([listHomeOrders.tab, listHomeOrders.companyScoped]).toEqual(['orders', true]);
  });

  it('[HOME-2] a user without a single tab gets an empty Home', () => {
    const empty = {
      as_of: '2026-12-25T09:00:00.000Z',
      today: '2026-12-25',
      orders_today: null,
      dispatch: null,
      sales: null,
      alerts: [],
      reminders: null,
      tasks: [],
    };
    expect(HomeSchema.parse(empty)).toEqual(empty);
  });

  it('[HOME-3] the quick view has no buyer, not even a masked one, and at most 10 orders', () => {
    const body = listHomeOrders.responses[200];
    expect(keysOf(body).sort()).toEqual(
      [
        'items',
        'count',
        'id',
        'order_ref',
        'placed_at',
        'company_id',
        'total_gross_pence',
        'status',
        'total',
        'capped',
      ].sort(),
    );
    const order = {
      id: ONE,
      order_ref: '203-1',
      placed_at: '2026-12-25T09:00:00.000Z',
      company_id: TWO,
      total_gross_pence: 1200,
      status: 'awaiting_dispatch',
    };
    const count = { total: 11, capped: false };
    const many = (n: number) => ({ items: Array.from({ length: n }, () => order), count });
    expect(body.safeParse(many(10)).success).toBe(true);
    expect(body.safeParse(many(11)).success).toBe(false);
  });
});
