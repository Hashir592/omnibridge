/*
 * The k6 script of the load test (T-2101, PRD 9.1). Do not start it by hand: scripts/load-test.sh
 * checks the stack, seeds the data, runs this in k6's image on the internal ob_mocks network and
 * judges the result.
 *
 * Five things at once, for as long as the profile says:
 *   browse  CAP-3: the users at work, each with a session of their own, over all workspaces
 *   pages   CAP-7: every list and dashboard of the big workspace
 *   year    ADR-116: Sales & Profit over a full year
 *   orders  CAP-2: the burst of orders, signed, through the website route; CAP-5 is read from the
 *           database afterwards
 *   labels  CAP-8: one batch, from the click to the PDF
 */
import { hmac } from 'k6/crypto';
import { SharedArray } from 'k6/data';
import exec from 'k6/execution';
import http, { type Params, type Response } from 'k6/http';
import { Counter, Trend } from 'k6/metrics';
import { sleep } from 'k6';
import { assertLocalTarget } from './host-guard.ts';
import {
  PAGES,
  thresholds,
  VIEWS,
  YEAR_PAGES,
  type Page,
  type PageContext,
} from './measurements.ts';
import { ORDER_VUS, spreadUsers, type Profile } from './profile.ts';

declare const __ENV: Record<string, string | undefined>;
declare function open(path: string): string;

interface User {
  token: string;
  csrf: string;
}
interface Context {
  /** The Origin web accepts on writes. */
  origin: string;
  /** In every reference this run makes, so two runs never meet. */
  run: string;
  profile: Profile;
}
/** What tests/load/sql/context.sql reads back about the big workspace. */
interface Seeded {
  company_id: string;
  from: string;
  to: string;
  quarter_from: string;
  products: { sku: string; quantity: number }[];
}
interface Website {
  id: string;
  key: string;
  secret: string;
}
interface SetupData {
  websites: Website[];
  carrierId: string;
  labelOrders: string[];
}

const TARGET = assertLocalTarget(__ENV['LOAD_TARGET'] ?? '');
const { origin, run, profile } = JSON.parse(open('/data/context.json')) as Context;
const seeded = JSON.parse(open('/data/seeded.json')) as Seeded;
/** The spread users first, then the ones of the big workspace (profile.ts, workspaceOfUser). */
const users = new SharedArray<User>('users', () => JSON.parse(open('/data/users.json')) as User[]);

const labelBatch = new Trend('label_batch', true);
const ordersStored = new Counter('orders_stored');

const PAGE_ROWS = 50;
/** The orders list counts to 10,000 and has no page beyond it (contract pages.ts). */
const LIST_CAP = 10_000;
const lastPage = (rows: number) => Math.max(1, Math.floor(Math.min(rows, LIST_CAP) / PAGE_ROWS));
const pageContext: PageContext = {
  companyId: seeded.company_id,
  from: seeded.from,
  to: seeded.to,
  quarterFrom: seeded.quarter_from,
  deepOrdersPage: lastPage(profile.orders),
  deepStockPage: lastPage(profile.skus),
};

const held = `${String(profile.seconds)}s`;
export const options = {
  // A redirect could leave the stack, so none is followed, and one counts as a failure (below).
  maxRedirects: 0,
  discardResponseBodies: true,
  setupTimeout: '5m',
  summaryTrendStats: ['count', 'med', 'p(95)', 'max'],
  thresholds: thresholds(profile),
  scenarios: {
    browse: {
      executor: 'constant-vus',
      exec: 'browse',
      vus: profile.users,
      duration: held,
      gracefulStop: '30s',
    },
    pages: {
      executor: 'constant-vus',
      exec: 'pages',
      vus: profile.pageUsers,
      duration: held,
      gracefulStop: '30s',
    },
    year: {
      executor: 'constant-vus',
      exec: 'year',
      vus: 1,
      duration: held,
      gracefulStop: '30s',
    },
    orders: {
      executor: 'constant-arrival-rate',
      exec: 'orders',
      rate: profile.ordersPerMinute,
      timeUnit: '1m',
      duration: held,
      preAllocatedVUs: 5,
      maxVUs: ORDER_VUS,
      gracefulStop: '30s',
    },
    labels: {
      executor: 'per-vu-iterations',
      exec: 'labels',
      vus: 1,
      iterations: 1,
      // Once everybody is at work.
      startTime: '10s',
      maxDuration: '3m',
    },
  },
};

http.setResponseCallback(http.expectedStatuses(200, 201, 202));

const bigUser = (n: number): User => {
  const user = users[spreadUsers(profile) + n];
  if (user === undefined) throw new Error('load test: users.json is too short');
  return user;
};
const cookies = (user: User) => `__Host-ob_session=${user.token}; __Host-ob_csrf=${user.csrf}`;

function get(user: User, path: string, params: Params = {}): Response {
  return http.get(`${TARGET}/api${path}`, { ...params, headers: { Cookie: cookies(user) } });
}

function send(user: User, method: string, path: string, body: unknown, params: Params = {}) {
  return http.request(method, `${TARGET}/api${path}`, JSON.stringify(body), {
    responseType: 'text',
    ...params,
    headers: {
      Cookie: cookies(user),
      Origin: origin,
      'Content-Type': 'application/json',
      'x-csrf-token': user.csrf,
    },
  });
}

let calls = 0;
/** A website's call (WEB-2): the signature covers method, path, time, key and body. */
function signed(site: Website, name: string, body: unknown, params: Params = {}): Response {
  const path = `/api/v1/website/${site.id}/${name}`;
  const raw = JSON.stringify(body);
  const timestamp = String(Math.floor(Date.now() / 1000));
  calls += 1;
  const key = `load-${run}-${String(exec.vu.idInTest)}-${String(calls)}-${Date.now().toString(36)}`;
  return http.request('POST', `${TARGET}${path}`, raw, {
    ...params,
    headers: {
      Authorization: `Bearer ${site.key}`,
      'Content-Type': 'application/json',
      'idempotency-key': key,
      'x-ob-timestamp': timestamp,
      'x-ob-signature': hmac(
        'sha256',
        site.secret,
        `POST\n${path}\n${timestamp}\n${key}\n${raw}`,
        'hex',
      ),
    },
  });
}

/** Stops the run with what failed, never with a body: an answer can hold a key. */
function must(response: Response, status: number, what: string): Response {
  if (response.status !== status) {
    throw new Error(`setup: ${what} answered ${String(response.status)}, not ${String(status)}`);
  }
  return response;
}

/**
 * A paid order of two products. The buyer is made up and marked, and nobody buys twice: orders of
 * one buyer would be offered to be shipped together (ORD-9).
 */
function order(ref: string, n: number) {
  const now = new Date().toISOString();
  const lines = [0, 1].map((k) => {
    const product = seeded.products[(n * 2 + k) % seeded.products.length];
    return {
      externalLineId: `${ref}-${String(k + 1)}`,
      externalSku: product?.sku ?? '',
      title: 'Made-up product',
      quantity: 1,
      unitPriceGross: 1200,
    };
  });
  return {
    externalOrderId: ref,
    status: 'paid',
    currency: 'GBP',
    placedAt: now,
    updatedAt: now,
    paidAt: now,
    lines,
    shippingGross: 0,
    discountGross: 0,
    totalGross: 2400,
    buyer: { name: `PIIMARK-Load Buyer${ref}`, email: `PIIMARK-${ref}@load-test.example` },
    shippingAddress: {
      name: `PIIMARK-Load Buyer${ref}`.slice(0, 60),
      line1: `${String(n + 1)} PIIMARK-Load Street`,
      city: 'PIIMARK-Town',
      postcode: `ZZ${String((n % 90) + 1)} ${String(n % 10)}ZZ`,
      country: 'GB',
    },
  };
}

/**
 * Two websites and one Evri account in the big workspace, through the app's own routes. Two,
 * because a sale is pushed to the other places a product is sold, not back to where it was sold.
 */
export function setup(): SetupData {
  const admin = bigUser(0);
  const websites = ['A', 'B'].map((name): Website => {
    const made = must(
      send(admin, 'POST', '/connections/website', {
        company_id: seeded.company_id,
        display_name: `Load website ${name}`,
        base_url: `https://website-${name.toLowerCase()}.load-test.example`,
        // Not a secret: provider-mocks takes any key.
        outbound_api_key: `load-test-${run}-${name}-made-up`,
      }),
      201,
      `connecting website ${name}`,
    ).json() as {
      settings: { connection_id: string };
      keys: { inbound_api_key: string; signing_secret: string };
    };
    return {
      id: made.settings.connection_id,
      key: made.keys.inbound_api_key,
      secret: made.keys.signing_secret,
    };
  });

  const evri = must(
    send(admin, 'POST', '/connections/evri', {
      company_id: seeded.company_id,
      display_name: 'Load Evri',
      auth_code: '10ad7e57-0000-4000-8000-0000000000e1',
    }),
    201,
    'connecting Evri',
  ).json() as { id: string };
  must(
    send(admin, 'PUT', `/connections/${evri.id}/service-costs`, {
      items: [{ service_code: 'standard', cost_pence: 295, vat_rate_bp: 2000 }],
    }),
    200,
    "setting Evri's costs",
  );

  // The quantities are what OmniBridge would send, so the first check finds no difference and
  // lets the stock pushes go (FA-16). Both before the first order.
  const products = seeded.products.map((p) => ({
    externalSku: p.sku,
    title: 'Made-up product',
    quantity: p.quantity,
  }));
  for (const site of websites) must(signed(site, 'products', { products }), 200, 'the products');

  const labelOrders: string[] = [];
  for (let n = 0; n < profile.labels; n += 1) {
    const site = websites[n % 2] as Website;
    const stored = must(
      signed(site, 'orders', order(`L${run}-${String(n)}`, n), { responseType: 'text' }),
      201,
      'an order to label',
    ).json() as { omnibridgeOrderId: string };
    labelOrders.push(stored.omnibridgeOrderId);
  }
  return { websites, carrierId: evri.id, labelOrders };
}

const newest: Partial<Record<string, string>> = {};
/** An order of the user's own workspace; read once, not measured. */
function anOrder(user: User): string {
  let id = newest[user.token];
  if (id === undefined) {
    const list = get(user, '/orders', { responseType: 'text' });
    id =
      list.status === 200 ? (list.json() as { items: { id: string }[] }).items[0]?.id : undefined;
    // A detail page that cannot be asked for must show up as a failure, not as nothing.
    if (id === undefined) return '00000000-0000-4000-8000-000000000000';
    newest[user.token] = id;
  }
  return id;
}

const think = () => {
  sleep(profile.thinkMin + Math.random() * (profile.thinkMax - profile.thinkMin));
};
const openPage = (user: User, p: Page, tag: 'page' | 'view') => {
  const orderId = p.name.startsWith('order_') ? anOrder(user) : '';
  get(user, p.path(pageContext, orderId), { tags: { [tag]: p.name, name: p.name } });
};

export function browse(): void {
  const user = users[(exec.vu.idInTest - 1) % spreadUsers(profile)];
  const view = VIEWS[Math.floor(Math.random() * VIEWS.length)];
  if (user === undefined || view === undefined) return;
  // Not all in the same second.
  if (exec.vu.iterationInScenario === 0) sleep(Math.random() * profile.thinkMax);
  openPage(user, view, 'view');
  think();
}

export function pages(): void {
  const user = bigUser(1 + (exec.vu.idInTest % profile.pageUsers));
  for (const p of PAGES) {
    openPage(user, p, 'page');
    sleep(0.2);
  }
}

export function year(): void {
  for (const p of YEAR_PAGES) {
    openPage(bigUser(0), p, 'page');
    sleep(1);
  }
}

export function orders(data: SetupData): void {
  const n = exec.scenario.iterationInTest;
  // In turn, so each website both sells and is told about the other's sales.
  const site = data.websites[n % 2];
  if (site === undefined) return;
  const stored = signed(site, 'orders', order(`R${run}-${String(n)}`, profile.labels + n), {
    tags: { page: 'order_push', name: 'order_push' },
  });
  if (stored.status === 201) ordersStored.add(1);
}

interface Batch {
  id: string;
  done: boolean;
  items: { shipment_id: string | null; state: string }[];
}

/** From the click on "Create labels" to the PDF with all of them. */
export function labels(data: SetupData): void {
  const admin = bigUser(0);
  const started = Date.now();
  const asked = send(admin, 'POST', '/shipping/labels', {
    orders: data.labelOrders.map((id) => ({
      order_id: id,
      carrier_account_id: data.carrierId,
      service_code: 'standard',
      parcels: [{ weight_g: 500 }],
    })),
  });
  if (asked.status !== 202) {
    console.error(`labels: the request answered ${String(asked.status)}`);
    return;
  }
  let batch = asked.json() as Batch;
  while (!batch.done && Date.now() - started < 150_000) {
    sleep(1);
    const read = get(admin, `/shipping/batches/${batch.id}`, {
      responseType: 'text',
      tags: { name: 'label_batch' },
    });
    if (read.status === 200) batch = read.json() as Batch;
  }
  const bought = batch.items.filter((i) => i.state === 'created').map((i) => i.shipment_id);
  if (bought.length !== data.labelOrders.length) {
    console.error(`labels: ${String(bought.length)} of ${String(data.labelOrders.length)} bought`);
    return;
  }
  const print = () =>
    send(
      admin,
      'POST',
      '/shipping/labels/print',
      { shipment_ids: bought },
      { responseType: 'none', responseCallback: http.expectedStatuses(200, 409) },
    );
  let printed = print();
  // A label is bought a moment before its file is stored; until then the answer is 409.
  while (printed.status === 409 && Date.now() - started < 150_000) {
    sleep(1);
    printed = print();
  }
  if (printed.status !== 200) {
    console.error(`labels: printing answered ${String(printed.status)}`);
    return;
  }
  labelBatch.add(Date.now() - started);
}

/** Only the numbers: the rest of k6's data holds what setup made, keys included. */
export function handleSummary(data: { metrics: Record<string, { values: object }> }) {
  const metrics = Object.fromEntries(
    Object.entries(data.metrics).map(([name, m]) => [name, { values: m.values }]),
  );
  return { stdout: `LOAD-TEST-RESULT ${JSON.stringify(metrics)}\n` };
}
