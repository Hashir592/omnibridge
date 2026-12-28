import { randomUUID } from 'node:crypto';
import {
  addDays,
  londonDate,
  orderProfitCard,
  profitMoney,
  refundLines,
  type CostAtRate,
  type DayRange,
  type OrderProfitCard,
  type ProfitMoney,
  type ProfitSums,
  type RefundOnLines,
  type TenantContext,
} from '@omnibridge/core';
import { sql, type Kysely, type RawBuilder } from 'kysely';
import { AuditLog } from './audit.ts';
import { pgCode } from './errors.ts';
import {
  ADS_COUNTS,
  adsProvisional,
  holdsAds,
  marketplaceSetting,
  pnlRows,
  SOLD,
  type FigureScope,
} from './figure-rows.ts';
import {
  FinanceRefused,
  one,
  requireCompany,
  type FinanceActor,
  type Trx,
} from './finance-shared.ts';
import type { MainDb } from './schema.ts';
import { withBoundTenant, withTenantTransaction } from './tenant.ts';

/*
 * Sales & Profit (T-2001: PRF-1 to PRF-6, ADR-115 8). Every figure is a sum of the P&L's own rows
 * (figure-rows.ts), so both agree to the penny. By Master SKU an order's fees and label cost are
 * split over its lines by net sales; what belongs to no SKU is the row that is left.
 */

export interface ProfitFigures extends ProfitMoney {
  /** Paid for and not cancelled, on their tax point. */
  orders: number;
  units: number;
}

export interface ProfitPoint {
  day: string;
  figures: ProfitFigures;
}

export interface ProfitSignals {
  feesEstimated: boolean;
  ordersWithoutFees: number;
  linesWithoutCogs: number;
  labelsWithoutCost: number;
  linesWithProvisionalVat: number;
  adSpendProvisional: boolean;
}

export interface ProfitSummary {
  companyIds: string[];
  current: ProfitFigures;
  previous: ProfitFigures;
  series: ProfitPoint[];
  beforeSeries: ProfitPoint[];
  signals: ProfitSignals;
}

export type ProfitBreakdownBy = 'company' | 'channel_account' | 'sku' | 'cluster';

export interface ProfitBreakdownRow {
  /** Null: not linked to a SKU, or in no cluster. */
  id: string | null;
  name: string | null;
  title: string | null;
  provider: string | null;
  companyId: string | null;
  channelAccounts: number | null;
  /** By SKU only. */
  units: number | null;
  figures: ProfitMoney;
  beforeContribution: bigint;
  allocated: boolean;
}

export interface OrderProfit extends OrderProfitCard {
  /** AD-6: "Allocated estimate", beside the profit and never in it. */
  adSpendEstimate: { amount: bigint; profitAfter: bigint } | null;
  signals: {
    feesEstimated: boolean;
    feesMissing: boolean;
    linesWithoutCogs: number;
    labelsWithoutCost: number;
    vatProvisional: boolean;
    marketplaceVat: boolean;
  };
}

export interface ProfitCluster {
  id: string;
  name: string;
  accounts: { id: string; name: string; provider: string; companyId: string }[];
  version: number;
}

/** One day's sales, for Home. */
export interface SalesDay {
  day: string;
  orders: number;
  units: number;
  grossSales: bigint;
}

interface Asked {
  companyId?: string;
  range: DayRange;
  before: DayRange;
}

const LINES = ['sales', 'refunds', 'cogs', 'channel_fees', 'ad_spend', 'labels'] as const;
type ProfitLine = (typeof LINES)[number];
const FOREVER: DayRange = { from: '0001-01-01', to: '9999-12-31' };

/** The P&L rows of a profit: always on the COGS basis, whatever basis the P&L is set to. */
const profitRows = (scope: FigureScope, lines: readonly ProfitLine[] = LINES) =>
  pnlRows({ ...scope, basis: 'cogs' }, lines);

/** ADR-115: only a marketplace sends fees. */
const MARKETPLACE_ORDER = sql`o.provider IN ('amazon', 'ebay')`;
/** A fee that the channel moved to another order since is no fee of this one (FEE-1). */
const HAS_FEE = sql`EXISTS (SELECT 1 FROM app.channel_entries e
  WHERE e.workspace_id = o.workspace_id AND e.channel_account_id = o.channel_account_id
    AND e.order_ref = o.external_order_id AND e.kind = 'fee'
    AND NOT EXISTS (SELECT 1 FROM app.channel_entries later
      WHERE later.workspace_id = e.workspace_id AND later.channel_account_id = e.channel_account_id
        AND later.transaction_ref = e.transaction_ref AND later.line = e.line
        AND later.revision > e.revision AND later.order_ref IS DISTINCT FROM e.order_ref))`;
const LABEL_DAY = sql`(s.created_at AT TIME ZONE 'Europe/London')::date`;

const nothing = (ads: boolean): ProfitSums => ({
  sales: { net: 0n, vat: 0n },
  refunds: { net: 0n, vat: 0n },
  fees: 0n,
  cogs: 0n,
  labels: 0n,
  adSpend: ads ? 0n : null,
});

/** Sums of rows by some key. `ads`: whether there is an Ads report at all. */
class Sums {
  readonly #by = new Map<string | null, ProfitSums>();
  readonly #ads: boolean;

  constructor(ads: boolean) {
    this.#ads = ads;
  }

  add(key: string | null, line: ProfitLine, net: bigint, vat: bigint): void {
    let sums = this.#by.get(key);
    if (sums === undefined) {
      sums = nothing(this.#ads);
      this.#by.set(key, sums);
    }
    if (line === 'sales' || line === 'refunds') {
      sums[line].net += net;
      sums[line].vat += vat;
    } else if (line === 'channel_fees') sums.fees += net;
    else if (line === 'ad_spend') sums.adSpend = (sums.adSpend ?? 0n) + net;
    else sums[line] += net;
  }

  money(key: string | null): ProfitMoney {
    return profitMoney(this.#by.get(key) ?? nothing(this.#ads));
  }

  keys(): (string | null)[] {
    return [...this.#by.keys()];
  }
}

const isEmpty = (m: ProfitMoney) =>
  [m.grossSales, m.refunds, m.outputVat, m.channelFees, m.adSpend ?? 0n, m.cogs, m.labelCost].every(
    (n) => n === 0n,
  );

export class ProfitRepository {
  readonly #db: Kysely<MainDb>;
  readonly #audit: AuditLog;
  readonly #now: () => Date;

  constructor(db: Kysely<MainDb>, options: { now?: () => Date } = {}) {
    this.#db = db;
    this.#audit = new AuditLog(db);
    this.#now = options.now ?? (() => new Date());
  }

  // ---- The period (PRF-1, PRF-2, PRF-5) --------------------------------------------------------

  summary(ctx: TenantContext, asked: Asked): Promise<ProfitSummary> {
    return withTenantTransaction(this.#db, ctx, async (trx) => {
      await forManyRows(trx);
      await requireCompany(trx, ctx, asked.companyId);
      const scope: FigureScope = { ctx, companyId: asked.companyId, range: asked.range };
      const now = await readDays(trx, scope);
      const then = await readDays(trx, { ...scope, range: asked.before });
      const { rows: companies } = await sql<{ id: string }>`
        SELECT id FROM app.companies c
         WHERE c.workspace_id = ${ctx.workspaceId}::uuid
           AND ${asked.companyId === undefined ? sql`true` : sql`c.id = ${asked.companyId}::uuid`}
         ORDER BY c.created_at, c.id`.execute(trx);
      return {
        companyIds: companies.map((c) => c.id),
        current: now.total,
        previous: then.total,
        series: now.series,
        beforeSeries: then.series,
        signals: {
          ...now.signals,
          ...(await readMissing(trx, scope)),
          adSpendProvisional: await adsProvisional(trx, scope, londonDate(this.#now())),
        },
      };
    });
  }

  /** HOME-1: the sales of the summary's series alone, a row for every day. */
  salesByDay(
    ctx: TenantContext,
    asked: { companyId: string | undefined; range: DayRange },
  ): Promise<SalesDay[]> {
    return withTenantTransaction(this.#db, ctx, async (trx) => {
      await forManyRows(trx);
      await requireCompany(trx, ctx, asked.companyId);
      const { series } = await readDays(trx, { ctx, ...asked }, ['sales']);
      return series.map(({ day, figures }) => ({
        day,
        orders: figures.orders,
        units: figures.units,
        grossSales: figures.grossSales,
      }));
    });
  }

  // ---- Breakdowns (PRF-3, PRF-4) ---------------------------------------------------------------

  /**
   * Every row, and together they are the summary. By SKU the largest sales first; the others by
   * name (EBAY-11). The row without an id is the last.
   */
  breakdown(
    ctx: TenantContext,
    asked: Asked & { by: ProfitBreakdownBy },
  ): Promise<ProfitBreakdownRow[]> {
    return withTenantTransaction(this.#db, ctx, async (trx) => {
      await forManyRows(trx);
      await requireCompany(trx, ctx, asked.companyId);
      const now: FigureScope = { ctx, companyId: asked.companyId, range: asked.range };
      const then: FigureScope = { ...now, range: asked.before };
      return asked.by === 'sku' ? bySku(trx, now, then) : byAccount(trx, now, then, asked.by);
    });
  }

  // ---- One order (PRF-6) -----------------------------------------------------------------------

  /** Everything the order ever earned and cost, on whatever day. */
  order(ctx: TenantContext, orderId: string): Promise<OrderProfit> {
    return withTenantTransaction(this.#db, ctx, (trx) => readOrder(trx, ctx, orderId));
  }

  // ---- Clusters (PRF-3) ------------------------------------------------------------------------

  /** By name, with the accounts the user can see; one without any of them is left out. */
  clusters(ctx: TenantContext): Promise<ProfitCluster[]> {
    return withTenantTransaction(this.#db, ctx, (trx) => readClusters(trx, ctx));
  }

  createCluster(
    ctx: TenantContext,
    by: FinanceActor,
    input: { name: string; accountIds: readonly string[] },
  ): Promise<ProfitCluster> {
    return withBoundTenant(this.#db, ctx, async (trx, bound) => {
      const id = randomUUID();
      const { rows } = await sql`
        INSERT INTO app.profit_clusters (workspace_id, id, name, created_at, updated_at)
        VALUES (${bound.workspaceId}::uuid, ${id}::uuid, ${input.name}, ${this.#now()}, ${this.#now()})
        ON CONFLICT (workspace_id, name_key) DO NOTHING RETURNING id`.execute(trx);
      if (rows.length === 0) throw new FinanceRefused('cluster_name_taken');
      await fillCluster(trx, bound, id, input.accountIds);
      await this.#audit.record(bound, {
        action: 'profit_cluster.created',
        ...by,
        entityId: id,
        after: { name: input.name, channel_account_ids: [...input.accountIds] },
      });
      return one(await readClusters(trx, bound, id));
    });
  }

  updateCluster(
    ctx: TenantContext,
    by: FinanceActor,
    id: string,
    input: { name: string; accountIds: readonly string[]; version: number },
  ): Promise<ProfitCluster> {
    return withBoundTenant(this.#db, ctx, async (trx, bound) => {
      const before = await lockCluster(trx, bound, id);
      if (before.version !== input.version) throw new FinanceRefused('version_conflict');
      await sql`
        UPDATE app.profit_clusters
           SET name = ${input.name}, version = version + 1, updated_at = ${this.#now()}
         WHERE workspace_id = ${bound.workspaceId}::uuid AND id = ${id}::uuid`
        .execute(trx)
        .catch((err: unknown) => {
          // The name is the only thing here that is unique.
          if (pgCode(err) === '23505') throw new FinanceRefused('cluster_name_taken');
          throw err;
        });
      await sql`
        DELETE FROM app.profit_cluster_accounts
         WHERE workspace_id = ${bound.workspaceId}::uuid AND cluster_id = ${id}::uuid`.execute(trx);
      await fillCluster(trx, bound, id, input.accountIds);
      await this.#audit.record(bound, {
        action: 'profit_cluster.changed',
        ...by,
        entityId: id,
        before: { name: before.name, channel_account_ids: before.accounts.map((a) => a.id) },
        after: { name: input.name, channel_account_ids: [...input.accountIds] },
      });
      return one(await readClusters(trx, bound, id));
    });
  }

  deleteCluster(ctx: TenantContext, by: FinanceActor, id: string): Promise<void> {
    return withBoundTenant(this.#db, ctx, async (trx, bound) => {
      const before = await lockCluster(trx, bound, id);
      await sql`
        DELETE FROM app.profit_clusters
         WHERE workspace_id = ${bound.workspaceId}::uuid AND id = ${id}::uuid`.execute(trx);
      await this.#audit.record(bound, {
        action: 'profit_cluster.deleted',
        ...by,
        entityId: id,
        before: { name: before.name, channel_account_ids: before.accounts.map((a) => a.id) },
      });
    });
  }
}

/**
 * For this transaction: a year is some 100,000 orders. Compiling takes longer than it saves, the
 * split sorts in memory, and rows from a parallel worker cost less than PostgreSQL thinks.
 */
async function forManyRows(trx: Trx): Promise<void> {
  await sql`SELECT set_config('jit', 'off', true), set_config('work_mem', '32MB', true),
                   set_config('parallel_tuple_cost', '0.005', true)`.execute(trx);
}

// ---- The period ------------------------------------------------------------------------------------

const inCompany = ({ companyId }: FigureScope) =>
  companyId === undefined ? sql`true` : sql`o.company_id = ${companyId}::uuid`;
const placedIn = (scope: FigureScope) => sql`o.workspace_id = ${scope.ctx.workspaceId}::uuid
  AND ${inCompany(scope)}
  AND o.tax_point_date BETWEEN ${scope.range.from}::date AND ${scope.range.to}::date`;

async function readDays(
  trx: Trx,
  scope: FigureScope,
  lines?: readonly ProfitLine[],
): Promise<{
  total: ProfitFigures;
  series: ProfitPoint[];
  signals: Pick<ProfitSignals, 'feesEstimated' | 'linesWithoutCogs' | 'linesWithProvisionalVat'>;
}> {
  const { rows } = await sql<{
    day: string;
    line: ProfitLine;
    net: string;
    vat: string;
    derived: boolean;
  }>`
    SELECT r.dated_on::text AS day, r.line, sum(r.net)::text AS net, sum(r.vat)::text AS vat,
           bool_or(r.derived) AS derived
      FROM ${profitRows(scope, lines)} GROUP BY r.dated_on, r.line`.execute(trx);
  // Two counts, not one `count(DISTINCT)`: PostgreSQL reads each in parallel.
  const { rows: sold } = await sql<
    Record<'day' | 'orders' | 'units' | 'uncosted' | 'unrated', string>
  >`
    SELECT s.day::text AS day, sum(s.orders)::text AS orders, sum(s.units)::text AS units,
           sum(s.uncosted)::text AS uncosted, sum(s.unrated)::text AS unrated
      FROM (SELECT o.tax_point_date AS day, count(*) AS orders, 0 AS units, 0 AS uncosted,
                   0 AS unrated
              FROM app.orders o
             WHERE ${placedIn(scope)} AND EXISTS (
               SELECT 1 FROM app.order_lines l
                WHERE l.workspace_id = o.workspace_id AND l.order_id = o.id AND ${SOLD})
             GROUP BY o.tax_point_date
            UNION ALL
            SELECT o.tax_point_date, 0, sum(l.quantity),
                   count(*) FILTER (WHERE l.cogs_pence IS NULL),
                   count(*) FILTER (WHERE l.vat_type IS NULL)
              FROM app.orders o
              JOIN app.order_lines l ON l.workspace_id = o.workspace_id AND l.order_id = o.id
             WHERE ${placedIn(scope)} AND ${SOLD} GROUP BY o.tax_point_date) s
     GROUP BY s.day`.execute(trx);
  const ads = await holdsAds(trx, scope);
  const days = new Sums(ads);
  const all = new Sums(ads);
  for (const r of rows) {
    days.add(r.day, r.line, BigInt(r.net), BigInt(r.vat));
    all.add(null, r.line, BigInt(r.net), BigInt(r.vat));
  }
  const counts = new Map(
    sold.map((r) => [r.day, { orders: Number(r.orders), units: Number(r.units) }]),
  );
  const series: ProfitPoint[] = [];
  const total = { orders: 0, units: 0 };
  for (let day = scope.range.from; day <= scope.range.to; day = addDays(day, 1)) {
    const count = counts.get(day) ?? { orders: 0, units: 0 };
    total.orders += count.orders;
    total.units += count.units;
    series.push({ day, figures: { ...count, ...days.money(day) } });
  }
  return {
    total: { ...total, ...all.money(null) },
    series,
    signals: {
      feesEstimated: rows.some((r) => r.line === 'channel_fees' && r.derived),
      linesWithoutCogs: sold.reduce((n, r) => n + Number(r.uncosted), 0),
      linesWithProvisionalVat: sold.reduce((n, r) => n + Number(r.unrated), 0),
    },
  };
}

/** PRF-5: the costs of the period that have not come yet. */
async function readMissing(
  trx: Trx,
  scope: FigureScope,
): Promise<Pick<ProfitSignals, 'ordersWithoutFees' | 'labelsWithoutCost'>> {
  const { rows: fees } = await sql<{ n: string }>`
    SELECT count(*)::text AS n FROM app.orders o
     WHERE ${placedIn(scope)} AND ${MARKETPLACE_ORDER} AND o.vat_recorded_at IS NOT NULL
       AND o.status <> 'cancelled' AND o.gross_pence > 0 AND NOT ${HAS_FEE}`.execute(trx);
  const { rows: labels } = await sql<{ n: string }>`
    SELECT count(*)::text AS n FROM app.shipments s
     WHERE s.workspace_id = ${scope.ctx.workspaceId}::uuid
       AND ${scope.companyId === undefined ? sql`true` : sql`s.company_id = ${scope.companyId}::uuid`}
       AND s.status = 'created' AND s.cost_pence IS NULL
       AND ${LABEL_DAY} BETWEEN ${scope.range.from}::date AND ${scope.range.to}::date`.execute(trx);
  return {
    ordersWithoutFees: Number(one(fees).n),
    labelsWithoutCost: Number(one(labels).n),
  };
}

// ---- Breakdowns ------------------------------------------------------------------------------------

interface Account {
  id: string;
  name: string;
  provider: string;
  companyId: string;
}

const byName = (a: { name: string; id: string }, b: { name: string; id: string }) =>
  a.name.localeCompare(b.name) || a.id.localeCompare(b.id);

/** Company, channel account and cluster: money alone, by name (PRF-4). */
async function byAccount(
  trx: Trx,
  now: FigureScope,
  then: FigureScope,
  by: Exclude<ProfitBreakdownBy, 'sku'>,
): Promise<ProfitBreakdownRow[]> {
  const accounts = await readAccounts(trx, now, by === 'channel_account');
  const clusters = by === 'cluster' ? await readClusters(trx, now.ctx) : [];
  const clusterOf = new Map(clusters.flatMap((c) => c.accounts.map((a) => [a.id, c.id])));
  const read = async (scope: FigureScope): Promise<Sums> => {
    // A label belongs to its orders, each with its share of the cost (SHP-9).
    const { rows } = await sql<{
      company_id: string;
      account_id: string;
      line: ProfitLine;
      net: string;
      vat: string;
    }>`
      SELECT r.company_id, coalesce(o.channel_account_id, r.channel_account_id) AS account_id, r.line,
             sum(CASE WHEN o.id IS NULL THEN r.net ELSE so.cost_share_pence END)::text AS net,
             sum(r.vat)::text AS vat
        FROM ${profitRows(scope)}
        LEFT JOIN app.shipment_orders so ON r.line = 'labels'
          AND so.workspace_id = ${scope.ctx.workspaceId}::uuid AND so.shipment_id = r.source_id
        LEFT JOIN app.orders o ON o.workspace_id = so.workspace_id AND o.id = so.order_id
       GROUP BY 1, 2, 3`.execute(trx);
    const sums = new Sums(await holdsAds(trx, scope));
    for (const r of rows) {
      const key =
        by === 'company'
          ? r.company_id
          : by === 'channel_account'
            ? r.account_id
            : (clusterOf.get(r.account_id) ?? null);
      sums.add(key, r.line, BigInt(r.net), BigInt(r.vat));
    }
    return sums;
  };
  const current = await read(now);
  const before = await read(then);

  const count = (inIt: (a: Account) => boolean) => accounts.filter(inIt).length;
  const plain = { title: null, provider: null, companyId: null, channelAccounts: null };
  let named: (Omit<ProfitBreakdownRow, 'figures' | 'beforeContribution' | 'units' | 'allocated'> & {
    id: string;
    name: string;
  })[];
  if (by === 'channel_account') {
    named = accounts.map((a) => ({ ...plain, ...a }));
  } else if (by === 'company') {
    const { rows } = await sql<{ id: string; name: string }>`
      SELECT id, trading_name AS name FROM app.companies
       WHERE workspace_id = ${now.ctx.workspaceId}::uuid`.execute(trx);
    named = rows.map((c) => ({
      ...plain,
      ...c,
      channelAccounts: count((a) => a.companyId === c.id),
    }));
  } else {
    named = clusters.map((c) => ({
      ...plain,
      id: c.id,
      name: c.name,
      channelAccounts: count((a) => clusterOf.get(a.id) === c.id),
    }));
  }
  const rest = {
    ...plain,
    id: null,
    name: null,
    channelAccounts: count((a) => !clusterOf.has(a.id)),
  };
  return [...named.sort(byName), rest].flatMap((r) => {
    const figures = current.money(r.id);
    const old = before.money(r.id);
    if (isEmpty(figures) && isEmpty(old)) return [];
    return [
      { ...r, units: null, figures, beforeContribution: old.contributionProfit, allocated: false },
    ];
  });
}

interface SkuSums {
  sums: Sums;
  units: Map<string | null, number>;
  allocated: Set<string | null>;
}

async function bySku(trx: Trx, now: FigureScope, then: FigureScope): Promise<ProfitBreakdownRow[]> {
  const current = await readSkus(trx, now);
  const before = await readSkus(trx, then);
  const ids = [
    ...new Set([...current.sums.keys(), ...current.units.keys(), ...before.sums.keys()]),
  ];
  const { rows: skus } = await sql<{ id: string; sku: string; title: string }>`
    SELECT id, sku, title FROM app.master_skus
     WHERE workspace_id = ${now.ctx.workspaceId}::uuid
       AND id = ANY (${ids.filter((id) => id !== null)}::uuid[])`.execute(trx);
  const found = new Map(skus.map((s) => [s.id, s]));
  return ids
    .flatMap((id): ProfitBreakdownRow[] => {
      const figures = current.sums.money(id);
      const old = before.sums.money(id);
      const units = current.units.get(id) ?? 0;
      if (isEmpty(figures) && isEmpty(old) && units === 0) return [];
      const sku = id === null ? undefined : found.get(id);
      return [
        {
          id,
          name: sku?.sku ?? null,
          title: sku?.title ?? null,
          provider: null,
          companyId: null,
          channelAccounts: null,
          units,
          figures,
          beforeContribution: old.contributionProfit,
          allocated: current.allocated.has(id),
        },
      ];
    })
    .sort((a, b) => {
      if (a.id === null || b.id === null) return a.id === b.id ? 0 : a.id === null ? 1 : -1;
      const more = b.figures.grossSales - a.figures.grossSales;
      return more === 0n ? (a.name ?? '').localeCompare(b.name ?? '') : more > 0n ? 1 : -1;
    });
}

/**
 * What one line gets of an amount of its piece: the rounded running total up to it, less the one
 * before it. So the lines add up to the amount, and each is within a penny of its fair part.
 * Without any weight the lines count the same. Whole numbers are much faster than `numeric`, and
 * two amounts under GBP 20m each cannot overflow them.
 */
const share = (amount: string, weight: string) => {
  const of = sql.ref(`w.${amount}`);
  const [all, to, own] = ['_all', '_to', ''].map((s) => sql.ref(`w.${weight}${s}`));
  const upTo = (part: RawBuilder<unknown>, whole: RawBuilder<unknown> | undefined) =>
    sql`sign(${of})::bigint * ((2 * abs(${of}) * ${part} + ${whole}) / (2 * ${whole}))`;
  const exact = (part: RawBuilder<unknown>) =>
    sql`round(${of}::numeric * ${part} / ${all})::bigint`;
  return sql`CASE WHEN w.n = 1 OR ${of} = 0 THEN ${of}
    WHEN ${all} <= 0 THEN ${upTo(sql`w.at`, sql`w.n`)} - ${upTo(sql`(w.at - 1)`, sql`w.n`)}
    WHEN abs(${of}) < 2000000000 AND ${all} < 2000000000
      THEN ${upTo(sql`${to}`, all)} - ${upTo(sql`(${to} - ${own})`, all)}
    ELSE ${exact(sql`${to}`)} - ${exact(sql`(${to} - ${own})`)} END`;
};

/** What was paid for the line `l`, with its VAT. */
const PAID = sql`(l.line_gross_pence - l.discount_pence + l.shipping_pence)`;

/**
 * What each line got back, of a range's refunds on orders where a refund of any day names a line. Every
 * refund of those orders is read, because what a line still has depends on the ones before. An order
 * whose refunds all name nothing is not here: it goes by net sales (ADR-122 6).
 */
async function readRefundLines(
  trx: Trx,
  scope: FigureScope,
): Promise<{ refunds: string[]; lines: string[]; got: string[] }> {
  const { rows } = await sql<{
    order_id: string;
    lines: { id: string; paid: number }[];
    refunds: { id: string; amount: number; named: { line: string; amount: number }[] }[];
  }>`
    WITH named AS (
      SELECT DISTINCT f.order_id
        FROM app.refunds f
        JOIN app.orders o ON o.workspace_id = f.workspace_id AND o.id = f.order_id
       WHERE f.workspace_id = ${scope.ctx.workspaceId}::uuid AND ${inCompany(scope)}
         AND f.tax_point_date BETWEEN ${scope.range.from}::date AND ${scope.range.to}::date
         AND EXISTS (SELECT 1 FROM app.refunds x
                       JOIN app.refund_lines b ON b.workspace_id = x.workspace_id AND b.refund_id = x.id
                      WHERE x.workspace_id = f.workspace_id AND x.order_id = f.order_id
                        AND b.amount_pence > 0))
    SELECT n.order_id, l.lines, r.refunds
      FROM named n
      CROSS JOIN LATERAL (
        SELECT jsonb_agg(jsonb_build_object('id', l.id, 'paid', ${PAID}) ORDER BY l.line_no) AS lines
          FROM app.order_lines l
         WHERE l.workspace_id = ${scope.ctx.workspaceId}::uuid AND l.order_id = n.order_id
           AND l.removed_at IS NULL) l
      CROSS JOIN LATERAL (
        SELECT jsonb_agg(jsonb_build_object('id', f.id, 'amount', f.amount_pence, 'named', coalesce((
                 SELECT jsonb_agg(jsonb_build_object('line', b.order_line_id, 'amount', b.amount_pence))
                   FROM app.refund_lines b
                  WHERE b.workspace_id = f.workspace_id AND b.refund_id = f.id), '[]'))
                 -- Two of one moment: the one that names a line first, so the answer is always the same.
                 ORDER BY f.refunded_at, NOT EXISTS (
                   SELECT 1 FROM app.refund_lines b WHERE b.workspace_id = f.workspace_id
                      AND b.refund_id = f.id AND b.amount_pence > 0), f.external_refund_id) AS refunds
          FROM app.refunds f
         WHERE f.workspace_id = ${scope.ctx.workspaceId}::uuid AND f.order_id = n.order_id) r
     WHERE l.lines IS NOT NULL`.execute(trx);
  const out = { refunds: [] as string[], lines: [] as string[], got: [] as string[] };
  for (const o of rows) {
    const lines = o.lines.map((l) => ({ id: l.id, paid: BigInt(l.paid) }));
    const refunds = o.refunds.map((r): RefundOnLines => ({
      id: r.id,
      amount: BigInt(r.amount),
      named: r.named.map((n) => ({ line: n.line, amount: BigInt(n.amount) })),
    }));
    const got = refundLines(lines, refunds);
    for (const r of refunds) {
      const amounts = got.get(r.id) ?? [];
      // Nothing left on any line, and it names none: it goes by net sales, as a sale does.
      if (amounts.every((amount) => amount === 0n)) continue;
      amounts.forEach((amount, i) => {
        out.refunds.push(r.id);
        out.lines.push(lines[i]?.id ?? '');
        out.got.push(String(amount));
      });
    }
  }
  return out;
}

/**
 * The rows of a range by Master SKU. A sale, an order's fees and its share of a label are split over
 * the order's lines by net sales; the refunds of an order where one names a line, by what each line got
 * back. COGS has its SKU already. Whatever has no line, or a line without a SKU, is the row without one.
 */
async function readSkus(trx: Trx, scope: FigureScope): Promise<SkuSums> {
  const ws = sql`${scope.ctx.workspaceId}::uuid`;
  const back = await readRefundLines(trx, scope);
  const { rows } = await sql<{
    sku_id: string | null;
    sale: boolean;
    net: string;
    vat: string;
    fees: string;
    labels: string;
    cogs: string;
    allocated: boolean;
  }>`
    WITH amount AS (
      SELECT CASE WHEN r.kind = 'refund' THEN f.order_id ELSE r.source_id END AS order_id,
             f.id AS part_id, NULL::uuid[] AS line_ids, r.net, r.vat, 0::bigint AS fees,
             0::bigint AS labels
        FROM ${profitRows(scope, ['sales', 'refunds'])}
        LEFT JOIN app.refunds f ON r.kind = 'refund' AND f.workspace_id = ${ws} AND f.id = r.source_id
      UNION ALL
      SELECT o.id, NULL, NULL, 0, 0, r.net, 0
        FROM ${profitRows(scope, ['channel_fees'])}
        LEFT JOIN app.orders o ON r.kind = 'channel_fee' AND o.workspace_id = ${ws}
          AND o.channel_account_id = r.channel_account_id AND o.external_order_id = r.reference
      UNION ALL
      SELECT so.order_id, CASE WHEN so.line_ids IS NOT NULL THEN so.shipment_id END, so.line_ids,
             0, 0, 0, coalesce(so.cost_share_pence, r.net)
        FROM ${profitRows(scope, ['labels'])}
        LEFT JOIN app.shipment_orders so ON so.workspace_id = ${ws} AND so.shipment_id = r.source_id
    ), piece AS (
      -- One for the order itself, one for each refund and each part shipment.
      SELECT a.order_id, a.part_id, any_value(a.line_ids) AS line_ids, sum(a.net)::bigint AS net,
             sum(a.vat)::bigint AS vat, sum(a.fees)::bigint AS fees, sum(a.labels)::bigint AS labels
        FROM amount a GROUP BY a.order_id, a.part_id
    ), line AS (
      -- A refund in "back" goes by what each line got back (in hundredths of a penny, at the
      -- line's own VAT); all else by net sales and by VAT.
      SELECT p.order_id, p.part_id, p.net, p.vat, p.fees, p.labels, l.master_sku_id AS sku_id,
             l.line_no,
             CASE WHEN b.got IS NULL THEN v.paid - l.vat_pence
                  ELSE coalesce(b.got * 100 * (v.paid - l.vat_pence) / nullif(v.paid, 0), 0)
             END AS by_net,
             CASE WHEN b.got IS NULL THEN l.vat_pence
                  ELSE coalesce(b.got * 100 * l.vat_pence / nullif(v.paid, 0), 0)
             END AS by_vat
        FROM piece p
        LEFT JOIN app.order_lines l ON l.workspace_id = ${ws} AND l.order_id = p.order_id
          AND l.removed_at IS NULL AND (p.line_ids IS NULL OR l.id = ANY (p.line_ids))
        CROSS JOIN LATERAL (SELECT ${PAID} AS paid) v
        LEFT JOIN unnest(${back.refunds}::uuid[], ${back.lines}::uuid[], ${back.got}::bigint[])
          AS b (refund_id, line_id, got) ON b.refund_id = p.part_id AND b.line_id = l.id
    ), w AS (
      SELECT x.*, count(*) OVER k AS n, row_number() OVER o AS at,
             (sum(x.by_net) OVER k)::bigint AS by_net_all, (sum(x.by_net) OVER o)::bigint AS by_net_to,
             (sum(x.by_vat) OVER k)::bigint AS by_vat_all, (sum(x.by_vat) OVER o)::bigint AS by_vat_to
        FROM line x
      WINDOW k AS (PARTITION BY x.order_id, x.part_id), o AS (k ORDER BY x.line_no)
    )
    SELECT w.sku_id, w.part_id IS NULL AS sale, sum(${share('net', 'by_net')})::text AS net,
           sum(${share('vat', 'by_vat')})::text AS vat,
           sum(${share('fees', 'by_net')})::text AS fees,
           sum(${share('labels', 'by_net')})::text AS labels,
           '0' AS cogs, bool_or(w.n > 1 AND (w.fees <> 0 OR w.labels <> 0)) AS allocated
      FROM w GROUP BY w.sku_id, w.part_id IS NULL
    UNION ALL
    SELECT r.sku_id, true, '0', '0', '0', '0', sum(r.net)::text, false
      FROM ${profitRows(scope, ['cogs'])} GROUP BY r.sku_id`.execute(trx);
  const sums = new Sums(await holdsAds(trx, scope));
  const allocated = new Set<string | null>();
  for (const r of rows) {
    sums.add(r.sku_id, r.sale ? 'sales' : 'refunds', BigInt(r.net), BigInt(r.vat));
    sums.add(r.sku_id, 'channel_fees', BigInt(r.fees), 0n);
    sums.add(r.sku_id, 'labels', BigInt(r.labels), 0n);
    sums.add(r.sku_id, 'cogs', BigInt(r.cogs), 0n);
    if (r.allocated) allocated.add(r.sku_id);
  }
  for (const r of await adSpendBySku(trx, scope)) sums.add(r.sku_id, 'ad_spend', r.spend, 0n);
  const { rows: units } = await sql<{ sku_id: string | null; units: string }>`
    SELECT l.master_sku_id AS sku_id, sum(l.quantity)::text AS units
      FROM app.orders o
      JOIN app.order_lines l ON l.workspace_id = o.workspace_id AND l.order_id = o.id
     WHERE ${placedIn(scope)} AND ${SOLD} GROUP BY l.master_sku_id`.execute(trx);
  return { sums, units: new Map(units.map((u) => [u.sku_id, Number(u.units)])), allocated };
}

/** AD-6: the SKU of an advertised product is its listing's, in the profile's seller account. */
const PRODUCT_SKU = sql`JOIN app.ads_profiles p ON p.workspace_id = d.workspace_id AND p.id = d.profile_id
  JOIN app.listings i ON i.workspace_id = d.workspace_id
    AND i.channel_account_id = p.amazon_account_id AND i.external_sku = d.seller_sku
    AND i.master_sku_id IS NOT NULL`;

/**
 * AD-6: what the report on advertised products names, and the rest of the campaigns' spend in the row
 * without a SKU: Sponsored Brands, a product without a listing, a listing without a SKU.
 */
async function adSpendBySku(
  trx: Trx,
  scope: FigureScope,
): Promise<{ sku_id: string | null; spend: bigint }[]> {
  const { rows } = await sql<{ sku_id: string | null; spend: string }>`
    WITH campaign AS (
      SELECT d.workspace_id, d.profile_id, d.day, d.campaign_id, d.spend_pence
        FROM app.ads_campaign_days d
        JOIN app.ads_profiles p ON p.workspace_id = d.workspace_id AND p.id = d.profile_id
         AND ${ADS_COUNTS}
       WHERE d.workspace_id = ${scope.ctx.workspaceId}::uuid
         AND ${scope.companyId === undefined ? sql`true` : sql`d.company_id = ${scope.companyId}::uuid`}
         AND d.day BETWEEN ${scope.range.from}::date AND ${scope.range.to}::date
    ), product AS (
      SELECT i.master_sku_id AS sku_id, sum(d.spend_pence) AS spend
        FROM app.ads_product_days d
        JOIN campaign c ON c.workspace_id = d.workspace_id AND c.profile_id = d.profile_id
          AND c.day = d.day AND c.campaign_id = d.campaign_id
        ${PRODUCT_SKU}
       GROUP BY i.master_sku_id
    )
    SELECT sku_id, spend::text AS spend FROM product
    UNION ALL
    SELECT NULL, (coalesce((SELECT sum(spend_pence) FROM campaign), 0)
                - coalesce((SELECT sum(spend) FROM product), 0))::text`.execute(trx);
  return rows
    .map((r) => ({ sku_id: r.sku_id, spend: BigInt(r.spend) }))
    .filter((r) => r.spend !== 0n);
}

// ---- One order -------------------------------------------------------------------------------------

/**
 * AD-6: each SKU's advert spend of the order's day in its seller account, by the units sold that day.
 * Null when the day's report on advertised products is not held for that account.
 */
async function adEstimate(trx: Trx, ctx: TenantContext, orderId: string): Promise<bigint | null> {
  const { rows } = await sql<{ amount: string }>`
    WITH placed AS (
      SELECT o.workspace_id, o.id, o.channel_account_id, o.tax_point_date AS day
        FROM app.orders o
       WHERE o.workspace_id = ${ctx.workspaceId}::uuid AND o.id = ${orderId}::uuid
         AND EXISTS (
           SELECT 1 FROM app.ads_profiles p
             JOIN app.ads_coverage c ON c.workspace_id = p.workspace_id AND c.profile_id = p.id
              AND c.dataset = 'products'
            WHERE p.workspace_id = o.workspace_id AND p.amazon_account_id = o.channel_account_id
              AND ${ADS_COUNTS}
              AND o.tax_point_date BETWEEN c.from_day AND c.to_day)
    ), sold AS (
      SELECT l.master_sku_id AS sku_id, sum(l.quantity) AS units,
             coalesce(sum(l.quantity) FILTER (WHERE o.id = x.id), 0) AS here
        FROM placed x
        JOIN app.orders o ON o.workspace_id = x.workspace_id
          AND o.channel_account_id = x.channel_account_id AND o.tax_point_date = x.day
        JOIN app.order_lines l ON l.workspace_id = o.workspace_id AND l.order_id = o.id
       WHERE ${SOLD} AND l.master_sku_id IS NOT NULL
       GROUP BY l.master_sku_id
    ), spent AS (
      SELECT i.master_sku_id AS sku_id, sum(d.spend_pence) AS spend
        FROM placed x
        JOIN app.ads_profiles own ON own.workspace_id = x.workspace_id
          AND own.amazon_account_id = x.channel_account_id
        JOIN app.ads_product_days d ON d.workspace_id = own.workspace_id
          AND d.profile_id = own.id AND d.day = x.day
        ${PRODUCT_SKU} AND ${ADS_COUNTS}
       GROUP BY i.master_sku_id
    )
    SELECT round(coalesce((SELECT sum(s.spend * t.here / t.units)
                             FROM spent s JOIN sold t ON t.sku_id = s.sku_id), 0))::text AS amount
      FROM placed`.execute(trx);
  const [found] = rows;
  return found === undefined ? null : BigInt(found.amount);
}

async function readOrder(trx: Trx, ctx: TenantContext, orderId: string): Promise<OrderProfit> {
  const ws = sql`${ctx.workspaceId}::uuid`;
  const { rows: orders } = await sql<{
    reference: string;
    account_id: string;
    fees_due: boolean;
    marketplace: boolean;
    without_cogs: string;
    provisional: string;
  }>`
    SELECT o.external_order_id AS reference, o.channel_account_id AS account_id,
           ${MARKETPLACE_ORDER} AND o.vat_recorded_at IS NOT NULL AND o.status <> 'cancelled'
             AND o.gross_pence > 0 AND NOT ${HAS_FEE} AS fees_due,
           coalesce(m.marketplace, false) AS marketplace,
           (SELECT count(*) FROM app.order_lines l
             WHERE l.workspace_id = o.workspace_id AND l.order_id = o.id AND ${SOLD}
               AND l.cogs_pence IS NULL)::text AS without_cogs,
           (SELECT count(*) FROM app.order_lines l
             WHERE l.workspace_id = o.workspace_id AND l.order_id = o.id AND ${SOLD}
               AND l.vat_type IS NULL)::text AS provisional
      FROM app.orders o ${marketplaceSetting(ctx)}
     WHERE o.workspace_id = ${ws} AND o.id = ${orderId}::uuid`.execute(trx);
  const [order] = orders;
  if (order === undefined) throw new FinanceRefused('not_found');

  const scope: FigureScope = { ctx, companyId: undefined, range: FOREVER };
  const { rows } = await sql<{
    line: ProfitLine;
    net: string;
    vat: string;
    derived: boolean;
  }>`
    SELECT r.line, sum(r.net)::text AS net, sum(r.vat)::text AS vat, bool_or(r.derived) AS derived
      FROM ${profitRows(scope, ['sales', 'refunds', 'channel_fees'])}
     WHERE r.channel_account_id = ${order.account_id}::uuid AND r.reference = ${order.reference}
     GROUP BY r.line`.execute(trx);
  // PRF-6: the SKU's own purchase VAT rate, else the rate it was sold at.
  const { rows: cogs } = await sql<{ cost: string; rate_bp: string }>`
    SELECT sum(r.net)::text AS cost,
           coalesce(s.purchase_vat_rate_bp, l.vat_rate_bp, l.provisional_rate_bp)::text AS rate_bp
      FROM ${profitRows(scope, ['cogs'])}
      LEFT JOIN app.refund_lines b ON b.workspace_id = ${ws}
        AND b.id = CASE WHEN r.kind = 'refund' THEN substr(r.id, 6)::uuid END
      JOIN app.order_lines l ON l.workspace_id = ${ws}
        AND l.id = CASE WHEN r.kind = 'refund' THEN b.order_line_id ELSE r.id::uuid END
      LEFT JOIN app.master_skus s ON s.workspace_id = ${ws} AND s.id = l.master_sku_id
     WHERE r.channel_account_id = ${order.account_id}::uuid AND r.reference = ${order.reference}
     GROUP BY 2`.execute(trx);
  const { rows: labels } = await sql<{ cost: string | null; rate_bp: string | null }>`
    SELECT so.cost_share_pence::text AS cost, s.vat_rate_bp::text AS rate_bp
      FROM app.shipment_orders so
      JOIN app.shipments s ON s.workspace_id = so.workspace_id AND s.id = so.shipment_id
     WHERE so.workspace_id = ${ws} AND so.order_id = ${orderId}::uuid AND s.status = 'created'`.execute(
    trx,
  );

  const total = (...lines: ProfitLine[]) =>
    rows
      .filter((r) => lines.includes(r.line))
      .reduce((t, r) => ({ net: t.net + BigInt(r.net), vat: t.vat + BigInt(r.vat) }), {
        net: 0n,
        vat: 0n,
      });
  const priced = labels.flatMap(({ cost, rate_bp }): CostAtRate[] =>
    cost === null ? [] : [{ cost: BigInt(cost), rateBp: Number(rate_bp) }],
  );
  const card = orderProfitCard({
    sales: total('sales', 'refunds'),
    fees: order.fees_due ? null : total('channel_fees'),
    labels: priced,
    cogs: cogs.map((c) => ({ cost: BigInt(c.cost), rateBp: Number(c.rate_bp) })),
  });
  const estimate = await adEstimate(trx, ctx, orderId);
  return {
    ...card,
    adSpendEstimate:
      estimate === null ? null : { amount: estimate, profitAfter: card.profit.exVat - estimate },
    signals: {
      feesEstimated: rows.some((r) => r.line === 'channel_fees' && r.derived),
      feesMissing: order.fees_due,
      linesWithoutCogs: Number(order.without_cogs),
      labelsWithoutCost: labels.length - priced.length,
      vatProvisional: order.provisional !== '0',
      marketplaceVat: order.marketplace,
    },
  };
}

// ---- Clusters --------------------------------------------------------------------------------------

/** `ads`: also Ads accounts, whose spend has a row of its own while no seller account is named. */
async function readAccounts(
  trx: Trx,
  { ctx, companyId }: FigureScope,
  ads = false,
): Promise<Account[]> {
  const { rows } = await sql<{ id: string; name: string; provider: string; company_id: string }>`
    SELECT a.id, a.display_name AS name, a.provider, a.company_id FROM app.channel_accounts a
     WHERE a.workspace_id = ${ctx.workspaceId}::uuid
       AND a.provider = ANY (${['amazon', 'ebay', 'website', ...(ads ? ['amazon_ads'] : [])]}::text[])
       AND ${companyId === undefined ? sql`true` : sql`a.company_id = ${companyId}::uuid`}`.execute(
    trx,
  );
  return rows.map(({ company_id, ...a }) => ({ ...a, companyId: company_id }));
}

async function readClusters(trx: Trx, ctx: TenantContext, id?: string): Promise<ProfitCluster[]> {
  const { rows } = await sql<{
    id: string;
    name: string;
    version: string;
    account_id: string;
    account: string;
    provider: string;
    company_id: string;
  }>`
    SELECT c.id, c.name, c.version::text AS version, a.id AS account_id, a.display_name AS account,
           a.provider, a.company_id
      FROM app.profit_clusters c
      JOIN app.profit_cluster_accounts m ON m.workspace_id = c.workspace_id AND m.cluster_id = c.id
      JOIN app.channel_accounts a ON a.workspace_id = m.workspace_id AND a.id = m.channel_account_id
     WHERE c.workspace_id = ${ctx.workspaceId}::uuid
       AND ${id === undefined ? sql`true` : sql`c.id = ${id}::uuid`}`.execute(trx);
  const clusters = new Map<string, ProfitCluster>();
  for (const r of rows) {
    const c = clusters.get(r.id) ?? {
      id: r.id,
      name: r.name,
      accounts: [],
      version: Number(r.version),
    };
    c.accounts.push({
      id: r.account_id,
      name: r.account,
      provider: r.provider,
      companyId: r.company_id,
    });
    clusters.set(r.id, c);
  }
  for (const c of clusters.values()) c.accounts.sort(byName);
  return [...clusters.values()].sort(byName);
}

/** The cluster as it is; nobody else changes it until the end of the transaction. */
async function lockCluster(trx: Trx, ctx: TenantContext, id: string): Promise<ProfitCluster> {
  const { rows } = await sql<{ name: string; version: string }>`
    SELECT name, version::text AS version FROM app.profit_clusters
     WHERE workspace_id = ${ctx.workspaceId}::uuid AND id = ${id}::uuid FOR UPDATE`.execute(trx);
  const [found] = rows;
  if (found === undefined) throw new FinanceRefused('not_found');
  const [full] = await readClusters(trx, ctx, id);
  // Its last account can have gone with a deletion.
  return full ?? { id, name: found.name, version: Number(found.version), accounts: [] };
}

/** An account of another cluster is refused, also when two people save at the same time. */
async function fillCluster(
  trx: Trx,
  ctx: TenantContext,
  id: string,
  accountIds: readonly string[],
): Promise<void> {
  const accounts = new Map(
    (await readAccounts(trx, { ctx, companyId: undefined, range: FOREVER })).map((a) => [a.id, a]),
  );
  const rows: RawBuilder<unknown>[] = accountIds.map((accountId) => {
    const account = accounts.get(accountId);
    if (account === undefined) throw new FinanceRefused('not_found');
    return sql`(${ctx.workspaceId}::uuid, ${accountId}::uuid, ${account.companyId}::uuid, ${id}::uuid)`;
  });
  const { rows: added } = await sql`
    INSERT INTO app.profit_cluster_accounts (workspace_id, channel_account_id, company_id, cluster_id)
    VALUES ${sql.join(rows)} ON CONFLICT DO NOTHING RETURNING channel_account_id`.execute(trx);
  if (added.length !== accountIds.length) throw new FinanceRefused('in_another_cluster');
}
