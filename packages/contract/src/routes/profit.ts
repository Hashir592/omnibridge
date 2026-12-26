import { z } from 'zod';
import { FileDownloadSchema } from '../download.ts';
import { pagedOf, pageQuery } from '../pages.ts';
import { defineRoute } from '../route.ts';
import { ProviderSchema } from './connections.ts';
import { FINANCE_RANGE_MAX_DAYS } from './finance-figures.ts';

/*
 * M20 Sales & Profit (T-2001: PRF-1 to PRF-6, ADR-115 8).
 *
 * - The figures are the rows of the Finance P&L (T-1702) on the COGS basis, so both agree to the
 *   penny for the same companies and dates. Overheads are only in the P&L (PRF-2).
 * - Money is integer pence, signed. Costs are positive here and taken off. Days are London days.
 * - No `company_id` means combined: the user's permitted companies only.
 * - PRF-4, EBAY-11: a breakdown holds money and margin, nothing else that compares channels: no
 *   share, no rank, no count of orders. Channel accounts, companies and clusters come by name.
 */

const profitTab = {
  auth: 'session',
  tab: 'sales-profit',
  adminOnly: false,
  companyScoped: true,
} as const;
const profitAdmin = { ...profitTab, adminOnly: true } as const;

const Day = z.iso.date();
const SignedPence = z.number().int();
const Count = z.number().int().min(0);
const NoBody = z.null();

// ---- The period (PRF-3) ------------------------------------------------------------------------

/** PRF-3. Each ends today, on the London clock, but `yesterday` and `last_month`. */
export const ProfitPeriodSchema = z
  .enum([
    'today',
    'yesterday',
    'last_7_days',
    'last_30_days',
    'this_month',
    'last_month',
    'this_quarter',
    'custom',
  ])
  .meta({ id: 'ProfitPeriod' });

/** `previous`: as many days before, or whole months before whole months. `last_year`: same dates. */
export const ProfitCompareSchema = z.enum(['previous', 'last_year']).meta({ id: 'ProfitCompare' });

const scope = {
  company_id: z.uuid().optional(),
  period: ProfitPeriodSchema.default('last_30_days'),
  /** Only with `custom`, and then both. */
  from: Day.optional(),
  to: Day.optional(),
  compare: ProfitCompareSchema.default('previous'),
};
interface Period {
  period: string;
  from?: string | undefined;
  to?: string | undefined;
}
const DAY_MS = 86_400_000;
/** Call it last: a refined object cannot be extended. */
const dated = <T extends z.ZodRawShape & typeof scope>(shape: z.ZodObject<T>) =>
  shape
    .refine(
      (q) => {
        const { period, from, to } = q as Period;
        return period === 'custom'
          ? from !== undefined && to !== undefined
          : from === undefined && to === undefined;
      },
      { message: 'go with the custom period, and only with it', path: ['from'] },
    )
    .refine(
      (q) => {
        const { from, to } = q as Period;
        return from === undefined || to === undefined || from <= to;
      },
      { message: 'must not be before `from`', path: ['to'] },
    )
    .refine(
      (q) => {
        const { from, to } = q as Period;
        return (
          from === undefined ||
          to === undefined ||
          (Date.parse(to) - Date.parse(from)) / DAY_MS < FINANCE_RANGE_MAX_DAYS
        );
      },
      { message: `must be at most ${String(FINANCE_RANGE_MAX_DAYS)} days`, path: ['to'] },
    );

const RangeSchema = z.object({ from: Day, to: Day });

// ---- Figures (PRF-1, PRF-2) --------------------------------------------------------------------

const money = {
  /**
   * What buyers paid, VAT included. Without the VAT where the marketplace accounts for it (FIN-5),
   * as that VAT was never the seller's.
   */
  gross_sales_pence: SignedPence,
  /** Positive: what went back to buyers, VAT included. */
  refunds_pence: SignedPence,
  /** On sales less refunds. */
  output_vat_pence: SignedPence,
  /** Without the VAT that can be claimed back. */
  channel_fees_pence: SignedPence,
  /**
   * AD-6: from Amazon's reports, by the day of the click, without VAT. Spend with no SKU, as for
   * Sponsored Brands, is in the row "Not linked to a SKU". Null: no Ads account. Say so, never 0.
   */
  ad_spend_pence: SignedPence.nullable(),
  cogs_pence: SignedPence,
  label_cost_pence: SignedPence,
  /**
   * PRF-2, exactly: gross sales - refunds - output VAT - channel fees - ad spend - COGS - label
   * cost.
   */
  contribution_profit_pence: SignedPence,
  /**
   * Contribution profit as a share of sales less refunds, without VAT (C4), in basis points, half
   * up. Null when nothing was sold.
   */
  margin_bp: z.number().int().nullable(),
};

export const ProfitMoneySchema = z.object(money).meta({ id: 'ProfitMoney' });

export const ProfitFiguresSchema = z
  .object({
    /** Orders that were paid for and not cancelled, by the day they were placed. */
    orders: Count,
    /** Units on them, as sold: a bundle is 1. */
    units: Count,
    ...money,
  })
  .meta({ id: 'ProfitFigures' });

/** PRF-5: what in the figures is not final. 0 or false: nothing to mark. */
export const ProfitSignalsSchema = z
  .object({
    /** The VAT in some fees was worked out here, not stated by the channel: mark the fees Estimate. */
    fees_estimated: z.boolean(),
    /** Marketplace orders with no fee yet: the fees, and so the profit, will still change. */
    orders_without_fees: Count,
    /** Lines sold without a COGS on that day: their cost counts as 0. */
    lines_without_cogs: Count,
    /** Labels whose service has no price in the cost table: their cost counts as 0. */
    labels_without_cost: Count,
    /** Unmapped lines, counted at the default VAT rate until they are mapped (VAT-6). */
    lines_with_provisional_vat: Count,
    /** AD-5: ad spend of the last days, which Amazon still corrects: mark it Provisional. */
    ad_spend_provisional: z.boolean(),
  })
  .meta({ id: 'ProfitSignals' });

export const ProfitPointSchema = z
  .object({ day: Day, figures: ProfitFiguresSchema })
  .meta({ id: 'ProfitPoint' });

export const ProfitSummarySchema = z
  .object({
    /** The companies in it. More than one: combined. */
    company_ids: z.array(z.uuid()),
    range: RangeSchema,
    before_range: RangeSchema,
    current: ProfitFiguresSchema,
    before: ProfitFiguresSchema,
    /**
     * One point per day of each range, oldest first, so they add up to `current` and `before`. Draw
     * them side by side by position: one of two months can be longer than the other.
     */
    series: z.array(ProfitPointSchema),
    before_series: z.array(ProfitPointSchema),
    signals: ProfitSignalsSchema,
  })
  .meta({ id: 'ProfitSummary' });

export const getProfitSummary = defineRoute({
  id: 'getProfitSummary',
  method: 'GET',
  path: '/sales-profit',
  summary: 'Sales and contribution profit of a period, by day, with a comparison',
  query: dated(z.object(scope)),
  responses: { 200: ProfitSummarySchema },
  ...profitTab,
});

// ---- Breakdowns (PRF-3, PRF-4) -----------------------------------------------------------------

export const ProfitBreakdownBySchema = z
  .enum(['company', 'channel_account', 'sku', 'cluster'])
  .meta({ id: 'ProfitBreakdownBy' });

export const ProfitBreakdownRowSchema = z
  .object({
    /**
     * The company, channel account, Master SKU or cluster. Null: the one row for the rest, always
     * the last: "Not linked to a SKU" or "Not in a cluster". With it the rows add up to the summary.
     */
    id: z.uuid().nullable(),
    /** The SKU's code for a SKU; null with a null `id`. */
    name: z.string().nullable(),
    /** A SKU's title; null for the others. */
    title: z.string().nullable(),
    /** A channel account's provider and company; null for the others. */
    provider: ProviderSchema.nullable(),
    company_id: z.uuid().nullable(),
    /** For a company or a cluster, how many of its channel accounts the user can see. */
    channel_accounts: Count.nullable(),
    /** Units sold, by SKU only: other breakdowns compare channels on money alone (PRF-4). */
    units: Count.nullable(),
    figures: ProfitMoneySchema,
    before_contribution_profit_pence: SignedPence,
    /** Its fees or label cost are a share of an order's, by net sales: mark "Allocated estimate". */
    allocated: z.boolean(),
  })
  .meta({ id: 'ProfitBreakdownRow' });

const breakdown = { ...scope, by: ProfitBreakdownBySchema.default('company') };

/** By SKU the largest sales come first; every other breakdown goes by name. */
export const listProfitBreakdown = defineRoute({
  id: 'listProfitBreakdown',
  method: 'GET',
  path: '/sales-profit/breakdown',
  summary: 'The profit by company, channel account, Master SKU or cluster',
  query: dated(pageQuery.extend(breakdown)),
  responses: { 200: pagedOf(ProfitBreakdownRowSchema) },
  ...profitTab,
});

/** Every row of a breakdown, on no page. Audited. */
export const exportProfitBreakdown = defineRoute({
  id: 'exportProfitBreakdown',
  method: 'GET',
  path: '/sales-profit/breakdown/export',
  summary: 'A profit breakdown (CSV)',
  query: dated(z.object(breakdown)),
  responses: { 200: FileDownloadSchema },
  ...profitTab,
});

// ---- Clusters (PRF-3) --------------------------------------------------------------------------

/** Channel accounts one cluster may hold. */
export const PROFIT_CLUSTER_MAX_ACCOUNTS = 100;

export const ProfitClusterSchema = z
  .object({
    id: z.uuid(),
    name: z.string(),
    /** By name. Only those the user can see; a cluster with none of them is not listed. */
    channel_accounts: z.array(
      z.object({ id: z.uuid(), name: z.string(), provider: ProviderSchema, company_id: z.uuid() }),
    ),
    /** Send it back when you save. */
    version: Count,
  })
  .meta({ id: 'ProfitCluster' });

/**
 * A channel account is in one cluster at most, so the clusters add up to the total: 409 `conflict`
 * for an account that is in another one, and for a name that is taken.
 */
const ClusterBody = z.strictObject({
  name: z.string().trim().min(1).max(80),
  channel_account_ids: z
    .array(z.uuid())
    .min(1)
    .max(PROFIT_CLUSTER_MAX_ACCOUNTS)
    .refine((ids) => new Set(ids).size === ids.length, { message: 'must not repeat an account' }),
});
const ClusterParams = z.object({ clusterId: z.uuid() });

export const listProfitClusters = defineRoute({
  id: 'listProfitClusters',
  method: 'GET',
  path: '/profit-clusters',
  summary: 'The saved groups of channel accounts',
  responses: { 200: z.object({ items: z.array(ProfitClusterSchema) }) },
  ...profitTab,
});

/** Audited, like the change and the deletion. */
export const createProfitCluster = defineRoute({
  id: 'createProfitCluster',
  method: 'POST',
  path: '/profit-clusters',
  summary: 'Save a group of channel accounts',
  body: ClusterBody,
  responses: { 201: ProfitClusterSchema },
  ...profitAdmin,
});

export const updateProfitCluster = defineRoute({
  id: 'updateProfitCluster',
  method: 'PUT',
  path: '/profit-clusters/:clusterId',
  summary: 'Change the name or the accounts of a group',
  params: ClusterParams,
  body: ClusterBody.extend({ expected_version: Count }),
  responses: { 200: ProfitClusterSchema },
  ...profitAdmin,
});

/** The accounts and their figures stay; they are in no cluster any more. */
export const deleteProfitCluster = defineRoute({
  id: 'deleteProfitCluster',
  method: 'DELETE',
  path: '/profit-clusters/:clusterId',
  summary: 'Delete a group',
  params: ClusterParams,
  responses: { 204: NoBody },
  ...profitAdmin,
});

// ---- The order's profit card (PRF-6, C4) -------------------------------------------------------

/** One row of the card: `inc_vat_pence` = `ex_vat_pence` + `vat_pence`, exactly. Costs are negative. */
export const OrderProfitLineSchema = z
  .object({ ex_vat_pence: SignedPence, vat_pence: SignedPence, inc_vat_pence: SignedPence })
  .meta({ id: 'OrderProfitLine' });

export const OrderProfitSchema = z
  .object({
    order_id: z.uuid(),
    /** What the buyer paid, less refunds. */
    sales: OrderProfitLineSchema,
    /** Null: the channel has not sent the fees yet. Say so; the profit is without them. */
    channel_fees: OrderProfitLineSchema.nullable(),
    /** Null: no label with a price. A label for several orders counts with this order's share. */
    label_cost: OrderProfitLineSchema.nullable(),
    /** At the lines' snapshots, less what went back in stock. Null: no line has a COGS. */
    cogs: OrderProfitLineSchema.nullable(),
    /**
     * The rows above, added up. Ex VAT is the contribution profit without ad spend; the VAT is what
     * goes to HMRC; inc VAT is the cash before that is settled.
     */
    profit: OrderProfitLineSchema,
    /** Profit as a share of sales, both without VAT, in basis points. Null when nothing was kept. */
    margin_bp: z.number().int().nullable(),
    /**
     * AD-6: this order's share of what its SKUs' adverts cost that day, always labelled "Allocated
     * estimate". Not in `profit`. Null: no Ads account, or not a channel it advertises on.
     *
     * `amount_pence` is a cost, so above zero it is money spent (the rows above show a cost below
     * zero). `profit_after_pence` is `profit.ex_vat_pence` less that amount.
     */
    ad_spend_estimate: z
      .object({ amount_pence: SignedPence, profit_after_pence: SignedPence })
      .nullable(),
    signals: z.object({
      /** The VAT in the fees was worked out here: mark the fees and the profit Estimate. */
      fees_estimated: z.boolean(),
      fees_missing: z.boolean(),
      lines_without_cogs: Count,
      labels_without_cost: Count,
      /** A line is not mapped yet, so its VAT is at the default rate. */
      vat_provisional: z.boolean(),
      /** FIN-5: the marketplace accounts for the VAT, so the sales VAT is 0. The note says so. */
      marketplace_vat: z.boolean(),
    }),
  })
  .meta({ id: 'OrderProfit' });

/**
 * On the Sales & Profit tab, not the Orders tab: whoever only packs orders does not see what they
 * earn. Leave the card out without that tab. 404 for an order the user cannot see. An unpaid or
 * cancelled order sold nothing: its sales are 0.
 */
export const getOrderProfit = defineRoute({
  id: 'getOrderProfit',
  method: 'GET',
  path: '/orders/:orderId/profit',
  summary: 'What one order earned, ex VAT and inc VAT',
  params: z.object({ orderId: z.uuid() }),
  responses: { 200: OrderProfitSchema },
  ...profitTab,
});

export const profitRoutes = [
  getProfitSummary,
  listProfitBreakdown,
  exportProfitBreakdown,
  listProfitClusters,
  createProfitCluster,
  updateProfitCluster,
  deleteProfitCluster,
  getOrderProfit,
] as const;
