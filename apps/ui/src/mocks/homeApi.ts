/**
 * MSW mock of the T-2002 Home routes, following packages/contract/src/routes/home.ts. Each count is
 * asked of the mock of the list it opens, so the two agree, and a tile whose tab the persona lacks
 * is null or left out, as the server does (HOME-2). Orders carry no buyer detail (HOME-3).
 * Synthetic data only.
 */
import { getResponse, type RequestHandler } from 'msw';
import { HttpResponse, http } from 'msw/http';
import type { Home, HomeAlert, HomeOrder, Provider } from '../routes/home-api.ts';
import { addDays, todayLondon } from '../lib/dates.ts';
import { userHandlers } from './admin.ts';
import { amazonHealthHandlers } from './amazonHealthApi.ts';
import { connectionHandlers } from './connections.ts';
import { orders } from './data.ts';
import { ebayServiceHandlers } from './ebayServiceApi.ts';
import { forecastHandlers } from './forecastApi.ts';
import { ordersHandlers } from './ordersApi.ts';
import { channelOn, currentSession } from './session.ts';
import { shippingHandlers } from './shippingApi.ts';
import { stockHandlers } from './stockApi.ts';
import { toolHandlers } from './toolsApi.ts';
import type { OrderRow, Tab } from './types.ts';

const count = (total: number) => ({ total, capped: false });
const has = (tab: Tab) => currentSession().tabs.includes(tab);
const admin = () => currentSession().user.isAdmin;
const dayOf = (iso: string) => todayLondon(new Date(iso));

/** The user's orders in one company or Combined (invariant 4). */
function permitted(company: string | null): OrderRow[] {
  const mine = new Set(currentSession().companies.map((c) => c.id));
  return orders.filter(
    (o) => mine.has(o.companyId) && channelOn(o.channel) && (!company || o.companyId === company),
  );
}
const placedToday = (company: string | null) =>
  permitted(company).filter((o) => dayOf(o.placedAt) === todayLondon());

/** What a list mock answers, or null when it refuses this user. */
async function ask<T>(
  handlers: readonly unknown[],
  path: string,
  query: Record<string, string>,
  company: string | null,
): Promise<T | null> {
  const search = new URLSearchParams({ ...query, ...(company ? { company_id: company } : {}) });
  const res = await getResponse(
    handlers as RequestHandler[],
    new Request(`http://mock.invalid/api${path}?${search.toString()}`),
  );
  return res?.ok ? ((await res.json()) as T) : null;
}

const named = (ids: readonly string[]) =>
  currentSession()
    .channelAccounts.filter((a) => ids.includes(a.id))
    .map((a) => ({ id: a.id, name: a.name }))
    .sort((a, b) => a.name.localeCompare(b.name));

async function alerts(company: string | null): Promise<HomeAlert[]> {
  const out: HomeAlert[] = [];
  const add = (
    kind: HomeAlert['kind'],
    severity: HomeAlert['severity'],
    total: number,
    accounts: HomeAlert['channel_accounts'] = [],
  ) => {
    if (total > 0) out.push({ kind, severity, count: count(total), channel_accounts: accounts });
  };
  const flagged = async (flag: string) =>
    (await ask<{ total: number }>(ordersHandlers, '/orders', { flag }, company))?.total ?? 0;

  if (admin()) {
    const r = await ask<{
      items: Array<{ id: string; display_name: string; company_id: string | null; status: string }>;
    }>(connectionHandlers, '/connections', {}, null);
    const lost = (r?.items ?? []).filter(
      (c) => c.status === 'needs_reauth' && (!company || c.company_id === company),
    );
    add(
      'authorisation_lost',
      'critical',
      lost.length,
      lost.map((c) => ({ id: c.id, name: c.display_name })),
    );
  }
  if (has('orders')) {
    add('oversold', 'critical', await flagged('oversold'));
    add('tracking_not_confirmed', 'critical', await flagged('tracking_not_confirmed'));
  }
  if (has('account-health')) {
    const amazon = await ask<{
      accounts: Array<{ channel_account_id: string; account_status: string; rating: string }>;
    }>(amazonHealthHandlers, '/account-health/amazon', {}, company);
    const isRed = (a: { account_status: string; rating: string }) =>
      a.account_status === 'deactivated' || a.rating === 'critical';
    const atRisk = (amazon?.accounts ?? []).filter(
      (a) => isRed(a) || a.account_status === 'at_risk' || a.rating === 'at_risk',
    );
    add(
      'amazon_health',
      atRisk.some(isRed) ? 'critical' : 'warning',
      atRisk.length,
      named(atRisk.map((a) => a.channel_account_id)),
    );
    const ebay = await ask<{
      accounts: Array<{ channel_account_id: string; current: { level: string } | null }>;
    }>(ebayServiceHandlers, '/account-health/ebay', {}, company);
    const below = (ebay?.accounts ?? []).filter((a) => a.current?.level === 'below_standard');
    add('ebay_health', 'critical', below.length, named(below.map((a) => a.channel_account_id)));
  }
  if (has('forecasting')) {
    const f = await ask<{ total: number }>(forecastHandlers, '/forecasting', { view: 'now' }, null);
    add('low_stock', 'info', f?.total ?? 0);
  }
  if (has('stock-catalogue')) {
    const s = await ask<{ total: number }>(stockHandlers, '/stock', { filter: 'ebay_stale' }, null);
    add('ebay_stale', 'info', s?.total ?? 0);
  }
  const rank = { critical: 0, warning: 1, info: 2 };
  return out.sort((a, b) => rank[a.severity] - rank[b.severity]);
}

async function tasks(company: string | null): Promise<Home['tasks']> {
  const reviews = admin()
    ? await ask<Array<{ completedAt: string | null }>>(userHandlers, '/access-reviews', {}, null)
    : null;
  const shortened = has('orders')
    ? await ask<{ total: number }>(
        ordersHandlers,
        '/orders',
        { flag: 'address_shortened', status: 'awaiting_dispatch' },
        company,
      )
    : null;
  const labels = await ask<{ total: number }>(shippingHandlers, '/shipping/reconcile', {}, company);
  const all: Array<[Home['tasks'][number]['kind'], number]> = [
    ['access_review', (reviews ?? []).filter((r) => r.completedAt === null).length],
    ['address_shortened', shortened?.total ?? 0],
    ['labels_to_reconcile', labels?.total ?? 0],
  ];
  return all.filter(([, n]) => n > 0).map(([kind, n]) => ({ kind, count: count(n) }));
}

function sales(company: string | null): NonNullable<Home['sales']> {
  const today = todayLondon();
  const live = permitted(company).filter((o) => o.status !== 'cancelled');
  const since = (days: number) => live.filter((o) => dayOf(o.placedAt) >= addDays(today, 1 - days));
  const row = (period: 'today' | 'last_7_days' | 'last_30_days', xs: OrderRow[]) => ({
    period,
    orders: xs.length,
    units: xs.reduce((n, o) => n + o.itemCount, 0),
    gross_sales_pence: xs.reduce((n, o) => n + o.totalPence, 0),
  });
  return [row('today', since(1)), row('last_7_days', since(7)), row('last_30_days', since(30))];
}

async function reminders(): Promise<Home['reminders']> {
  const r = await ask<{
    items: Array<{ id: string; title: string; due_at: string }>;
    total: number;
  }>(toolHandlers, '/reminders', { state: 'open', due: 'today' }, null);
  return (
    r && {
      count: count(r.total),
      items: r.items.slice(0, 5).map(({ id, title, due_at }) => ({
        id,
        title,
        due_at,
        overdue: Date.parse(due_at) < Date.now(),
      })),
    }
  );
}

const PROVIDERS: readonly Provider[] = ['amazon', 'ebay', 'website'];

export const homeHandlers = [
  http.get('*/api/home', async ({ request }) => {
    const company = new URL(request.url).searchParams.get('company_id');
    const desk = await ask<{
      counts: Record<'all' | 'overdue' | 'today' | 'tomorrow', { total: number; capped: boolean }>;
    }>(shippingHandlers, '/shipping/desk', {}, company);
    const accounts = currentSession().channelAccounts;
    const today = placedToday(company);
    return HttpResponse.json<Home>({
      as_of: new Date().toISOString(),
      today: todayLondon(),
      orders_today: has('orders')
        ? PROVIDERS.filter((p) => accounts.some((a) => a.channel === p)).map((provider) => ({
            provider,
            count: count(today.filter((o) => o.channel === provider).length),
          }))
        : null,
      dispatch: desk && {
        awaiting: desk.counts.all,
        overdue: desk.counts.overdue,
        today: desk.counts.today,
        tomorrow: desk.counts.tomorrow,
      },
      sales: has('sales-profit') ? sales(company) : null,
      alerts: await alerts(company),
      reminders: await reminders(),
      tasks: await tasks(company),
    });
  }),
  http.get('*/api/home/orders-today', ({ request }) => {
    if (!has('orders'))
      return HttpResponse.json(
        { type: 'about:blank', title: 'Forbidden', status: 403, code: 'forbidden' },
        { status: 403, headers: { 'content-type': 'application/problem+json' } },
      );
    const p = new URL(request.url).searchParams;
    const today = placedToday(p.get('company_id'))
      .filter((o) => o.channel === p.get('provider'))
      .sort((a, b) => b.placedAt.localeCompare(a.placedAt));
    return HttpResponse.json({
      count: count(today.length),
      items: today.slice(0, 10).map((o): HomeOrder => ({
        id: o.id,
        order_ref: o.ref,
        placed_at: o.placedAt,
        company_id: o.companyId,
        total_gross_pence: o.totalPence,
        status: o.status,
      })),
    });
  }),
];
