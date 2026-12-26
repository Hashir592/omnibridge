import {
  ADS_DEFAULTS,
  type CostBasis,
  type DayRange,
  type PnlRowsLine,
  type TenantContext,
  type SettlementLine,
} from '@omnibridge/core';
import { sql, type RawBuilder } from 'kysely';
import type { Trx } from './finance-shared.ts';

/*
 * The rows behind every finance figure (T-1702: FIN-2, VQ-2, PL-1, ADR-112). A figure is the sum of
 * these rows and nothing else, so what a drill-down lists always adds up to it.
 *
 * - VAT counts a row on its period date: the first open day when its own period was filed (VQ-3).
 *   The P&L counts it on the day it belongs to.
 * - Company scope is row-level security, narrowed by `companyId`.
 */

/** The columns of every branch, in this order. */
const COLUMNS = [
  'id',
  'company_id',
  'channel_account_id',
  'kind',
  'source_id',
  'reference',
  'label',
  'provider',
  'dated_on',
  'counted_on',
  'line',
  'rate_bp',
  'category_id',
  'net',
  'vat',
  'reverse_charge',
  'amount',
  'derived',
  'sku_id',
] as const;

interface Source {
  /** The lines it can give a row to; it is left out when none of them is asked for. */
  lines: readonly string[];
  rows: RawBuilder<unknown>;
}

export interface FigureScope {
  ctx: TenantContext;
  /** Undefined: every company the context may see. */
  companyId: string | undefined;
  range: DayRange;
}

/** `FROM` item `r`: the rows of the lines asked for, or of all, of which `counts` is true. */
function union(
  sources: readonly Source[],
  lines: readonly string[] | undefined,
  counts: RawBuilder<unknown>,
): RawBuilder<unknown> {
  const wanted = sources.filter(
    (s) => lines === undefined || s.lines.some((l) => lines.includes(l)),
  );
  const none = sql`SELECT NULL::text, NULL::uuid, NULL::uuid, NULL::text, NULL::uuid, NULL::text,
    NULL::text, NULL::text, NULL::date, NULL::date, NULL::text, NULL::bigint, NULL::uuid,
    NULL::bigint, NULL::bigint, NULL::bigint, NULL::bigint, NULL::boolean, NULL::uuid WHERE false`;
  const columns = sql.raw(COLUMNS.join(', '));
  // Only a source that also gives lines nobody asked for is filtered: the planner counts it wrong.
  const asked = ({ lines: gives, rows }: Source) =>
    lines === undefined || gives.every((l) => lines.includes(l))
      ? rows
      : sql`SELECT * FROM (${rows}) AS y (${columns}) WHERE y.line = ANY (${[...lines]}::text[])`;
  const all = sql.join([none, ...wanted.map(asked)], sql` UNION ALL `);
  return sql`(SELECT * FROM (${all}) AS x (${columns}) WHERE ${counts}) r`;
}

type Day = 'counted' | 'dated';

function parts({ ctx, companyId, range }: FigureScope) {
  return {
    mine: (alias: string) =>
      companyId === undefined
        ? sql`${sql.ref(`${alias}.workspace_id`)} = ${ctx.workspaceId}::uuid`
        : sql`${sql.ref(`${alias}.workspace_id`)} = ${ctx.workspaceId}::uuid
              AND ${sql.ref(`${alias}.company_id`)} = ${companyId}::uuid`,
    during: (day: RawBuilder<unknown>) =>
      sql`${day} BETWEEN ${range.from}::date AND ${range.to}::date`,
  };
}

/**
 * FIN-5: the setting on the tax point of the order `o`, so a refund goes with its sale. A join
 * without a window function: a sub-query per row or a window, and PostgreSQL reads none of the rows
 * in parallel.
 */
export const marketplaceSetting = ({ workspaceId }: TenantContext) => sql`LEFT JOIN (
    SELECT s.channel_account_id, s.from_day, min(n.from_day) AS until,
           s.accounting = 'marketplace_accounts_for_vat' AS marketplace
      FROM app.channel_vat_settings s
      LEFT JOIN app.channel_vat_settings n ON n.workspace_id = s.workspace_id
        AND n.channel_account_id = s.channel_account_id AND n.from_day > s.from_day
     WHERE s.workspace_id = ${workspaceId}::uuid
     GROUP BY s.channel_account_id, s.from_day, s.accounting) m
  ON m.channel_account_id = o.channel_account_id AND o.tax_point_date >= m.from_day
 AND (m.until IS NULL OR o.tax_point_date < m.until)`;

/** Sales and refunds: the VAT ledger. Without the VAT where the marketplace accounts for it. */
function ledger(scope: FigureScope, by: Day): RawBuilder<unknown> {
  const { mine, during } = parts(scope);
  return sql`(
    SELECT l.id::text AS id, l.company_id, o.channel_account_id,
           CASE WHEN l.refund_id IS NULL THEN 'order' ELSE 'refund' END AS kind,
           coalesce(l.refund_id, l.order_id) AS source_id, o.external_order_id AS reference,
           CASE WHEN l.refund_id IS NULL THEN 'Sale' ELSE 'Refund' END
             || CASE WHEN l.kind = 'adjustment' THEN ', VAT rate corrected' ELSE '' END AS label,
           l.tax_point_date AS dated_on, l.period_date AS counted_on, l.refund_id IS NOT NULL AS refund,
           l.rate_bp, l.vat_type, l.net_pence AS net, l.vat_pence AS vat, coalesce(m.marketplace, false) AS marketplace
      FROM app.vat_ledger l
      JOIN app.orders o ON o.workspace_id = l.workspace_id AND o.id = l.order_id
      ${marketplaceSetting(scope.ctx)}
     WHERE ${mine('l')} AND ${during(by === 'counted' ? sql`l.period_date` : sql`l.tax_point_date`)}
  ) l`;
}

/**
 * ADR-112 (5): what the channel's own invoice total for a month adds to the VAT of its fees. A fee
 * of that month that came after its period was filed counts later; the total holds it already, so it
 * is taken off again on the day it counts. Over all time the claim is the invoice, to the penny.
 */
function invoices(scope: FigureScope, by: Day): RawBuilder<unknown> {
  const { mine, during } = parts(scope);
  const end = sql`(v.month + interval '1 month' - interval '1 day')::date`;
  return sql`(
    SELECT v.channel_account_id::text || ':' || to_char(v.month, 'YYYY-MM') AS id, v.company_id,
           v.channel_account_id, 'VAT total of the invoice for ' || to_char(v.month, 'MM/YYYY') AS label,
           ${end} AS dated_on, ${end} AS counted_on,
           v.vat_pence - coalesce(sum(e.vat_pence), 0)::bigint AS vat
      FROM app.channel_invoice_vat v
      LEFT JOIN app.channel_entries e
        ON e.workspace_id = v.workspace_id AND e.channel_account_id = v.channel_account_id
       AND e.company_id = v.company_id AND e.kind = 'fee' AND e.period_date = e.posted_on
       AND e.posted_on >= v.month AND e.posted_on < v.month + interval '1 month'
     WHERE ${mine('v')} AND ${during(end)}
     GROUP BY v.channel_account_id, v.month, v.company_id, v.vat_pence
    UNION ALL
    SELECT 'late:' || e.id::text, e.company_id, e.channel_account_id,
           'Already in the invoice for ' || to_char(v.month, 'MM/YYYY'),
           e.posted_on, e.period_date, -e.vat_pence
      FROM app.channel_entries e
      JOIN app.channel_invoice_vat v
        ON v.workspace_id = e.workspace_id AND v.channel_account_id = e.channel_account_id
       AND v.company_id = e.company_id AND v.month = date_trunc('month', e.posted_on)::date
     WHERE ${mine('e')} AND e.kind = 'fee' AND e.period_date <> e.posted_on
       AND ${during(by === 'counted' ? sql`e.period_date` : sql`e.posted_on`)}
  ) i`;
}

const TRANSFER_LABEL = sql`CASE t.type WHEN 'fulfilment_service' THEN 'Fulfilment service'
  WHEN 'overhead_recharge' THEN 'Overhead recharge' WHEN 'stock_recharge' THEN 'Stock recharge'
  ELSE 'Transfer' END`;
const TRANSFER_REFERENCE = sql`'ICT-' || lpad(t.number::text, greatest(5, length(t.number::text)), '0')`;
const inCompany = (companyId: string | undefined) =>
  companyId === undefined ? sql`true` : sql`t.company_id = ${companyId}::uuid`;

/** VQ-2: the rows of a settlement, counted on their period date. */
export function vatRows(
  scope: FigureScope,
  lines?: readonly SettlementLine[],
): RawBuilder<unknown> {
  const { mine, during } = parts(scope);
  const { from, to } = scope.range;
  const fees = (line: SettlementLine, amount: RawBuilder<unknown>): Source => ({
    lines: [line],
    rows: sql`
      SELECT e.id::text, e.company_id, e.channel_account_id, 'channel_fee', e.id,
             coalesce(e.order_ref, e.transaction_ref), ft.code, ft.provider, e.posted_on,
             e.period_date, ${line}, NULL::bigint, NULL::uuid, e.net_pence, e.vat_pence,
             e.reverse_charge_vat_pence, ${amount}, e.vat_source = 'derived', NULL::uuid
        FROM app.channel_entries e
        JOIN app.fee_types ft ON ft.workspace_id = e.workspace_id AND ft.id = e.fee_type_id
       WHERE ${mine('e')} AND e.kind = 'fee' AND ${during(sql`e.period_date`)}`,
  });
  const transfers = (line: SettlementLine, side: 'from' | 'to'): Source => ({
    lines: [line],
    rows: sql`
      SELECT t.transfer_id::text, t.company_id, NULL::uuid, 'transfer', t.transfer_id,
             ${TRANSFER_REFERENCE}, ${TRANSFER_LABEL}, NULL, t.transfer_date, t.transfer_date,
             ${line}, NULL::bigint, NULL::uuid, t.net_pence, t.vat_pence, 0::bigint, t.vat_pence, false, NULL::uuid
        FROM app.transfer_figures(${from}::date, ${to}::date) t
       WHERE t.side = ${side} AND ${inCompany(scope.companyId)}`,
  });
  return union(
    [
      {
        lines: [
          'sales_vat',
          'refunds_vat',
          'sales_net_zero',
          'sales_net_no_vat',
          'sales_net_marketplace',
        ],
        rows: sql`
          SELECT l.id, l.company_id, l.channel_account_id, l.kind, l.source_id, l.reference, l.label,
                 NULL, l.dated_on, l.counted_on,
                 CASE WHEN l.marketplace THEN 'sales_net_marketplace'
                      WHEN l.rate_bp > 0 THEN CASE WHEN l.refund THEN 'refunds_vat' ELSE 'sales_vat' END
                      WHEN l.vat_type = 'no_vat' THEN 'sales_net_no_vat'
                      ELSE 'sales_net_zero' END,
                 CASE WHEN l.rate_bp > 0 AND NOT l.refund AND NOT l.marketplace THEN l.rate_bp END,
                 NULL::uuid, l.net, CASE WHEN l.marketplace THEN 0 ELSE l.vat END, 0::bigint,
                 CASE WHEN l.marketplace OR l.rate_bp = 0 THEN l.net ELSE l.vat END, false, NULL::uuid
            FROM ${ledger(scope, 'counted')}`,
      },
      {
        lines: ['expenses_vat'],
        rows: sql`
          SELECT x.id::text, x.company_id, NULL::uuid, 'expense', x.id, x.invoice_number, s.name,
                 NULL, x.invoice_date, x.invoice_date, 'expenses_vat', NULL::bigint, x.category_id,
                 x.net_pence, x.vat_pence, 0::bigint, x.vat_pence, false, NULL::uuid
            FROM app.expenses x
            JOIN app.suppliers s ON s.workspace_id = x.workspace_id AND s.id = x.supplier_id
           WHERE ${mine('x')} AND ${during(sql`x.invoice_date`)}`,
      },
      fees('fees_vat', sql`e.vat_pence`),
      fees('reverse_charge_output_vat', sql`e.reverse_charge_vat_pence`),
      fees('reverse_charge_input_vat', sql`e.reverse_charge_vat_pence`),
      {
        lines: ['channel_invoices_vat'],
        rows: sql`
          SELECT i.id, i.company_id, i.channel_account_id, 'channel_invoice', i.channel_account_id,
                 NULL, i.label, NULL, i.dated_on, i.counted_on, 'channel_invoices_vat', NULL::bigint,
                 NULL::uuid, 0::bigint, i.vat, 0::bigint, i.vat, false, NULL::uuid
            FROM ${invoices(scope, 'counted')}`,
      },
      transfers('transfers_output_vat', 'from'),
      transfers('transfers_input_vat', 'to'),
    ],
    lines,
    sql`x.amount <> 0`,
  );
}

/** ADS-5: uploaded reports count while no Ads profile of the company is read from Amazon. */
export const ADS_COUNTS = sql`(p.source = 'amazon' OR NOT EXISTS (
  SELECT 1 FROM app.ads_profiles q
   WHERE q.workspace_id = p.workspace_id AND q.company_id = p.company_id AND q.picked))`;
/** ADS-5: Amazon takes the money for adverts from a payout within two weeks. */
const UPLOAD_COVERS_DAYS = 14;

/**
 * ADR-116 (11): whether the campaign reports hold the adverts a charge is for. From the first day held
 * they count from the reports, and no longer from payouts or invoices. When the Ads data is deleted
 * there is no such day any more, and payouts and invoices count again. Uploads can have holes, so they
 * stand for a charge only when they have a day in the two weeks up to it.
 */
const adsHeld = (
  { workspaceId }: TenantContext,
  /** `p` belongs to the charge: by its seller account when Amazon reads it, else by the company. */
  { read, uploaded }: { read: RawBuilder<unknown>; uploaded: RawBuilder<unknown> },
  day: RawBuilder<unknown>,
) =>
  sql`EXISTS (
    SELECT 1 FROM app.ads_coverage held
      JOIN app.ads_profiles p ON p.workspace_id = held.workspace_id AND p.id = held.profile_id
     WHERE held.workspace_id = ${workspaceId}::uuid AND held.dataset = 'campaigns'
       AND held.from_day <= ${day}
       AND CASE p.source WHEN 'amazon' THEN ${read} ELSE ${uploaded} AND ${ADS_COUNTS} AND EXISTS (
             SELECT 1 FROM app.ads_campaign_days u
              WHERE u.workspace_id = p.workspace_id AND u.profile_id = p.id
                AND u.day BETWEEN ${day} - ${sql.lit(UPLOAD_COVERS_DAYS)}::integer AND ${day}) END)`;

/** PL-1: an order that was paid for and not cancelled; what it sold is a cost on its tax point. */
export const SOLD = sql`o.vat_recorded_at IS NOT NULL AND o.status <> 'cancelled'
  AND l.removed_at IS NULL`;

/** EXP-2: the seed category; nothing renames it. */
const IS_STOCK = sql`(c.name_key = 'stock purchases')`;

/**
 * PL-1: the rows of a P&L, counted on the day they belong to, without VAT that is owed or claimed.
 * A transfer whose two companies are both in it is left out (PL-3).
 *
 * What a P&L names but never adds has its own lines (PL-2, ADR-115): carrier invoices, and on the
 * COGS basis both sides of a stock recharge, and what paid for adverts whose reports are held. The
 * basis picks no other row: a caller leaves out COGS or stock purchases.
 */
export function pnlRows(
  scope: FigureScope & { basis: CostBasis },
  lines?: readonly PnlRowsLine[],
): RawBuilder<unknown> {
  const { mine, during } = parts(scope);
  const { from, to } = scope.range;
  const recharge = sql`(t.type = 'stock_recharge' AND ${scope.basis === 'cogs'})`;
  // What Amazon took from a payout for adverts whose reports are held: the profile's seller account,
  // one it had before that seller left and came back, or one with its seller ID connected later.
  const before = sql`EXISTS (
    SELECT 1 FROM app.ads_profile_sellers b
     WHERE b.workspace_id = p.workspace_id AND b.profile_id = p.id
       AND b.amazon_account_id = e.channel_account_id)`;
  const adCharge = sql`(ft.provider = 'amazon' AND ft.code = 'ProductAdsPayment' AND ${adsHeld(
    scope.ctx,
    {
      read: sql`(p.amazon_account_id = e.channel_account_id OR ${before} OR EXISTS (
        SELECT 1 FROM app.amazon_accounts s
         WHERE s.workspace_id = p.workspace_id AND s.channel_account_id = e.channel_account_id
           AND s.company_id = p.company_id AND s.selling_partner_id = p.seller_id))`,
      uploaded: sql`p.company_id = e.company_id
        AND (coalesce(p.amazon_account_id, e.channel_account_id) = e.channel_account_id
             OR ${before})`,
    },
    sql`e.posted_on`,
  )})`;
  const fees = (line: PnlRowsLine, which: RawBuilder<unknown>): Source => ({
    lines: [line],
    rows: sql`
      SELECT e.id::text, e.company_id, e.channel_account_id, 'channel_fee', e.id,
             coalesce(e.order_ref, e.transaction_ref), ft.code, ft.provider, e.posted_on,
             e.period_date, ${line}, NULL::bigint, NULL::uuid, e.net_pence, e.vat_pence,
             e.reverse_charge_vat_pence, e.net_pence, e.vat_source = 'derived', NULL::uuid
        FROM app.channel_entries e
        JOIN app.fee_types ft ON ft.workspace_id = e.workspace_id AND ft.id = e.fee_type_id
       WHERE ${mine('e')} AND e.kind = 'fee' AND ${during(sql`e.posted_on`)} AND ${which}`,
  });
  const above = sql`coalesce(-sum(v.gross_pence), 0)::bigint - f.amount_pence`;
  return union(
    [
      {
        lines: ['sales', 'refunds'],
        rows: sql`
          SELECT l.id, l.company_id, l.channel_account_id, l.kind, l.source_id, l.reference, l.label,
                 NULL, l.dated_on, l.counted_on, CASE WHEN l.refund THEN 'refunds' ELSE 'sales' END,
                 NULL::bigint, NULL::uuid, l.net, CASE WHEN l.marketplace THEN 0 ELSE l.vat END,
                 0::bigint, l.net, false, NULL::uuid
            FROM ${ledger(scope, 'dated')}`,
      },
      {
        // ADR-081 (2): what a refund gave back above the order's total is money gone, without VAT.
        lines: ['refunds'],
        rows: sql`
          SELECT 'above:' || f.id::text, f.company_id, o.channel_account_id, 'refund', f.id,
                 o.external_order_id, 'Refund above the order''s total', NULL, f.tax_point_date,
                 f.tax_point_date, 'refunds', NULL::bigint, NULL::uuid, ${above},
                 0::bigint, 0::bigint, ${above}, false, NULL::uuid
            FROM app.refunds f
            JOIN app.orders o ON o.workspace_id = f.workspace_id AND o.id = f.order_id
            LEFT JOIN app.vat_ledger v ON v.workspace_id = f.workspace_id
              AND v.order_id = f.order_id AND v.refund_id = f.id
           WHERE ${mine('f')} AND ${during(sql`f.tax_point_date`)}
             AND 'refund_above' = ANY (o.amounts_differ) AND o.vat_recorded_at IS NOT NULL
           GROUP BY f.id, f.company_id, o.channel_account_id, o.external_order_id,
                    f.tax_point_date, f.amount_pence`,
      },
      {
        lines: ['cogs'],
        rows: sql`
          SELECT l.id::text, l.company_id, o.channel_account_id, 'order', o.id, o.external_order_id,
                 coalesce(l.title, l.external_sku, 'Item'), NULL, o.tax_point_date, o.tax_point_date,
                 'cogs', NULL::bigint, NULL::uuid, l.cogs_pence * l.quantity, 0::bigint, 0::bigint,
                 l.cogs_pence * l.quantity, false, l.master_sku_id
            FROM app.orders o
            JOIN app.order_lines l ON l.workspace_id = o.workspace_id AND l.order_id = o.id
           WHERE ${mine('o')} AND ${during(sql`o.tax_point_date`)} AND ${SOLD}
             AND l.cogs_pence IS NOT NULL`,
      },
      {
        // INV-3: goods put back in stock take their cost out again, on the day they were put back.
        lines: ['cogs'],
        rows: sql`
          SELECT 'back:' || b.id::text, f.company_id, o.channel_account_id, 'refund', f.id,
                 o.external_order_id, 'Back in stock: ' || coalesce(l.title, l.external_sku, 'Item'),
                 NULL, f.returned_to_stock_on, f.returned_to_stock_on, 'cogs', NULL::bigint,
                 NULL::uuid, -l.cogs_pence * b.quantity, 0::bigint, 0::bigint,
                 -l.cogs_pence * b.quantity, false, l.master_sku_id
            FROM app.refunds f
            JOIN app.refund_lines b ON b.workspace_id = f.workspace_id AND b.refund_id = f.id
            JOIN app.order_lines l ON l.workspace_id = b.workspace_id AND l.id = b.order_line_id
            JOIN app.orders o ON o.workspace_id = l.workspace_id AND o.id = l.order_id
           WHERE ${mine('f')} AND ${during(sql`f.returned_to_stock_on`)} AND ${SOLD}
             AND l.cogs_pence IS NOT NULL`,
      },
      {
        lines: ['stock_purchases', 'expenses', 'carrier_invoices', 'ad_invoices'],
        rows: sql`
          SELECT x.id::text, x.company_id, NULL::uuid, 'expense', x.id, x.invoice_number, s.name,
                 NULL, x.invoice_date, x.invoice_date,
                 CASE WHEN x.carrier_invoice THEN 'carrier_invoices'
                      WHEN x.ad_invoice AND ${adsHeld(
                        scope.ctx,
                        {
                          read: sql`p.company_id = x.company_id`,
                          uploaded: sql`p.company_id = x.company_id`,
                        },
                        sql`x.invoice_date`,
                      )}
                      THEN 'ad_invoices'
                      WHEN ${IS_STOCK} THEN 'stock_purchases' ELSE 'expenses' END, NULL::bigint,
                 x.category_id, x.net_pence, x.vat_pence, 0::bigint, x.net_pence, false, NULL::uuid
            FROM app.expenses x
            JOIN app.suppliers s ON s.workspace_id = x.workspace_id AND s.id = x.supplier_id
            JOIN app.expense_categories c
              ON c.workspace_id = x.workspace_id AND c.id = x.category_id
           WHERE ${mine('x')} AND ${during(sql`x.invoice_date`)}`,
      },
      fees('channel_fees', sql`NOT ${adCharge}`),
      fees('ad_payout_charges', adCharge),
      {
        // AD-6: by the day of the click, for the seller account whose payouts pay for it.
        lines: ['ad_spend'],
        rows: sql`
          SELECT d.campaign_id::text || ':' || d.day::text, d.company_id,
                 coalesce(p.amazon_account_id, p.channel_account_id), 'ad_campaign', d.campaign_id,
                 NULL, c.name, NULL, d.day, d.day, 'ad_spend', NULL::bigint, NULL::uuid,
                 d.spend_pence, 0::bigint, 0::bigint, d.spend_pence, false, NULL::uuid
            FROM app.ads_campaign_days d
            JOIN app.ads_campaigns c ON c.workspace_id = d.workspace_id AND c.id = d.campaign_id
            JOIN app.ads_profiles p ON p.workspace_id = d.workspace_id AND p.id = d.profile_id
           WHERE ${mine('d')} AND ${during(sql`d.day`)} AND ${ADS_COUNTS}`,
      },
      {
        // More VAT claimed back is less cost.
        lines: ['channel_fees'],
        rows: sql`
          SELECT i.id, i.company_id, i.channel_account_id, 'channel_invoice', i.channel_account_id,
                 NULL, i.label, NULL, i.dated_on, i.counted_on, 'channel_fees', NULL::bigint,
                 NULL::uuid, -i.vat, i.vat, 0::bigint, -i.vat, false, NULL::uuid
            FROM ${invoices(scope, 'dated')}`,
      },
      {
        // SHP-7: the cost table's price is without VAT.
        lines: ['labels'],
        rows: sql`
          SELECT s.id::text, s.company_id, NULL::uuid, 'label', s.id, NULL,
                 CASE s.provider WHEN 'evri' THEN 'Evri label' ELSE 'DPD label' END, NULL,
                 (s.created_at AT TIME ZONE 'Europe/London')::date,
                 (s.created_at AT TIME ZONE 'Europe/London')::date, 'labels', NULL::bigint,
                 NULL::uuid, s.cost_pence, 0::bigint, 0::bigint, s.cost_pence, false, NULL::uuid
            FROM app.shipments s
           WHERE ${mine('s')} AND s.status = 'created' AND s.cost_pence IS NOT NULL
             AND ${during(sql`(s.created_at AT TIME ZONE 'Europe/London')::date`)}`,
      },
      {
        // PAY-2 is per month: it counts on the month's first day. No name in the row.
        lines: ['payroll'],
        rows: sql`
          SELECT p.id::text, p.company_id, NULL::uuid, 'payroll', p.id, p.provider_reference,
                 'Payroll ' || to_char(p.month, 'MM/YYYY'), NULL, p.month, p.month, 'payroll',
                 NULL::bigint, NULL::uuid, p.total_cost_pence, 0::bigint, 0::bigint,
                 p.total_cost_pence, false, NULL::uuid
            FROM app.payroll_records p
           WHERE ${mine('p')} AND ${during(sql`p.month`)}`,
      },
      {
        lines: [
          'transfer_income',
          'transfer_expense',
          'stock_recharge_income',
          'stock_recharge_expense',
        ],
        rows: sql`
          SELECT t.transfer_id::text || ':' || t.side, t.company_id, NULL::uuid, 'transfer',
                 t.transfer_id, ${TRANSFER_REFERENCE}, ${TRANSFER_LABEL}, NULL, t.transfer_date,
                 t.transfer_date,
                 CASE WHEN ${recharge} THEN 'stock_recharge_' ELSE 'transfer_' END
                   || CASE t.side WHEN 'from' THEN 'income' ELSE 'expense' END,
                 NULL::bigint, NULL::uuid, t.net_pence, t.vat_pence, 0::bigint, t.net_pence, false, NULL::uuid
            FROM (SELECT t.*, count(*) OVER (PARTITION BY t.transfer_id) AS sides
                    FROM app.transfer_figures(${from}::date, ${to}::date) t
                   WHERE ${inCompany(scope.companyId)}) t
           WHERE t.sides = 1 OR ${recharge}`,
      },
    ],
    lines,
    // The last penny a refund gives back can be all VAT: no cost, and still not nothing.
    sql`(x.amount <> 0 OR x.vat <> 0)`,
  );
}

const adsOf = ({ ctx, companyId }: Pick<FigureScope, 'ctx' | 'companyId'>) =>
  sql`c.workspace_id = ${ctx.workspaceId}::uuid AND c.dataset = 'campaigns'
    AND ${companyId === undefined ? sql`true` : sql`c.company_id = ${companyId}::uuid`}
    AND EXISTS (SELECT 1 FROM app.ads_profiles p
                 WHERE p.workspace_id = c.workspace_id AND p.id = c.profile_id AND ${ADS_COUNTS})`;

/** Whether the companies have any Ads report: without one, ad spend is "not connected" and never 0. */
export async function holdsAds(
  trx: Trx,
  scope: Pick<FigureScope, 'ctx' | 'companyId'>,
): Promise<boolean> {
  const { rows } = await sql`
    SELECT 1 FROM app.ads_coverage c WHERE ${adsOf(scope)} LIMIT 1`.execute(trx);
  return rows.length > 0;
}

/** AD-5: whether the range has days held which Amazon still corrects. */
export async function adsProvisional(
  trx: Trx,
  scope: FigureScope,
  today: string,
): Promise<boolean> {
  const { rows } = await sql`
    SELECT 1 FROM app.ads_coverage c
      LEFT JOIN app.ads_settings s ON s.workspace_id = c.workspace_id
     WHERE ${adsOf(scope)} AND c.from_day <= ${scope.range.to}::date
       AND least(c.to_day, ${scope.range.to}::date)
           >= greatest(${scope.range.from}::date, ${today}::date
                - coalesce(s.provisional_days, ${ADS_DEFAULTS.provisionalDays})::integer)
     LIMIT 1`.execute(trx);
  return rows.length > 0;
}
