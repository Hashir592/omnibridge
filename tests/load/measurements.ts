/*
 * What is measured, and what counts as a pass (PRD 9.1, ADR-116, ADR-120). k6 takes its pages and
 * thresholds from here and cli.ts judges the result with the same limits, so the two cannot
 * differ. Imports nothing outside this folder, so k6 can read it.
 */
import { ACCOUNTS_PER_WORKSPACE, type Profile } from './profile.ts';

/** What the paths need to know about the big workspace. */
export interface PageContext {
  companyId: string;
  /** The seeded year. */
  from: string;
  to: string;
  /** Its last 90 days. */
  quarterFrom: string;
  /** The last page of the orders list that a client may open (the list counts to 10,000). */
  deepOrdersPage: number;
  deepStockPage: number;
}

export interface Page {
  name: string;
  /** p95 must be under this. */
  limitMs: number;
  path: (c: PageContext, orderId: string) => string;
}

const SECOND = 1_000;
const page = (name: string, path: Page['path'], limitMs = SECOND): Page => ({
  name,
  path,
  limitMs,
});

/** CAP-7: every list and dashboard, opened in the big workspace while everybody else works. */
export const PAGES: readonly Page[] = [
  page('home', () => '/home'),
  page('home_orders', () => '/home/orders-today?provider=website'),
  page('orders_list', () => '/orders?counts=true'),
  page(
    'orders_filter',
    (c) => `/orders?status=dispatched&provider=amazon&from=${c.quarterFrom}&to=${c.to}`,
  ),
  page('orders_search', () => '/orders?q=LT-1-12'),
  page('orders_search_sku', () => '/orders?q=LT-00012'),
  page('orders_deep', (c) => `/orders?page=${String(c.deepOrdersPage)}&limit=50`),
  page('order_detail', (_c, orderId) => `/orders/${orderId}`),
  page('order_profit', (_c, orderId) => `/orders/${orderId}/profit`),
  page('shipping_desk', () => '/shipping/desk'),
  page('stock_list', () => '/stock'),
  page('stock_search', () => '/stock?q=LT-00012'),
  page('stock_deep', (c) => `/stock?page=${String(c.deepStockPage)}&limit=50`),
  page('stock_movements', () => '/stock/movements'),
  page('skus_list', () => '/catalogue/skus?active=true'),
  page('skus_search', () => '/catalogue/skus?q=made-up'),
  page('listings_list', () => '/catalogue/listings?mapped=true'),
  page('listings_search', () => '/catalogue/listings?q=LT-00012'),
  page('finance_expenses', () => '/finance/expenses'),
  page('finance_suppliers', () => '/finance/suppliers'),
  page('finance_fees', () => '/finance/fees'),
  page('finance_payouts', () => '/finance/payouts'),
  page(
    'finance_profit_and_loss',
    (c) => `/finance/profit-and-loss?from=${c.quarterFrom}&to=${c.to}`,
  ),
  page(
    'finance_vat',
    (c) => `/finance/vat/companies/${c.companyId}/settlement?from=${c.quarterFrom}&to=${c.to}`,
  ),
  page('forecast', () => '/forecasting'),
  page('forecast_all', () => '/forecasting?view=all'),
  page('notifications', () => '/notifications'),
  page('notifications_unread', () => '/notifications/unread-count'),
  page('profit_30_days', () => '/sales-profit'),
];

const year = (c: PageContext) => `period=custom&from=${c.from}&to=${c.to}`;

/** ADR-116: the figures of a full year, asked for by one user at a time. */
export const YEAR_PAGES: readonly Page[] = [
  page('year_summary', (c) => `/sales-profit?${year(c)}`, 2 * SECOND),
  page('year_company', (c) => `/sales-profit/breakdown?by=company&${year(c)}`, 2 * SECOND),
  page(
    'year_channel_account',
    (c) => `/sales-profit/breakdown?by=channel_account&${year(c)}`,
    2 * SECOND,
  ),
  page('year_sku', (c) => `/sales-profit/breakdown?by=sku&${year(c)}`),
];

/** CAP-3: what the 500 users open, each in their own workspace. Listed twice is opened twice. */
export const VIEWS: readonly Page[] = [
  page('home', () => '/home'),
  page('orders_list', () => '/orders?counts=true'),
  page('orders_list', () => '/orders?status=awaiting_dispatch&counts=true'),
  page('order_detail', (_c, orderId) => `/orders/${orderId}`),
  page('orders_search', () => '/orders?q=LT-'),
  page('shipping_desk', () => '/shipping/desk'),
  page('stock_list', () => '/stock'),
  page('listings_list', () => '/catalogue/listings'),
  page('finance_expenses', () => '/finance/expenses'),
  page('profit_30_days', () => '/sales-profit'),
  page('forecast', () => '/forecasting'),
  page('notifications', () => '/notifications'),
];

export const LABEL_BATCH_LIMIT_MS = 120 * SECOND;
/** CAP-5: how long a push may take, and the share that must make it. */
export const PUSH_LIMIT_SECONDS = 120;
export const PUSH_SHARE = 0.95;
/** Fewer answers than this say nothing about a p95. */
export const LEAST_SAMPLES = 5;
const MOST_FAILED = 0.01;

const duration = (tag: string) => `http_req_duration{${tag}}`;
const failed = (tag: string) => `http_req_failed{${tag}}`;
/** The orders that must have been stored: k6 may start or end inside a minute, hence the 2. */
export const ordersExpected = (p: Profile) => Math.floor((p.ordersPerMinute * p.seconds) / 60) - 2;

interface Timed {
  id: string;
  name: string;
  tag: string;
  limitMs: number;
}

const timed: readonly Timed[] = [
  ...PAGES.map((p) => ({ id: 'CAP-7', name: p.name, tag: `page:${p.name}`, limitMs: p.limitMs })),
  ...YEAR_PAGES.map((p) => ({
    id: 'CAP-7, ADR-116',
    name: p.name,
    tag: `page:${p.name}`,
    limitMs: p.limitMs,
  })),
  ...[...new Map(VIEWS.map((p) => [p.name, p])).values()].map((p) => ({
    id: 'CAP-3, CAP-7',
    name: `everybody: ${p.name}`,
    tag: `view:${p.name}`,
    limitMs: p.limitMs,
  })),
];

/** The thresholds of the k6 run. A metric is in k6's summary only when it has one. */
export function thresholds(profile: Profile): Record<string, string[]> {
  const out: Record<string, string[]> = {
    label_batch: [`max<${String(LABEL_BATCH_LIMIT_MS)}`],
    orders_stored: [`count>=${String(ordersExpected(profile))}`],
    [failed('page:order_push')]: ['rate==0'],
    // No limit in the PRD: always true, so that k6 keeps the time in its summary.
    [duration('page:order_push')]: ['max>=0'],
  };
  for (const t of timed) {
    out[duration(t.tag)] = [`p(95)<${String(t.limitMs)}`];
    out[failed(t.tag)] = [`rate<${String(MOST_FAILED)}`];
  }
  return out;
}

/** k6's metrics, by name, as handleSummary gives them. */
export type Metrics = Readonly<
  Record<string, { values: Readonly<Record<string, number>> } | undefined>
>;

/** What tests/load/sql/checks.sql counts. */
export interface DatabaseFacts {
  workspaces: number;
  accounts: number;
  skus: number;
  listings: number;
  year_orders: number;
  website_orders: number;
  /** Stock pushes a sale of the run asked for, and how they went. */
  pushes: number;
  pushes_on_time: number;
  /** Sales that asked for no push at all: with two websites every sale must. */
  sales_without_push: number;
}

export interface Line {
  id: string;
  name: string;
  result: string;
  limit: string;
  ok: boolean;
}

const ms = (n: number) => `${String(Math.round(n))} ms`;

/** One line per measurement. What was not measured is a failure, never a silent pass. */
export function evaluate(profile: Profile, metrics: Metrics, db: DatabaseFacts): Line[] {
  const value = (metric: string, stat: string) => metrics[metric]?.values[stat];
  const lines: Line[] = [];
  const atLeast = (id: string, name: string, got: number, want: number) =>
    lines.push({
      id,
      name,
      result: String(got),
      limit: `at least ${String(want)}`,
      ok: got >= want,
    });

  atLeast('CAP-3', 'workspaces', db.workspaces, profile.workspaces);
  atLeast('CAP-3', 'channel accounts', db.accounts, profile.workspaces * ACCOUNTS_PER_WORKSPACE);
  atLeast('CAP-3', 'users at work at once', value('vus', 'max') ?? 0, profile.users);
  atLeast('CAP-4', 'Master SKUs in one workspace', db.skus, profile.skus);
  atLeast('CAP-4', 'listings in one workspace', db.listings, profile.skus * profile.listingsPerSku);
  atLeast('CAP-7', 'orders of a year in one workspace', db.year_orders, profile.orders);

  for (const t of timed) {
    const p95 = value(duration(t.tag), 'p(95)');
    const count = value(duration(t.tag), 'count') ?? 0;
    const bad = value(failed(t.tag), 'rate') ?? 1;
    const measured = p95 !== undefined && count >= LEAST_SAMPLES;
    lines.push({
      id: t.id,
      name: t.name,
      result: measured
        ? `p95 ${ms(p95)}, ${String(count)} times, ${(bad * 100).toFixed(1)}% failed`
        : `only ${String(count)} answers`,
      limit: `under ${ms(t.limitMs)}`,
      ok: measured && p95 < t.limitMs && bad < MOST_FAILED,
    });
  }

  const stored = value('orders_stored', 'count') ?? 0;
  const push = value(duration('page:order_push'), 'p(95)');
  lines.push({
    id: 'CAP-2',
    name: `${String(profile.ordersPerMinute)} orders a minute through the website route`,
    result: `${String(stored)} stored, p95 ${push === undefined ? 'unknown' : ms(push)}`,
    limit: `at least ${String(ordersExpected(profile))}, none refused, all in the database`,
    ok:
      stored >= ordersExpected(profile) &&
      stored > 0 &&
      value(failed('page:order_push'), 'rate') === 0 &&
      db.website_orders >= stored + profile.labels,
  });

  const share = db.pushes === 0 ? 0 : db.pushes_on_time / db.pushes;
  lines.push({
    id: 'CAP-5',
    name: 'stock pushes after a sale',
    result:
      `${(share * 100).toFixed(1)}% of ${String(db.pushes)} on time, ` +
      `${String(db.sales_without_push)} sales without a push`,
    limit: `${String(PUSH_SHARE * 100)}% sent within ${String(PUSH_LIMIT_SECONDS)} s`,
    ok: db.pushes > 0 && share >= PUSH_SHARE && db.sales_without_push === 0,
  });

  const labels = value('label_batch', 'max');
  const batches = value('label_batch', 'count') ?? 0;
  lines.push({
    id: 'CAP-8',
    name: `a batch of ${String(profile.labels)} labels, bought and printed`,
    result: labels === undefined || batches === 0 ? 'not finished' : ms(labels),
    limit: `under ${ms(LABEL_BATCH_LIMIT_MS)}`,
    ok: labels !== undefined && batches > 0 && labels < LABEL_BATCH_LIMIT_MS,
  });
  return lines;
}
