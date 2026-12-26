/**
 * MSW mock of the Sales & Profit routes (T-2001: PRF-1 to PRF-6). It follows the contract in
 * packages/contract/src/routes/profit.ts and answers as the server does: permitted companies only,
 * breakdowns that add up to the summary, clusters written by admins with a version check, and the
 * order profit for the Sales & Profit tab alone. Synthetic data only.
 */
import { HttpResponse, http } from 'msw/http';
import { addDays, addMonths, todayLondon } from '../lib/dates.ts';
import type {
  OrderProfit,
  ProfitBreakdownRow,
  ProfitCluster,
  ProfitFigures,
  ProfitMoney,
  ProfitPoint,
  ProfitSummary,
} from '../routes/sales-profit-api.ts';
import { newAccounts, orders } from './data.ts';
import { orderDetail } from './detail.ts';
import { uid } from './ids.ts';
import { CLUSTERS, accountDay } from './profit.ts';
import { DAY, rng } from './random.ts';
import { advertisingOn, channelOn, currentSession } from './session.ts';
import { skus } from './stock.ts';
import type { ChannelAccount, OrderRow } from './types.ts';

interface Range {
  from: string;
  to: string;
}
interface ClusterBody {
  name: string;
  channel_account_ids: string[];
  expected_version?: number;
}

const problem = (status: number, code: string, detail?: string) =>
  HttpResponse.json(
    { type: 'about:blank', title: 'Error', status, code, ...(detail ? { detail } : {}) },
    { status, headers: { 'content-type': 'application/problem+json' } },
  );
const notFound = () => problem(404, 'not_found');
const query = (request: Request) => new URL(request.url).searchParams;
/** 403 without the tab (PERM-3) or, for a write, without being an admin (PERM-4). */
const refused = (admin = false) => {
  const s = currentSession();
  return s.tabs.includes('sales-profit') && (!admin || s.user.isAdmin)
    ? null
    : problem(403, 'forbidden');
};

/** The user's accounts, of one company or of all they may see (TEN-5, invariant 4). */
function accounts(companyId: string | null): ChannelAccount[] {
  const allowed = new Set(currentSession().companies.map((c) => c.id));
  return currentSession().channelAccounts.filter(
    (a) =>
      allowed.has(a.companyId) && channelOn(a.channel) && (!companyId || a.companyId === companyId),
  );
}

// ---- The period --------------------------------------------------------------------------------

const daysIn = (r: Range) => Math.round((Date.parse(r.to) - Date.parse(r.from)) / DAY) + 1;
const monthStart = (day: string) => `${day.slice(0, 7)}-01`;

function rangeOf(p: URLSearchParams): Range {
  const today = todayLondon();
  switch (p.get('period')) {
    case 'today':
      return { from: today, to: today };
    case 'yesterday':
      return { from: addDays(today, -1), to: addDays(today, -1) };
    case 'last_7_days':
      return { from: addDays(today, -6), to: today };
    case 'this_month':
      return { from: monthStart(today), to: today };
    case 'last_month': {
      const to = addDays(monthStart(today), -1);
      return { from: monthStart(to), to };
    }
    case 'this_quarter': {
      const month = Number(today.slice(5, 7));
      return { from: addMonths(monthStart(today), -((month - 1) % 3)), to: today };
    }
    case 'custom':
      return { from: p.get('from') ?? today, to: p.get('to') ?? today };
    default:
      return { from: addDays(today, -29), to: today };
  }
}

function beforeOf(r: Range, compare: string | null): Range {
  if (compare === 'last_year') return { from: addMonths(r.from, -12), to: addMonths(r.to, -12) };
  // Whole months go before whole months; anything else is as many days before.
  const whole = r.from === monthStart(r.from) && addDays(r.to, 1) === monthStart(addDays(r.to, 1));
  const to = addDays(r.from, -1);
  if (!whole) return { from: addDays(r.from, -daysIn(r)), to };
  const months =
    (Number(r.to.slice(0, 4)) - Number(r.from.slice(0, 4))) * 12 +
    Number(r.to.slice(5, 7)) -
    Number(r.from.slice(5, 7)) +
    1;
  return { from: addMonths(r.from, -months), to };
}

// ---- Figures -----------------------------------------------------------------------------------

type Parts = Omit<ProfitMoney, 'ad_spend_pence' | 'contribution_profit_pence' | 'margin_bp'> & {
  ads: number;
};
const NOTHING: Parts = {
  gross_sales_pence: 0,
  refunds_pence: 0,
  output_vat_pence: 0,
  channel_fees_pence: 0,
  cogs_pence: 0,
  label_cost_pence: 0,
  ads: 0,
};
const KEYS = Object.keys(NOTHING) as Array<keyof Parts>;
const parts = (of: (key: keyof Parts) => number): Parts =>
  Object.fromEntries(KEYS.map((k) => [k, of(k)])) as unknown as Parts;

/** PRF-2. Without the advertising module, ad spend is not connected. */
function money({ ads, ...p }: Parts): ProfitMoney {
  const adSpend = advertisingOn() ? ads : null;
  const net = p.gross_sales_pence - p.refunds_pence - p.output_vat_pence;
  const profit = net - p.channel_fees_pence - (adSpend ?? 0) - p.cogs_pence - p.label_cost_pence;
  return {
    ...p,
    ad_spend_pence: adSpend,
    contribution_profit_pence: profit,
    margin_bp: net > 0 ? Math.round((profit * 10_000) / net) : null,
  };
}

interface Sum {
  orders: number;
  units: number;
  parts: Parts;
}
const none = (): Sum => ({ orders: 0, units: 0, parts: NOTHING });
const plus = (a: Sum, b: Sum): Sum => ({
  orders: a.orders + b.orders,
  units: a.units + b.units,
  parts: parts((k) => a.parts[k] + b.parts[k]),
});
const figures = (s: Sum): ProfitFigures => ({
  orders: s.orders,
  units: s.units,
  ...money(s.parts),
});

function dayOf(a: ChannelAccount, day: string): Sum {
  const ago = Math.round((Date.parse(todayLondon()) - Date.parse(day)) / DAY);
  // A newly connected account can join a cluster before its first sale.
  if (ago < 0 || newAccounts.some((fresh) => fresh.id === a.id)) return none();
  const f = accountDay(a.id, a.channel, ago);
  return {
    orders: f.orders,
    units: f.units,
    parts: {
      gross_sales_pence: f.grossPence,
      refunds_pence: f.refundsPence,
      output_vat_pence: f.outputVatPence,
      // A website takes no channel fee.
      channel_fees_pence: a.channel === 'website' ? 0 : f.feesPence,
      cogs_pence: f.cogsPence,
      label_cost_pence: f.labelPence,
      ads: a.channel === 'amazon' ? Math.round(f.grossPence * 0.04) : 0,
    },
  };
}
const days = (r: Range) => Array.from({ length: daysIn(r) }, (_, i) => addDays(r.from, i));
const total = (of: ChannelAccount[], r: Range): Sum =>
  days(r).reduce((s, day) => of.reduce((t, a) => plus(t, dayOf(a, day)), s), none());

function summary(p: URLSearchParams): ProfitSummary {
  const mine = accounts(p.get('company_id'));
  const range = rangeOf(p);
  const before = beforeOf(range, p.get('compare'));
  const series = (r: Range): ProfitPoint[] =>
    days(r).map((day) => ({
      day,
      figures: figures(mine.reduce((s, a) => plus(s, dayOf(a, day)), none())),
    }));
  // Amazon sends a day's fees a few days late.
  const late = mine.some((a) => a.channel === 'amazon') && range.to >= addDays(todayLondon(), -2);
  return {
    company_ids: [...new Set(mine.map((a) => a.companyId))],
    range,
    before_range: before,
    current: figures(total(mine, range)),
    before: figures(total(mine, before)),
    series: series(range),
    before_series: series(before),
    signals: {
      fees_estimated: mine.some((a) => a.channel === 'ebay'),
      orders_without_fees: late ? 14 : 0,
      lines_without_cogs: 3,
      labels_without_cost: 0,
      lines_with_provisional_vat: 2,
      ad_spend_provisional: late && advertisingOn(),
    },
  };
}

// ---- Breakdowns --------------------------------------------------------------------------------

function row(over: Partial<ProfitBreakdownRow>, now: Parts, before: Parts): ProfitBreakdownRow {
  return {
    id: null,
    name: null,
    title: null,
    provider: null,
    company_id: null,
    channel_accounts: null,
    units: null,
    allocated: false,
    ...over,
    figures: money(now),
    before_contribution_profit_pence: money(before).contribution_profit_pence,
  };
}

/** Every row of a breakdown. Together they are the summary, to the penny. */
function breakdown(p: URLSearchParams): ProfitBreakdownRow[] {
  const mine = accounts(p.get('company_id'));
  const range = rangeOf(p);
  const old = beforeOf(range, p.get('compare'));
  const of = (over: Partial<ProfitBreakdownRow>, inIt: ChannelAccount[]) =>
    row(over, total(inIt, range).parts, total(inIt, old).parts);
  const byName = (rows: ProfitBreakdownRow[]) =>
    rows.sort((a, b) => (a.name ?? '').localeCompare(b.name ?? ''));

  switch (p.get('by')) {
    case 'channel_account':
      return byName(
        mine.map((a) =>
          of({ id: a.id, name: a.name, provider: a.channel, company_id: a.companyId }, [a]),
        ),
      );
    case 'cluster': {
      const named = visibleClusters().flatMap((c) => {
        const inIt = mine.filter((a) => c.channel_accounts.some((x) => x.id === a.id));
        return inIt.length === 0
          ? []
          : [of({ id: c.id, name: c.name, channel_accounts: inIt.length }, inIt)];
      });
      const rest = mine.filter((a) => !clusters.some((c) => c.accounts.includes(a.id)));
      return [
        ...byName(named),
        ...(rest.length > 0 ? [of({ channel_accounts: rest.length }, rest)] : []),
      ];
    }
    case 'sku': {
      const now = total(mine, range);
      const then = total(mine, old);
      const r = rng(daysIn(range) * 31 + mine.length);
      const picked = skus.filter((s) => !s.bundle).slice(0, 34);
      const weights = picked.map((_, i) => (1 + r.next()) / (i + 2));
      const all = weights.reduce((a, b) => a + b, 0) * 1.06;
      const split = picked.map((s, i) => {
        const w = (weights[i] ?? 0) / all;
        return {
          s,
          units: Math.floor(now.units * w),
          now: parts((k) => Math.floor(now.parts[k] * w)),
          old: parts((k) => Math.floor(then.parts[k] * w)),
        };
      });
      const left = (whole: Parts, of: 'now' | 'old') =>
        parts((k) => whole[k] - split.reduce((n, x) => n + x[of][k], 0));
      return [
        ...split
          .map((x) =>
            row(
              {
                id: uid(x.s.id),
                name: x.s.sku,
                title: x.s.title,
                units: x.units,
                allocated: true,
              },
              x.now,
              x.old,
            ),
          )
          .sort((a, b) => b.figures.gross_sales_pence - a.figures.gross_sales_pence),
        row(
          { units: now.units - split.reduce((n, x) => n + x.units, 0), allocated: true },
          left(now.parts, 'now'),
          left(then.parts, 'old'),
        ),
      ];
    }
    default:
      return byName(
        currentSession()
          .companies.filter((c) => mine.some((a) => a.companyId === c.id))
          .map((c) => {
            const inIt = mine.filter((a) => a.companyId === c.id);
            return of({ id: c.id, name: c.tradingName, channel_accounts: inIt.length }, inIt);
          }),
      );
  }
}

// ---- Clusters ----------------------------------------------------------------------------------

interface StoredCluster {
  id: string;
  name: string;
  accounts: string[];
  version: number;
}
// The website's account is in none, so the breakdown has its "Not in a cluster" row.
const seeded = (): StoredCluster[] =>
  CLUSTERS.slice(0, 2).map((c) => ({
    id: uid(`profit_cluster_${c.id}`),
    name: c.name,
    accounts: c.accounts,
    version: 1,
  }));
let clusters = seeded();
export function resetProfitClusters(): void {
  clusters = seeded();
}

function clusterView(c: StoredCluster): ProfitCluster {
  return {
    id: c.id,
    name: c.name,
    version: c.version,
    channel_accounts: accounts(null)
      .filter((a) => c.accounts.includes(a.id))
      .sort((a, b) => a.name.localeCompare(b.name))
      .map((a) => ({ id: a.id, name: a.name, provider: a.channel, company_id: a.companyId })),
  };
}
const visibleClusters = () =>
  clusters
    .map(clusterView)
    .filter((c) => c.channel_accounts.length > 0)
    .sort((a, b) => a.name.localeCompare(b.name));

/** A taken name, or an account that is in another cluster, in the server's own words. */
function clash(b: ClusterBody, id?: string) {
  const others = clusters.filter((c) => c.id !== id);
  if (others.some((c) => c.name.toLowerCase() === b.name.trim().toLowerCase()))
    return problem(409, 'conflict', 'A cluster with that name already exists.');
  if (others.some((c) => c.accounts.some((a) => b.channel_account_ids.includes(a))))
    return problem(409, 'conflict', 'One of these channel accounts is in another cluster already.');
  return null;
}
const unknown = (b: ClusterBody) =>
  !b.channel_account_ids.every((id) => accounts(null).some((a) => a.id === id));

// ---- One order (PRF-6, C4) ---------------------------------------------------------------------

const line = (ex: number, vat: number) => ({
  ex_vat_pence: ex,
  vat_pence: vat,
  inc_vat_pence: ex + vat,
});
const vatOn = (pence: number) => Math.round(pence / 5);

function orderProfit(o: OrderRow): OrderProfit {
  const m = orderDetail(o).money;
  const sold = o.status !== 'cancelled' && o.status !== 'pending_payment';
  const gross = sold ? m.totalPence - m.refundPence : 0;
  const outputVat = Math.round(gross / 6);
  // A marketplace sends the fees some days after the order.
  const missing = sold && o.channel !== 'website' && Date.now() - Date.parse(o.placedAt) < 2 * DAY;
  const fee = sold && o.channel !== 'website' ? m.feePence : 0;
  const sales = line(gross - outputVat, outputVat);
  const fees = missing ? null : line(-fee, -vatOn(fee));
  const label = m.labelPence > 0 ? line(-m.labelPence, -vatOn(m.labelPence)) : null;
  const cogs = sold ? line(-m.cogsPence, -vatOn(m.cogsPence)) : null;
  const adverts =
    sold && o.channel === 'amazon' && advertisingOn() ? Math.round(gross * 0.04) : null;
  const rows = [sales, fees, label, cogs].filter((l) => l !== null);
  const profit = line(
    rows.reduce((n, l) => n + l.ex_vat_pence, 0),
    rows.reduce((n, l) => n + l.vat_pence, 0),
  );
  return {
    order_id: o.id,
    sales,
    channel_fees: fees,
    label_cost: label,
    cogs,
    profit,
    margin_bp:
      sales.ex_vat_pence > 0
        ? Math.round((profit.ex_vat_pence * 10_000) / sales.ex_vat_pence)
        : null,
    ad_spend_estimate:
      adverts === null
        ? null
        : { amount_pence: -adverts, profit_after_pence: profit.ex_vat_pence - adverts },
    signals: {
      fees_estimated: !missing && o.channel === 'ebay',
      fees_missing: missing,
      lines_without_cogs: 0,
      labels_without_cost: 0,
      vat_provisional: o.flags.includes('unmapped'),
      marketplace_vat: false,
    },
  };
}

// ---- The routes --------------------------------------------------------------------------------

export const profitHandlers = [
  http.get('*/api/sales-profit', ({ request }) => {
    const p = query(request);
    return refused() ?? HttpResponse.json(summary(p));
  }),
  http.get('*/api/sales-profit/breakdown/export', ({ request }) => {
    const no = refused();
    if (no) return no;
    const rows = breakdown(query(request)).map((r) =>
      [
        r.name ?? 'Not linked',
        r.figures.gross_sales_pence,
        r.figures.refunds_pence,
        r.figures.output_vat_pence,
        r.figures.channel_fees_pence,
        r.figures.cogs_pence,
        r.figures.label_cost_pence,
        r.figures.contribution_profit_pence,
      ].join(','),
    );
    const head =
      'name,gross_sales_pence,refunds_pence,output_vat_pence,channel_fees_pence,cogs_pence,label_cost_pence,contribution_profit_pence';
    return new HttpResponse([head, ...rows].join('\r\n'), {
      headers: { 'content-type': 'text/csv; charset=utf-8' },
    });
  }),
  http.get('*/api/sales-profit/breakdown', ({ request }) => {
    const no = refused();
    if (no) return no;
    const p = query(request);
    const rows = breakdown(p);
    const limit = [20, 50, 100].includes(Number(p.get('limit'))) ? Number(p.get('limit')) : 50;
    const page = Math.max(1, Number(p.get('page') ?? 1) || 1);
    return HttpResponse.json({
      items: rows.slice((page - 1) * limit, page * limit),
      page,
      limit,
      total: rows.length,
      totalCapped: false,
    });
  }),

  http.get(
    '*/api/profit-clusters',
    () => refused() ?? HttpResponse.json({ items: visibleClusters() }),
  ),
  http.post('*/api/profit-clusters', async ({ request }) => {
    const no = refused(true);
    if (no) return no;
    const b = (await request.json()) as ClusterBody;
    if (unknown(b)) return notFound();
    const taken = clash(b);
    if (taken) return taken;
    const c: StoredCluster = {
      id: uid(`profit_cluster_new_${b.name}_${String(Date.now())}`),
      name: b.name.trim(),
      accounts: b.channel_account_ids,
      version: 1,
    };
    clusters.push(c);
    return HttpResponse.json(clusterView(c), { status: 201 });
  }),
  http.put('*/api/profit-clusters/:clusterId', async ({ params, request }) => {
    const no = refused(true);
    if (no) return no;
    const c = clusters.find((x) => x.id === params.clusterId);
    const b = (await request.json()) as ClusterBody;
    if (!c || unknown(b)) return notFound();
    if (b.expected_version !== c.version)
      return problem(409, 'version_conflict', 'Somebody else changed this first. Load it again.');
    const taken = clash(b, c.id);
    if (taken) return taken;
    Object.assign(c, {
      name: b.name.trim(),
      accounts: b.channel_account_ids,
      version: c.version + 1,
    });
    return HttpResponse.json(clusterView(c));
  }),
  http.delete('*/api/profit-clusters/:clusterId', ({ params }) => {
    const no = refused(true);
    if (no) return no;
    if (!clusters.some((c) => c.id === params.clusterId)) return notFound();
    clusters = clusters.filter((c) => c.id !== params.clusterId);
    return new HttpResponse(null, { status: 204 });
  }),

  http.get('*/api/orders/:orderId/profit', ({ params }) => {
    const no = refused();
    if (no) return no;
    const allowed = new Set(currentSession().companies.map((c) => c.id));
    const o = orders.find(
      (x) => x.id === params.orderId && allowed.has(x.companyId) && channelOn(x.channel),
    );
    return o ? HttpResponse.json(orderProfit(o)) : notFound();
  }),
];
