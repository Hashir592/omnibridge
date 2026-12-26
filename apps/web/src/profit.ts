import { randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';
import { pageOffset, pageResult } from '@omnibridge/contract';
import type { profitRoutes } from '@omnibridge/contract';
import {
  ApiError,
  comparedRange,
  formatPounds,
  londonDate,
  pence,
  profitRange,
  type CardLine,
  type DayRange,
  type ProfitCompare,
  type ProfitMoney,
  type ProfitPreset,
} from '@omnibridge/core';
import type {
  AuditLog,
  FinanceActor,
  ProfitBreakdownBy,
  ProfitBreakdownRow,
  ProfitCluster,
  ProfitFigures,
  ProfitPoint,
  ProfitRepository,
} from '@omnibridge/db';
import type { Handlers } from './contract.ts';
import { csv, type Table } from './finance-reports.ts';
import { given, refused } from './finance.ts';

/*
 * M20 Sales & Profit (T-2001: PRF-1 to PRF-6). Company scope is row-level security, as in Finance;
 * a day is a London day.
 */

export interface ProfitOptions {
  repo: ProfitRepository;
  audit: Pick<AuditLog, 'record'>;
  now?: () => Date;
}

const notFound = () => Promise.reject(new ApiError({ status: 404, code: 'not_found' }));

const money = (m: ProfitMoney) => ({
  gross_sales_pence: Number(m.grossSales),
  refunds_pence: Number(m.refunds),
  output_vat_pence: Number(m.outputVat),
  channel_fees_pence: Number(m.channelFees),
  // PRF-5: without an Ads account it is not connected, which is not 0.
  ad_spend_pence: m.adSpend === null ? null : Number(m.adSpend),
  cogs_pence: Number(m.cogs),
  label_cost_pence: Number(m.labelCost),
  contribution_profit_pence: Number(m.contributionProfit),
  margin_bp: m.marginBp,
});
const figures = (f: ProfitFigures) => ({ orders: f.orders, units: f.units, ...money(f) });
const point = (p: ProfitPoint) => ({ day: p.day, figures: figures(p.figures) });

const row = (r: ProfitBreakdownRow) => ({
  id: r.id,
  name: r.name,
  title: r.title,
  provider: r.provider as 'amazon' | 'amazon_ads' | 'ebay' | 'website' | null,
  company_id: r.companyId,
  channel_accounts: r.channelAccounts,
  units: r.units,
  figures: money(r.figures),
  before_contribution_profit_pence: Number(r.beforeContribution),
  allocated: r.allocated,
});

const cluster = (c: ProfitCluster) => ({
  id: c.id,
  name: c.name,
  channel_accounts: c.accounts.map((a) => ({
    id: a.id,
    name: a.name,
    provider: a.provider as 'amazon' | 'ebay' | 'website',
    company_id: a.companyId,
  })),
  version: c.version,
});

const cardLine = (l: CardLine) => ({
  ex_vat_pence: Number(l.exVat),
  vat_pence: Number(l.vat),
  inc_vat_pence: Number(l.incVat),
});

const CHANNEL: Record<string, string> = {
  amazon: 'Amazon',
  amazon_ads: 'Amazon Ads',
  ebay: 'eBay',
  website: 'Website',
};
const REST: Record<ProfitBreakdownBy, string> = {
  company: '',
  channel_account: 'Not linked to an account',
  sku: 'Not linked to a SKU',
  cluster: 'Not in a cluster',
};

/** PRF-4: money and margin, in the order of the screen. */
function breakdownTable(
  by: ProfitBreakdownBy,
  rows: readonly ProfitBreakdownRow[],
  company: (id: string | null) => string,
): Table {
  const pounds = (v: bigint) => formatPounds(pence(v));
  const own: Record<ProfitBreakdownBy, [string[], (r: ProfitBreakdownRow) => string[]]> = {
    company: [['name'], (r) => [r.name ?? '']],
    channel_account: [
      ['name', 'channel', 'company'],
      (r) => [
        r.name ?? REST.channel_account,
        CHANNEL[r.provider ?? ''] ?? '',
        company(r.companyId),
      ],
    ],
    sku: [
      ['name', 'title', 'units'],
      (r) => [r.name ?? REST.sku, r.title ?? '', String(r.units ?? 0)],
    ],
    cluster: [['name'], (r) => [r.name ?? REST.cluster]],
  };
  const [header, cells] = own[by];
  return {
    header: [
      ...header,
      'gross_sales',
      'refunds',
      'output_vat',
      'channel_fees',
      'ad_spend',
      'cogs',
      'labels',
      'contribution_profit',
      'margin',
      'previous_contribution_profit',
      'allocated_estimate',
    ],
    rows: rows.map((r) => [
      ...cells(r),
      pounds(r.figures.grossSales),
      pounds(r.figures.refunds),
      pounds(r.figures.outputVat),
      pounds(r.figures.channelFees),
      r.figures.adSpend === null ? 'Not connected' : pounds(r.figures.adSpend),
      pounds(r.figures.cogs),
      pounds(r.figures.labelCost),
      pounds(r.figures.contributionProfit),
      // Basis points have two decimals, as pence do.
      r.figures.marginBp === null ? '' : `${pounds(BigInt(r.figures.marginBp))}%`,
      pounds(r.beforeContribution),
      r.allocated ? 'Yes' : 'No',
    ]),
  };
}

interface PeriodQuery {
  company_id?: string | undefined;
  period: ProfitPreset | 'custom';
  from?: string | undefined;
  to?: string | undefined;
  compare: ProfitCompare;
}

/** Without its options every route answers 404. */
export function profitHandlers(options?: ProfitOptions): Handlers<typeof profitRoutes> {
  if (options === undefined) {
    return {
      getProfitSummary: notFound,
      listProfitBreakdown: notFound,
      exportProfitBreakdown: notFound,
      listProfitClusters: notFound,
      createProfitCluster: notFound,
      updateProfitCluster: notFound,
      deleteProfitCluster: notFound,
      getOrderProfit: notFound,
    };
  }
  const { repo, audit, now = () => new Date() } = options;
  const by = (session: { userId: string }, request: { ip: string }): FinanceActor => ({
    actor: { kind: 'user', userId: session.userId },
    ip: request.ip,
  });
  const asked = (q: PeriodQuery) => {
    const range: DayRange =
      q.period === 'custom'
        ? { from: q.from ?? '', to: q.to ?? '' } // The contract asks for both.
        : profitRange(q.period, londonDate(now()));
    return {
      ...given({ companyId: q.company_id }),
      range,
      before: comparedRange(range, q.compare),
    };
  };

  return {
    getProfitSummary: async ({ tenant, query }) => {
      const period = asked(query);
      const s = await repo.summary(tenant, period).catch(refused);
      return {
        status: 200,
        body: {
          company_ids: s.companyIds,
          range: period.range,
          before_range: period.before,
          current: figures(s.current),
          before: figures(s.previous),
          series: s.series.map(point),
          before_series: s.beforeSeries.map(point),
          signals: {
            fees_estimated: s.signals.feesEstimated,
            orders_without_fees: s.signals.ordersWithoutFees,
            lines_without_cogs: s.signals.linesWithoutCogs,
            labels_without_cost: s.signals.labelsWithoutCost,
            lines_with_provisional_vat: s.signals.linesWithProvisionalVat,
            ad_spend_provisional: s.signals.adSpendProvisional,
          },
        },
      };
    },
    listProfitBreakdown: async ({ tenant, query }) => {
      const rows = await repo.breakdown(tenant, { ...asked(query), by: query.by }).catch(refused);
      const offset = pageOffset(query);
      return {
        status: 200,
        body: await pageResult({
          items: rows.slice(offset, offset + query.limit).map(row),
          page: query.page,
          limit: query.limit,
          countUpTo: (n) => Promise.resolve(Math.min(rows.length, n)),
        }),
      };
    },
    exportProfitBreakdown: async ({ tenant, session, request, query }) => {
      const period = { ...asked(query), by: query.by };
      const rows = await repo.breakdown(tenant, period).catch(refused);
      const names = new Map(
        query.by === 'channel_account'
          ? (await repo.breakdown(tenant, { ...period, by: 'company' })).map((c) => [c.id, c.name])
          : [],
      );
      const bytes = csv(breakdownTable(query.by, rows, (id) => names.get(id) ?? ''));
      await audit.record(tenant, {
        action: 'export.created',
        ...by(session, request),
        entityId: randomUUID(),
        after: { kind: `profit:${query.by}`, row_count: rows.length },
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
    listProfitClusters: async ({ tenant }) => ({
      status: 200,
      body: { items: (await repo.clusters(tenant)).map(cluster) },
    }),
    createProfitCluster: async ({ tenant, session, request, body }) => ({
      status: 201,
      body: cluster(
        await repo
          .createCluster(tenant, by(session, request), {
            name: body.name,
            accountIds: body.channel_account_ids,
          })
          .catch(refused),
      ),
    }),
    updateProfitCluster: async ({ tenant, session, request, params, body }) => ({
      status: 200,
      body: cluster(
        await repo
          .updateCluster(tenant, by(session, request), params.clusterId, {
            name: body.name,
            accountIds: body.channel_account_ids,
            version: body.expected_version,
          })
          .catch(refused),
      ),
    }),
    deleteProfitCluster: async ({ tenant, session, request, params }) => {
      await repo.deleteCluster(tenant, by(session, request), params.clusterId).catch(refused);
      return { status: 204, body: null };
    },
    getOrderProfit: async ({ tenant, params }) => {
      const p = await repo.order(tenant, params.orderId).catch(refused);
      return {
        status: 200,
        body: {
          order_id: params.orderId,
          sales: cardLine(p.sales),
          channel_fees: p.channelFees && cardLine(p.channelFees),
          label_cost: p.labelCost && cardLine(p.labelCost),
          cogs: p.cogs && cardLine(p.cogs),
          profit: cardLine(p.profit),
          margin_bp: p.marginBp,
          ad_spend_estimate: p.adSpendEstimate && {
            amount_pence: Number(p.adSpendEstimate.amount),
            profit_after_pence: Number(p.adSpendEstimate.profitAfter),
          },
          signals: {
            fees_estimated: p.signals.feesEstimated,
            fees_missing: p.signals.feesMissing,
            lines_without_cogs: p.signals.linesWithoutCogs,
            labels_without_cost: p.signals.labelsWithoutCost,
            vat_provisional: p.signals.vatProvisional,
            marketplace_vat: p.signals.marketplaceVat,
          },
        },
      };
    },
  };
}
