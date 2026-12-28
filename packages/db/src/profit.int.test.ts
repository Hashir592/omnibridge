import { randomUUID } from 'node:crypto';
import { addDays, pence, type DayRange, type TenantContext } from '@omnibridge/core';
import { startRoleCluster, type RoleCluster } from '@omnibridge/testkit';
import { Kysely, PostgresDialect } from 'kysely';
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { AdsAccountRepository } from './ads-accounts.ts';
import { AdsImportRepository } from './ads-import.ts';
import { AmazonAccountRepository } from './amazon.ts';
import { ChannelFinanceRepository } from './channel-finance.ts';
import { FinanceFigureRepository } from './finance-figures.ts';
import { FinanceRepository, type FinanceOptions } from './finance.ts';
import { FinanceRefused } from './finance-shared.ts';
import { migrateMain } from './migrate.ts';
import { ProfitRepository, type ProfitBreakdownBy, type ProfitBreakdownRow } from './profit.ts';
import type { MainDb } from './schema.ts';

const NOW = new Date('2026-12-15T10:00:00.000Z');
const NOV: DayRange = { from: '2026-11-01', to: '2026-11-30' };
const OCT: DayRange = { from: '2026-10-01', to: '2026-10-31' };
const DAY = '2026-11-10';
const BY: readonly ProfitBreakdownBy[] = ['company', 'channel_account', 'sku', 'cluster'];

interface Line {
  sku: string | null;
  gross: number;
  vat: number;
  quantity?: number;
  cogs?: number | null;
  rate?: number | null;
}

/** A seeded generator (mulberry32), so a failing case is the same on every run. */
function prng(seed: number): (max: number) => number {
  let a = seed >>> 0;
  return (max) => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return Math.floor((((t ^ (t >>> 14)) >>> 0) / 4_294_967_296) * (max + 1));
  };
}

/** T-2001 on real PostgreSQL (ADR-115 8): the P&L's own rows, split over the lines to the penny. */
describe('Sales & Profit (T-2001)', () => {
  let cluster: RoleCluster;
  let db: Kysely<MainDb>;
  let owner: pg.Pool;
  let profit: ProfitRepository;
  let pnl: FinanceFigureRepository;
  let ctx: TenantContext;
  let by: { actor: { kind: 'user'; userId: string } };
  let first = '';
  let second = '';
  let amazon = '';
  let ebay = '';
  let shop = '';
  let mug = '';
  let bowl = '';
  let feeType = '';
  let adFeeType = '';
  let costs: FinanceRepository;

  const only = (...companyIds: string[]): TenantContext => ({ ...ctx, companyIds });
  const refusal = (p: Promise<unknown>) =>
    p.then(
      () => 'saved',
      (err: unknown) => (err instanceof FinanceRefused ? err.code : String(err)),
    );

  const companyOf = (account: string) => (account === shop ? second : first);
  /** A paid order with its ledger row, as ingest leaves it. */
  const sell = async (o: {
    account?: string;
    on?: string;
    lines: readonly Line[];
    status?: string;
  }) => {
    const { account = amazon, on = DAY, lines, status = 'dispatched' } = o;
    const [id, company] = [randomUUID(), companyOf(account)];
    const provider = account === amazon ? 'amazon' : account === ebay ? 'ebay' : 'website';
    const gross = lines.reduce((s, l) => s + l.gross, 0);
    const vat = lines.reduce((s, l) => s + l.vat, 0);
    await owner.query(
      `INSERT INTO app.orders (workspace_id, id, company_id, channel_account_id, provider,
         external_order_id, pii_subject, status, raw_status, placed_at, source_updated_at,
         tax_point_date, goods_pence, gross_pence, vat_pence, vat_recorded_at, stock_moves,
         origin, created_at, updated_at)
       VALUES ($1, $2::uuid, $3, $4, $5, 'O-' || $2, 'S-' || $2, $6, 'Shipped', $7::date, $7::date,
         $7::date, $8, $8, $9, NULL, false, $5, now(), now())`,
      [ctx.workspaceId, id, company, account, provider, status, on, gross, vat],
    );
    const ids: string[] = [];
    for (const [i, l] of lines.entries()) {
      ids.push(randomUUID());
      const rate = l.rate === undefined ? 2_000 : l.rate;
      await owner.query(
        `INSERT INTO app.order_lines (workspace_id, id, company_id, order_id, line_no,
           external_line_id, title, quantity, unit_gross_pence, line_gross_pence, vat_pence,
           vat_type, vat_rate_bp, snapshot_at, cogs_pence, master_sku_id, provisional_rate_bp,
           stored_unmapped, created_at)
         VALUES ($1, $2, $3, $4, $5::bigint, $5::text, 'Item', $6, $7, $7, $8, $9, $10::bigint,
           CASE WHEN $10::bigint IS NULL THEN NULL ELSE now() END, $11, $12, 2000, false, now())`,
        [
          ctx.workspaceId,
          ids[i],
          company,
          id,
          i + 1,
          l.quantity ?? 1,
          l.gross,
          l.vat,
          rate === null ? null : rate === 0 ? 'zero' : rate === 500 ? 'reduced' : 'standard',
          rate,
          l.cogs ?? null,
          l.sku,
        ],
      );
    }
    await owner.query(`UPDATE app.orders SET vat_recorded_at = now() WHERE id = $1`, [id]);
    if (status !== 'cancelled') await ledger({ order: id, company, on, gross, vat });
    return { id, ref: `O-${id}`, account, company, lines: ids };
  };
  type Order = Awaited<ReturnType<typeof sell>>;

  const ledger = (r: {
    order: string;
    company: string;
    refund?: string;
    on: string;
    gross: number;
    vat: number;
  }) =>
    owner.query(
      `INSERT INTO app.vat_ledger (workspace_id, id, company_id, order_id, refund_id, entry_key,
         kind, group_key, vat_type, rate_bp, provisional, gross_pence, vat_pence, net_pence,
         tax_point_date, period_date, created_at)
       VALUES ($1, $2::uuid, $3, $4, $5::uuid, $2::text,
         CASE WHEN $5::uuid IS NULL THEN 'sale' ELSE 'refund' END, 'g', 'standard', 2000, false,
         $6::bigint, $7::bigint, $6::bigint - $7::bigint, $8::date, $8::date, now())`,
      [ctx.workspaceId, randomUUID(), r.company, r.order, r.refund ?? null, r.gross, r.vat, r.on],
    );
  const refund = async (
    o: Order,
    r: {
      gross: number;
      vat: number;
      on?: string;
      lines?: { line: string; amount: number; quantity: number }[];
      back?: string;
    },
  ) => {
    const [id, on] = [randomUUID(), r.on ?? '2026-11-12'];
    await owner.query(
      `INSERT INTO app.refunds (workspace_id, id, company_id, order_id, external_refund_id,
         refunded_at, tax_point_date, amount_pence, vat_pence, return_to_stock,
         returned_to_stock_on, created_at)
       VALUES ($1, $2::uuid, $3, $4, $2::text, $5::date, $5::date, $6, $7, $8::date IS NOT NULL,
         $8::date, now())`,
      [ctx.workspaceId, id, o.company, o.id, on, r.gross, r.vat, r.back ?? null],
    );
    for (const l of r.lines ?? []) {
      await owner.query(
        `INSERT INTO app.refund_lines (workspace_id, id, company_id, refund_id, order_line_id,
           quantity, amount_pence) VALUES ($1, $2, $3, $4, $5, $6, $7)`,
        [ctx.workspaceId, randomUUID(), o.company, id, l.line, l.quantity, l.amount],
      );
    }
    await ledger({
      order: o.id,
      company: o.company,
      refund: id,
      on,
      gross: -r.gross,
      vat: -r.vat,
    });
    return id;
  };
  const fee = (
    account: string,
    ref: string | null,
    net: number,
    over: { vat?: number; on?: string; source?: 'channel' | 'derived'; type?: string } = {},
  ) =>
    owner.query(
      `INSERT INTO app.channel_entries (workspace_id, id, company_id, channel_account_id,
         transaction_ref, line, revision, kind, code, order_ref, posted_at, posted_on, period_date,
         amount_pence, fee_type_id, treatment, vat_source, net_pence, vat_pence, gross_pence,
         reverse_charge_vat_pence, created_at)
       VALUES ($1, $2::uuid, $3, $4, $2::text, 'fee', 1, 'fee', 'Commission', $5, $6::date, $6::date,
         $6::date, -($7::bigint + $8::bigint), $9, 'uk_vat', $10, $7::bigint, $8::bigint,
         $7::bigint + $8::bigint, 0, now())`,
      [
        ctx.workspaceId,
        randomUUID(),
        companyOf(account),
        account,
        ref,
        over.on ?? DAY,
        net,
        over.vat ?? 0,
        over.type ?? feeType,
        over.source ?? 'channel',
      ],
    );
  /** One label on these orders, its cost shared as SHP-9 says. */
  const label = async (
    orders: readonly Order[],
    cost: number | null,
    over: { lines?: string[]; status?: string; on?: string } = {},
  ) => {
    const [id, company] = [randomUUID(), orders[0]?.company ?? first];
    await owner.query(
      `INSERT INTO app.shipments (workspace_id, id, company_id, carrier_account_id, provider,
         service_code, status, idempotency_key, label_format, cost_pence, vat_rate_bp, created_at,
         updated_at)
       VALUES ($1, $2::uuid, $3, $4, 'evri', 'standard', $5, $2::text, 'THERMAL', $6::bigint,
         CASE WHEN $6::bigint IS NULL THEN NULL ELSE 2000 END, $7::timestamptz, now())`,
      [
        ctx.workspaceId,
        id,
        company,
        orders[0]?.account ?? amazon,
        over.status ?? 'created',
        cost,
        `${over.on ?? DAY}T12:00:00Z`,
      ],
    );
    const n = orders.length;
    for (const [i, o] of orders.entries()) {
      const share = cost === null ? null : Math.floor(cost / n) + (i < cost % n ? 1 : 0);
      await owner.query(
        `INSERT INTO app.shipment_orders (workspace_id, shipment_id, order_id, company_id, position,
           cost_share_pence, line_ids, live) VALUES ($1, $2, $3, $4, $5, $6, $7, false)`,
        [ctx.workspaceId, id, o.id, company, i + 1, share, over.lines ?? null],
      );
    }
    return id;
  };

  // ---- Amazon Ads (T-1901) ----

  /** An Ads account of Alpha with one picked profile, and the seller account it belongs to. */
  const adsProfile = async (seller: string | null = amazon, company = first) => {
    const [account, id] = [randomUUID(), randomUUID()];
    await owner.query(
      `INSERT INTO app.channel_accounts (id, workspace_id, company_id, provider, display_name)
       VALUES ($1, $2, $3, 'amazon_ads', 'Adverts')`,
      [account, ctx.workspaceId, company],
    );
    await owner.query(
      `INSERT INTO app.ads_accounts (workspace_id, channel_account_id, company_id, authorised_at,
         created_at) VALUES ($1, $2, $3, now(), now())`,
      [ctx.workspaceId, account, company],
    );
    await owner.query(
      `INSERT INTO app.ads_profiles (workspace_id, id, company_id, source, channel_account_id,
         amazon_profile_id, name, picked, amazon_account_id, created_at, updated_at)
       VALUES ($1, $2, $3, 'amazon', $4, $5, 'UK', true, $6, now(), now())`,
      [
        ctx.workspaceId,
        id,
        company,
        account,
        String(parseInt(id.replaceAll('-', '').slice(0, 12), 16)),
        seller,
      ],
    );
    return { id, account, company };
  };
  type Profile = Awaited<ReturnType<typeof adsProfile>>;
  /** OmniBridge holds these days of the profile's reports. */
  const held = async (p: Profile, from: string, to = '2026-12-14') => {
    for (const dataset of ['campaigns', 'products']) {
      await owner.query(
        `INSERT INTO app.ads_coverage (workspace_id, profile_id, dataset, company_id, from_day, to_day,
           read_at) VALUES ($1, $2, $3, $4, $5, $6, now())
         ON CONFLICT (workspace_id, profile_id, dataset)
         DO UPDATE SET from_day = excluded.from_day, to_day = excluded.to_day`,
        [ctx.workspaceId, p.id, dataset, p.company, from, to],
      );
    }
  };
  const campaign = async (p: Profile, name = 'Mugs') => {
    const id = randomUUID();
    await owner.query(
      `INSERT INTO app.ads_campaigns (workspace_id, id, company_id, profile_id, amazon_campaign_id,
         name, ad_product, state, read_at)
       VALUES ($1, $2::uuid, $3, $4, $2::text, $5, 'sponsored_products', 'enabled', now())`,
      [ctx.workspaceId, id, p.company, p.id, name],
    );
    return id;
  };
  const spent = (p: Profile, campaignId: string, day: string, amount: number) =>
    owner.query(
      `INSERT INTO app.ads_campaign_days (workspace_id, profile_id, day, campaign_id, company_id,
         impressions, clicks, spend_pence, orders, units, sales_pence)
       VALUES ($1, $2, $3, $4, $5, 0, 0, $6, 0, 0, 0)`,
      [ctx.workspaceId, p.id, day, campaignId, p.company, amount],
    );
  /** What one product cost, as the report on advertised products has it. */
  const spentOn = (
    p: Profile,
    campaignId: string,
    day: string,
    sku: string | null,
    amount: number,
  ) =>
    owner.query(
      `INSERT INTO app.ads_product_days (workspace_id, profile_id, day, n, campaign_id, seller_sku,
         company_id, impressions, clicks, spend_pence, orders, units, sales_pence)
       SELECT $1, $2, $3::date, count(*), $4, $5, $6, 0, 0, $7, 0, 0, 0
         FROM app.ads_product_days WHERE workspace_id = $1 AND profile_id = $2 AND day = $3::date`,
      [ctx.workspaceId, p.id, day, campaignId, sku, p.company, amount],
    );
  const listing = (externalSku: string, sku: string | null, account = amazon) =>
    owner.query(
      `INSERT INTO app.listings (workspace_id, id, channel_account_id, provider, origin, external_sku,
         external_id, title, fulfilment, channel_qty, master_sku_id, mapping_source, mapped_at,
         stock_mode, discovered_at, last_seen_at, updated_at)
       VALUES ($1, $2, $3, 'amazon', 'amazon', $4, 'A' || $4, 'Item', 'mfn', 1, $5::uuid,
         CASE WHEN $5::uuid IS NULL THEN NULL ELSE 'manual' END,
         CASE WHEN $5::uuid IS NULL THEN NULL ELSE now() END, 'auto', now(), now(), now())`,
      [ctx.workspaceId, randomUUID(), account, externalSku, sku],
    );
  /** Amazon took it from a payout for adverts. */
  const adCharge = (net: number, on: string, vat = 0) =>
    fee(amazon, null, net, { on, vat, type: adFeeType });
  const bill = (net: number, on: string, over: { ads?: boolean; company?: string } = {}) =>
    costs.createExpense(ctx, by, {
      companyId: over.company ?? first,
      supplier: { name: 'A supplier' },
      supplierVatNumber: null,
      category: { name: 'Bills' },
      invoiceDate: on,
      dueDate: null,
      money: { basis: 'exclusive', amount: pence(BigInt(net)), rateBp: 2_000 },
      invoiceNumber: null,
      status: 'unpaid',
      paidDate: null,
      notes: null,
      carrierInvoice: false,
      adInvoice: over.ads ?? false,
    });
  /** The P&L's lines about adverts and what holds them otherwise. */
  const adLines = async (range = NOV, c = ctx, companyId?: string) => {
    const p = await pnl.profitAndLoss(c, {
      ...range,
      ...(companyId === undefined ? {} : { companyId }),
    });
    const sum = (line: string) =>
      p.figures.filter((f) => f.line === line).reduce((n, f) => n + (f.amount ?? 0n), 0n);
    return {
      adSpend: p.figures.find((f) => f.line === 'ad_spend')?.amount,
      fees: sum('channel_fees'),
      expenses: sum('expenses'),
      charges: p.adPayoutChargesLeftOut,
      invoices: p.adInvoicesLeftOut,
      netProfit: p.totals.netProfit,
    };
  };

  const breakdown = (what: ProfitBreakdownBy, c = ctx, range = NOV, companyId?: string) =>
    profit.breakdown(c, {
      range,
      before: OCT,
      by: what,
      ...(companyId === undefined ? {} : { companyId }),
    });
  const row = (rows: readonly ProfitBreakdownRow[], id: string | null) =>
    rows.find((r) => r.id === id);
  const summary = (c = ctx, companyId?: string) =>
    profit.summary(c, {
      range: NOV,
      before: OCT,
      ...(companyId === undefined ? {} : { companyId }),
    });

  beforeAll(async () => {
    cluster = await startRoleCluster('db-main', 'omnibridge', ['ob_owner', 'ob_app']);
    await migrateMain(cluster.connection('ob_owner'));
    db = new Kysely<MainDb>({
      dialect: new PostgresDialect({
        // ARCHITECTURE 7's planner settings, as db-main runs.
        pool: new pg.Pool({
          ...cluster.connection('ob_app'),
          max: 4,
          options: [
            'random_page_cost=1.1',
            'effective_io_concurrency=200',
            'effective_cache_size=1GB',
          ]
            .map((s) => `-c ${s}`)
            .join(' '),
        }),
      }),
    });
    owner = new pg.Pool({ connectionString: cluster.container.getConnectionUri(), max: 1 });
    profit = new ProfitRepository(db, { now: () => NOW });
    pnl = new FinanceFigureRepository(db, { now: () => NOW });
    costs = new FinanceRepository(db, {
      dataKeys: {} as FinanceOptions['dataKeys'],
      now: () => NOW,
    });
  }, 300_000);

  afterAll(async () => {
    await db.destroy();
    await owner.end();
    await cluster.container.stop();
  });

  // Each test has its own workspace: Amazon and eBay in the first company, a shop in the second.
  beforeEach(async () => {
    const workspaceId = randomUUID();
    const ids = Array.from({ length: 8 }, () => randomUUID());
    [first = '', second = '', amazon = '', ebay = '', shop = '', mug = '', bowl = ''] = ids;
    feeType = ids[7] ?? '';
    ctx = { workspaceId, companyIds: [first, second] };
    const userId = randomUUID();
    by = { actor: { kind: 'user', userId } };
    await owner.query(`INSERT INTO app.users (id, email, name) VALUES ($1::uuid, $2, 'Admin')`, [
      userId,
      `${userId}@example.test`,
    ]);
    await owner.query(`INSERT INTO app.workspaces (id, name) VALUES ($1, 'Profit')`, [workspaceId]);
    for (const [id, name] of [
      [first, 'Alpha'],
      [second, 'Beta'],
    ]) {
      await owner.query(
        `INSERT INTO app.companies (id, workspace_id, legal_name, trading_name, address_line1,
           address_city, address_postcode) VALUES ($1, $2, $3, $3, '1 Road', 'Town', 'TE1 1ST')`,
        [id, workspaceId, name],
      );
    }
    for (const [id, provider, name] of [
      [amazon, 'amazon', 'Marketplace'],
      [ebay, 'ebay', 'Bay'],
      [shop, 'website', 'Shop'],
    ]) {
      await owner.query(
        `INSERT INTO app.channel_accounts (id, workspace_id, company_id, provider, display_name)
         VALUES ($1, $2, $3, $4, $5)`,
        [id, workspaceId, companyOf(id ?? ''), provider, name],
      );
    }
    for (const [id, sku] of [
      [mug, 'MUG'],
      [bowl, 'BOWL'],
    ]) {
      await owner.query(
        `INSERT INTO app.master_skus (workspace_id, id, sku, title, short_description, created_at,
           updated_at) VALUES ($1, $2, $3, $3 || ' title', $3, now(), now())`,
        [workspaceId, id, sku],
      );
    }
    await owner.query(
      `INSERT INTO app.fee_types (workspace_id, id, provider, code, treatment, amount_includes_vat,
         decided_by, decided_at, created_at)
       VALUES ($1, $2, 'amazon', 'Commission', 'uk_vat', true, 'default', now(), now())`,
      [workspaceId, feeType],
    );
    adFeeType = randomUUID();
    await owner.query(
      `INSERT INTO app.fee_types (workspace_id, id, provider, code, treatment, amount_includes_vat,
         decided_by, decided_at, created_at)
       VALUES ($1, $2, 'amazon', 'ProductAdsPayment', 'uk_vat', true, 'default', now(), now())`,
      [workspaceId, adFeeType],
    );
  });

  it('[PRF-1][PRF-2] an order worked out by hand: every figure, by day, with the comparison', async () => {
    const o = await sell({
      lines: [
        { sku: mug, gross: 3_600, vat: 600, cogs: 500, quantity: 2 },
        { sku: bowl, gross: 1_200, vat: 200, cogs: 300 },
      ],
    });
    await fee(amazon, o.ref, 401, { vat: 80 });
    await label([o], 595);
    await refund(o, { gross: 600, vat: 100 });
    await sell({ on: '2026-10-05', lines: [{ sku: mug, gross: 1_200, vat: 200, cogs: 500 }] });
    await sell({ status: 'cancelled', lines: [{ sku: mug, gross: 9_999, vat: 0, cogs: 500 }] });

    const s = await summary();
    expect(s.current).toEqual({
      orders: 1,
      units: 3,
      grossSales: 4_800n,
      refunds: 600n,
      outputVat: 700n,
      channelFees: 401n,
      cogs: 1_300n,
      labelCost: 595n,
      adSpend: null,
      contributionProfit: 1_204n, // 4800 - 600 - 700 - 401 - 1300 - 595
      marginBp: 3_440, // 1204 / 3500
    });
    expect(s.previous).toMatchObject({ orders: 1, units: 1, contributionProfit: 500n });
    expect([s.series.length, s.beforeSeries.length]).toEqual([30, 31]);
    expect(s.series.find((p) => p.day === DAY)?.figures.grossSales).toBe(4_800n);
    expect(s.series.find((p) => p.day === '2026-11-12')?.figures).toMatchObject({
      orders: 0,
      refunds: 600n,
      contributionProfit: -500n,
      marginBp: null,
    });
    for (const [points, total] of [
      [s.series, s.current],
      [s.beforeSeries, s.previous],
    ] as const) {
      const sum = (key: 'grossSales' | 'channelFees' | 'contributionProfit') =>
        points.reduce((n, p) => n + p.figures[key], 0n);
      expect(sum('grossSales')).toBe(total.grossSales);
      expect(sum('channelFees')).toBe(total.channelFees);
      expect(sum('contributionProfit')).toBe(total.contributionProfit);
    }
  });

  it('[PRF-3] fees and labels are split over the lines by net sales, exactly, and marked', async () => {
    const o = await sell({
      lines: [
        { sku: mug, gross: 3_600, vat: 600, cogs: 500 },
        { sku: bowl, gross: 1_260, vat: 60, cogs: 300, rate: 500 },
        { sku: null, gross: 100, vat: 17 },
      ],
    });
    await fee(amazon, o.ref, 401);
    await label([o], 595);
    // Net sales of 30.00, 12.00 and 0.83. The rounded running totals of the fees are 281, 393 and
    // 401; of the label 417, 583 and 595.
    const [feeMug, feeBowl, feeRest] = [281n, 112n, 8n];
    const [labelMug, labelBowl, labelRest] = [417n, 166n, 12n];

    const rows = await breakdown('sku');
    expect(row(rows, mug)).toMatchObject({
      name: 'MUG',
      title: 'MUG title',
      units: 1,
      allocated: true,
      figures: {
        grossSales: 3_600n,
        outputVat: 600n,
        channelFees: feeMug,
        labelCost: labelMug,
        cogs: 500n,
      },
    });
    // Its own VAT rate, not the order's average.
    expect(row(rows, bowl)?.figures).toMatchObject({
      grossSales: 1_260n,
      outputVat: 60n,
      channelFees: feeBowl,
      labelCost: labelBowl,
    });
    expect(row(rows, null)).toMatchObject({
      name: null,
      units: 1,
      figures: { grossSales: 100n, channelFees: feeRest, labelCost: labelRest },
    });
    // The largest sales first, the rest last.
    expect(rows.map((r) => r.id)).toEqual([mug, bowl, null]);
  });

  it('[PRF-3] an order of one line is not an estimate, and what has no order has no SKU', async () => {
    const o = await sell({ lines: [{ sku: mug, gross: 1_200, vat: 200 }] });
    await fee(amazon, o.ref, 150);
    await fee(amazon, null, 2_500); // the monthly subscription
    await fee(amazon, 'O-of-somebody-else', 70);
    const rows = await breakdown('sku');
    expect(row(rows, mug)).toMatchObject({ allocated: false, figures: { channelFees: 150n } });
    expect(row(rows, null)?.figures).toMatchObject({ grossSales: 0n, channelFees: 2_570n });
  });

  it('[PRF-5] the row without a SKU is an estimate only when it holds a share of a split', async () => {
    const alone = await sell({ lines: [{ sku: null, gross: 1_200, vat: 200 }] });
    await fee(amazon, alone.ref, 150);
    await label([alone], 595);
    await fee(amazon, null, 2_500); // the monthly subscription
    // Two lines, and nothing to split over them.
    const lines = [
      { sku: mug, gross: 1_200, vat: 200 },
      { sku: null, gross: 1_200, vat: 200 },
    ];
    const shared = await sell({ lines });
    expect(row(await breakdown('sku'), null)).toMatchObject({
      allocated: false,
      figures: { channelFees: 2_650n, labelCost: 595n },
    });

    await fee(amazon, shared.ref, 100);
    const rows = await breakdown('sku');
    expect(row(rows, mug)).toMatchObject({ allocated: true, figures: { channelFees: 50n } });
    expect(row(rows, null)).toMatchObject({ allocated: true, figures: { channelFees: 2_700n } });

    // A split label alone does the same.
    const october = await sell({ on: '2026-10-05', lines });
    await label([october], 400, { on: '2026-10-05' });
    expect(row(await breakdown('sku', ctx, OCT), null)).toMatchObject({
      allocated: true,
      figures: { channelFees: 0n, labelCost: 200n },
    });
  });

  it('[PRF-3][SHP-7] one label on several orders goes to each by its share, and a part shipment to its lines', async () => {
    const a = await sell({ lines: [{ sku: mug, gross: 1_200, vat: 200 }] });
    const b = await sell({
      lines: [
        { sku: bowl, gross: 600, vat: 100 },
        { sku: mug, gross: 600, vat: 100 },
      ],
    });
    await label([a, b], 595); // 298 + 297
    await label([b], 400, { lines: [b.lines[0] ?? ''] });
    await label([a], 999, { status: 'voided' });
    const rows = await breakdown('sku');
    // 297 over two equal lines: the penny goes to the first, the bowl.
    expect(row(rows, bowl)?.figures.labelCost).toBe(549n);
    expect(row(rows, mug)?.figures.labelCost).toBe(446n);
    expect(row(await breakdown('channel_account'), amazon)?.figures.labelCost).toBe(995n);
  });

  it('[PRF-3][INV-3] a refund goes to the lines it names, and goods put back to their own line', async () => {
    const o = await sell({
      lines: [
        { sku: mug, gross: 1_200, vat: 200, cogs: 300, quantity: 2 },
        { sku: bowl, gross: 1_200, vat: 200, cogs: 500 },
      ],
    });
    const [m = '', b = ''] = o.lines;
    await refund(o, {
      gross: 600,
      vat: 100,
      lines: [
        { line: m, amount: 600, quantity: 1 },
        { line: b, amount: 0, quantity: 0 },
      ],
      back: '2026-11-20',
    });
    // It names no line: by what each still has, 6.00 and 12.00 (ADR-122 6).
    await refund(o, { gross: 101, vat: 17 });
    const rows = await breakdown('sku');
    expect(row(rows, mug)?.figures).toMatchObject({ refunds: 634n, outputVat: 94n, cogs: 300n });
    expect(row(rows, bowl)?.figures).toMatchObject({ refunds: 67n, outputVat: 189n, cogs: 500n });
  });

  it('[PRF-3] a refund that names only some of its lines gives them that, and the others the rest', async () => {
    const a = { sku: mug, gross: 12_000, vat: 2_000 };
    const b = { sku: bowl, gross: 6_000, vat: 1_000 };
    const refunds = async () => {
      const rows = await breakdown('sku');
      return [mug, bowl].map((id) => row(rows, id)?.figures.refunds);
    };
    const named = (line: string | undefined, amount: number) => ({
      lines: [{ line: line ?? '', amount, quantity: 1 }],
    });
    const o = await sell({ lines: [a, b] });
    await refund(o, { gross: 18_000, vat: 3_000, ...named(o.lines[0], 12_000) });
    expect(await refunds()).toEqual([12_000n, 6_000n]);
    const all = row(await breakdown('sku'), bowl)?.figures;
    expect(all).toMatchObject({ grossSales: 6_000n, outputVat: 0n, contributionProfit: 0n });

    // What earlier refunds took is gone: A has 2,000 left of the 5,000 that names it, B gets the rest.
    const p = await sell({ lines: [a, b] });
    await refund(p, { gross: 10_000, vat: 1_667, on: '2026-10-20', ...named(p.lines[0], 10_000) });
    await refund(p, { gross: 5_000, vat: 833, ...named(p.lines[0], 5_000) });
    expect(await refunds()).toEqual([12_000n + 2_000n, 6_000n + 3_000n]);
  });

  it('[PRF-3] a refund that names nothing goes by what each line still has, once another of the order names one', async () => {
    const a = { sku: mug, gross: 12_000, vat: 2_000 };
    const b = { sku: bowl, gross: 6_000, vat: 1_000 };
    const refunds = async (range = NOV) => {
      const rows = await breakdown('sku', ctx, range);
      return [mug, bowl].map((id) => row(rows, id)?.figures.refunds ?? 0n);
    };
    const named = (line: string | undefined, amount: number) => ({
      gross: amount,
      vat: Math.round(amount / 6),
      lines: [{ line: line ?? '', amount, quantity: 1 }],
    });
    // A goes back in full, then the rest of the order: that is B, not two thirds A.
    const o = await sell({ lines: [a, b] });
    await refund(o, named(o.lines[0], 12_000));
    await refund(o, { gross: 6_000, vat: 1_000, on: '2026-11-14' });
    expect(await refunds()).toEqual([12_000n, 6_000n]);
    expect(row(await breakdown('sku'), bowl)?.figures).toMatchObject({
      outputVat: 0n,
      contributionProfit: 0n,
    });

    // The same when the one that names a line was in another month, before it or after it.
    const early = await sell({ lines: [a, b], on: '2026-10-02' });
    await refund(early, { ...named(early.lines[0], 12_000), on: '2026-10-20' });
    await refund(early, { gross: 6_000, vat: 1_000, on: '2026-11-15' });
    expect(await refunds(OCT)).toEqual([12_000n, 0n]);
    expect(await refunds()).toEqual([12_000n, 12_000n]);

    // Two at the same moment: the one that names a line counts first, whichever was stored first.
    const [was, times] = [await refunds(), 6];
    for (let i = 0; i < times; i += 1) {
      const same = await sell({ lines: [a, b] });
      await refund(same, { gross: 6_000, vat: 1_000 });
      await refund(same, named(same.lines[0], 12_000));
    }
    expect(await refunds()).toEqual([
      (was[0] ?? 0n) + BigInt(times) * 12_000n,
      (was[1] ?? 0n) + BigInt(times) * 6_000n,
    ]);

    // An order whose refunds all name nothing goes by net sales, as before.
    const plain = await sell({ lines: [a, b], on: '2026-10-02' });
    await refund(plain, { gross: 9_000, vat: 1_500, on: '2026-10-21' });
    await refund(plain, { gross: 3_000, vat: 500, on: '2026-10-22' });
    expect(await refunds(OCT)).toEqual([12_000n + 8_000n, 4_000n]);

    // More than the order was: nobody has anything left, and it still adds up.
    await refund(early, { gross: 300, vat: 50, on: '2026-11-16' });
    expect((await refunds()).reduce((x, y) => x + y, 0n)).toBe(24_300n + BigInt(times) * 18_000n);
  });

  it('[PRF-2][PRF-3][PRF-6] a refund of the last penny of VAT is not lost', async () => {
    const o = await sell({ lines: [{ sku: mug, gross: 1_200, vat: 200, cogs: 100 }] });
    await fee(amazon, o.ref, 0);
    await refund(o, { gross: 1, vat: 1 });
    const want = { refunds: 1n, outputVat: 199n, contributionProfit: 900n };
    expect((await summary()).current).toMatchObject(want);
    for (const by of BY) {
      const rows = await breakdown(by);
      expect(
        rows.reduce((n, r) => n + r.figures.outputVat, 0n),
        by,
      ).toBe(199n);
    }
    expect(row(await breakdown('sku'), mug)?.figures).toMatchObject(want);
    expect((await profit.order(ctx, o.id)).sales).toEqual({
      exVat: 1_000n,
      vat: 199n,
      incVat: 1_199n,
    });
  });

  /** Orders, refunds, fees and labels of every shape, in October and November. */
  const muddle = async (seed: number, orders = 60) => {
    const upTo = prng(seed);
    const all: Order[] = [];
    for (let i = 0; i < orders; i += 1) {
      const account = [amazon, ebay, shop][upTo(2)] ?? amazon;
      const on = `2026-${upTo(1) === 0 ? '10' : '11'}-${String(1 + upTo(29)).padStart(2, '0')}`;
      const o = await sell({
        account,
        on,
        lines: Array.from({ length: 1 + upTo(3) }, () => {
          const rate = [0, 500, 2_000][upTo(2)] ?? 0;
          const gross = upTo(5_000);
          return {
            sku: [mug, bowl, null][upTo(2)] ?? null,
            gross,
            vat: Math.round((gross * rate) / (10_000 + rate)),
            cogs: upTo(4) === 0 ? null : upTo(900),
            quantity: 1 + upTo(3),
            rate,
          };
        }),
      });
      all.push(o);
      for (let n = upTo(2); n > 0; n -= 1) {
        await fee(account, upTo(5) === 0 ? null : o.ref, upTo(700) - 50, { vat: upTo(80), on });
      }
      if (upTo(3) === 0) {
        const gross = upTo(400);
        await refund(o, {
          gross,
          vat: Math.floor(gross / 6),
          ...(upTo(1) === 0
            ? {}
            : {
                lines: o.lines.map((line) => ({ line, amount: upTo(200), quantity: 1 })),
                back: '2026-11-25',
              }),
        });
      }
      if (upTo(1) === 0) await label([o], upTo(900), { on });
    }
    const pair = all.filter((o) => o.account === amazon).slice(0, 3);
    await label(pair, 1_000);
  };

  it('[PRF-2][FIN-2] the shared lines equal the Finance P&L, combined and per company', async () => {
    await muddle(1);
    for (const companyId of [undefined, first, second]) {
      const s = await summary(ctx, companyId);
      const p = await pnl.profitAndLoss(ctx, {
        ...NOV,
        ...(companyId === undefined ? {} : { companyId }),
      });
      const sum = (line: string) =>
        p.figures.filter((f) => f.line === line).reduce((n, f) => n + (f.amount ?? 0n), 0n);
      const c = s.current;
      expect(c.grossSales - c.refunds - c.outputVat).toBe(sum('sales') + sum('refunds'));
      expect([c.channelFees, c.cogs, c.labelCost]).toEqual([
        sum('channel_fees'),
        sum('cogs'),
        sum('labels'),
      ]);
      // Here nothing but these lines is in the P&L.
      expect(c.contributionProfit).toBe(p.totals.netProfit);
    }
  });

  it('[PRF-3] every breakdown adds up to its total, to the penny, on three muddles of orders', async () => {
    const named = await profit.createCluster(ctx, by, { name: 'Own', accountIds: [shop, ebay] });
    for (const seed of [2, 3, 4]) {
      await muddle(seed, 40);
      const s = await summary();
      for (const what of BY) {
        const rows = await breakdown(what);
        const keys = [
          'grossSales',
          'refunds',
          'outputVat',
          'channelFees',
          'cogs',
          'labelCost',
          'contributionProfit',
        ] as const;
        for (const key of keys) {
          const sum = rows.reduce((n, r) => n + r.figures[key], 0n);
          expect(sum, `${what} ${key}`).toBe(s.current[key]);
        }
        const before = rows.reduce((n, r) => n + r.beforeContribution, 0n);
        expect(before, what).toBe(s.previous.contributionProfit);
        if (what === 'sku') {
          expect(rows.reduce((n, r) => n + (r.units ?? 0), 0)).toBe(s.current.units);
        } else {
          expect(rows.every((r) => r.units === null && !r.allocated)).toBe(true);
        }
      }
      const clusters = await breakdown('cluster');
      expect(clusters.map((r) => [r.id, r.name, r.channelAccounts])).toEqual([
        [named.id, 'Own', 2],
        [null, null, 1],
      ]);
    }
  });

  it('[PRF-4][EBAY-11] companies and channel accounts come by name, whatever they sold', async () => {
    await sell({ account: amazon, lines: [{ sku: mug, gross: 90_000, vat: 0 }] });
    await sell({ account: ebay, lines: [{ sku: mug, gross: 100, vat: 0 }] });
    await sell({ account: shop, lines: [{ sku: mug, gross: 50_000, vat: 0 }] });
    expect((await breakdown('channel_account')).map((r) => [r.name, r.provider])).toEqual([
      ['Bay', 'ebay'],
      ['Marketplace', 'amazon'],
      ['Shop', 'website'],
    ]);
    expect((await breakdown('company')).map((r) => [r.name, r.channelAccounts])).toEqual([
      ['Alpha', 2],
      ['Beta', 1],
    ]);
  });

  it('[PRF-4][EBAY-11][TEN-5] a one-company user sees one company, in every view', async () => {
    await profit.createCluster(ctx, by, { name: 'Mixed', accountIds: [amazon, shop] });
    await profit.createCluster(ctx, by, { name: 'Only Alpha', accountIds: [ebay] });
    const mine = await sell({ account: shop, lines: [{ sku: mug, gross: 1_200, vat: 200 }] });
    const theirs = await sell({ lines: [{ sku: bowl, gross: 6_000, vat: 1_000 }] });
    await fee(amazon, theirs.ref, 500);
    await label([theirs], 595);
    const beta = only(second);

    const s = await summary(beta);
    expect(s.companyIds).toEqual([second]);
    expect(s.current).toMatchObject({ orders: 1, grossSales: 1_200n, channelFees: 0n });
    for (const what of BY) {
      const rows = await breakdown(what, beta);
      expect(rows.map((r) => r.figures.grossSales)).toEqual([1_200n]);
    }
    expect(row(await breakdown('sku', beta), bowl)).toBeUndefined();
    expect((await profit.clusters(beta)).map((c) => [c.name, c.accounts.length])).toEqual([
      ['Mixed', 1],
    ]);
    expect((await breakdown('cluster', beta))[0]?.channelAccounts).toBe(1);
    expect((await profit.order(beta, mine.id)).sales.incVat).toBe(1_200n);
    expect(await refusal(profit.order(beta, theirs.id))).toBe('not_found');
    expect(await refusal(summary(beta, first))).toBe('not_found');
    expect(await refusal(breakdown('sku', beta, NOV, first))).toBe('not_found');
  });

  it('[PRF-5] what is not final is counted', async () => {
    const clean = await sell({ lines: [{ sku: mug, gross: 1_200, vat: 200, cogs: 1 }] });
    await fee(amazon, clean.ref, 100, { vat: 20 });
    await label([clean], 595);
    const none = {
      feesEstimated: false,
      ordersWithoutFees: 0,
      linesWithoutCogs: 0,
      labelsWithoutCost: 0,
      linesWithProvisionalVat: 0,
      adSpendProvisional: false,
    };
    expect((await summary()).signals).toEqual(none);

    const late = await sell({
      account: ebay,
      lines: [
        { sku: mug, gross: 1_200, vat: 200 },
        { sku: null, gross: 1_200, vat: 200, rate: null },
      ],
    });
    await label([late], null);
    await fee(amazon, clean.ref, 100, { vat: 20, source: 'derived' });
    // A website charges no channel fee.
    await sell({ account: shop, lines: [{ sku: mug, gross: 1_200, vat: 200, cogs: 1 }] });
    expect((await summary()).signals).toEqual({
      feesEstimated: true,
      ordersWithoutFees: 1,
      linesWithoutCogs: 2,
      labelsWithoutCost: 1,
      linesWithProvisionalVat: 1,
      adSpendProvisional: false,
    });
  });

  it('[PRF-5][FEE-1] an order whose fee moved to another order waits for its fees again', async () => {
    const lines = [{ sku: mug, gross: 1_200, vat: 200, cogs: 100 }];
    const [was, is] = [await sell({ lines }), await sell({ lines })];
    const channels = new ChannelFinanceRepository(db);
    const say = async (orderRef: string, amount = -120) => {
      const part = { line: 'fee:X', kind: 'fee' as const, code: 'X', amount, vat: null };
      const head = { transactionRef: 'T-1', orderRef, payoutRef: null, postedAt: NOW };
      await channels.storeEntries(
        ctx,
        { channelAccountId: amazon, companyId: first, provider: 'amazon' },
        [{ ...head, parts: amount === 0 ? [] : [part] }],
        NOW,
      );
      const missing = [was, is].map(
        async (o) => (await profit.order(ctx, o.id)).signals.feesMissing,
      );
      return [...(await Promise.all(missing)), (await summary()).signals.ordersWithoutFees];
    };
    expect(await say(was.ref)).toEqual([false, true, 1]);
    expect(await say(was.ref, -240)).toEqual([false, true, 1]);
    expect(await say(is.ref, -240)).toEqual([true, false, 1]);
    // Taken away is an answer too: no fee.
    expect(await say(is.ref, 0)).toEqual([true, false, 1]);
  });

  it('[PRF-6] the example of C4 on a real order', async () => {
    const o = await sell({ lines: [{ sku: mug, gross: 5_697, vat: 950, cogs: 1_937 }] });
    await fee(amazon, o.ref, 872, { vat: 174 });
    await label([o], 595);
    // Months later, and still this order's.
    await fee(amazon, o.ref, 10, { vat: 2, on: '2026-12-10' });
    await fee(amazon, o.ref, -10, { vat: -2, on: '2026-12-11' });
    const line = (exVat: bigint, vat: bigint) => ({ exVat, vat, incVat: exVat + vat });
    expect(await profit.order(ctx, o.id)).toEqual({
      sales: line(4_747n, 950n),
      channelFees: line(-872n, -174n),
      labelCost: line(-595n, -119n),
      cogs: line(-1_937n, -387n),
      profit: line(1_343n, 270n),
      marginBp: 2_829,
      adSpendEstimate: null,
      signals: {
        feesEstimated: false,
        feesMissing: false,
        linesWithoutCogs: 0,
        labelsWithoutCost: 0,
        vatProvisional: false,
        marketplaceVat: false,
      },
    });
  });

  it('[PRF-6][CAT-4][SHP-7][SHP-9] purchase VAT follows the SKU, and a shared label counts by its share', async () => {
    await owner.query(`UPDATE app.master_skus SET purchase_vat_rate_bp = 0 WHERE id = $1`, [bowl]);
    const o = await sell({
      lines: [
        { sku: mug, gross: 1_050, vat: 50, cogs: 400, rate: 500 },
        { sku: bowl, gross: 1_200, vat: 200, cogs: 300 },
      ],
    });
    const other = await sell({ lines: [{ sku: mug, gross: 1_200, vat: 200 }] });
    await label([other, o], 595);
    const card = await profit.order(ctx, o.id);
    expect(card.cogs).toEqual({ exVat: -700n, vat: -20n, incVat: -720n });
    expect(card.labelCost).toEqual({ exVat: -297n, vat: -59n, incVat: -356n });
  });

  it('[PRF-5][PRF-6] an order says what is missing, and invents no fee', async () => {
    const o = await sell({ lines: [{ sku: null, gross: 1_200, vat: 200, rate: null }] });
    await label([o], null);
    expect(await profit.order(ctx, o.id)).toMatchObject({
      channelFees: null,
      labelCost: null,
      cogs: null,
      profit: { exVat: 1_000n },
      signals: {
        feesMissing: true,
        linesWithoutCogs: 1,
        labelsWithoutCost: 1,
        vatProvisional: true,
      },
    });
    const own = await sell({ account: shop, lines: [{ sku: mug, gross: 1_200, vat: 200 }] });
    const card = await profit.order(ctx, own.id);
    expect(card.channelFees).toEqual({ exVat: 0n, vat: 0n, incVat: 0n });
    expect(card.signals.feesMissing).toBe(false);
  });

  it('[PRF-6][FIN-5] where the marketplace accounts for the VAT the sales VAT is 0, and it says so', async () => {
    await owner.query(
      `INSERT INTO app.channel_vat_settings (workspace_id, channel_account_id, from_day, accounting,
         created_at) VALUES ($1, $2, '2026-11-01', 'marketplace_accounts_for_vat', now())`,
      [ctx.workspaceId, amazon],
    );
    const o = await sell({ lines: [{ sku: mug, gross: 1_200, vat: 200 }] });
    const card = await profit.order(ctx, o.id);
    expect(card.sales).toEqual({ exVat: 1_000n, vat: 0n, incVat: 1_000n });
    expect(card.signals.marketplaceVat).toBe(true);
    expect((await summary()).current).toMatchObject({ grossSales: 1_000n, outputVat: 0n });
  });

  // ---- Ad spend counts once (T-1901, ADR-116 11) ----

  it('[AD-6][PRF-2] ad spend counts once: payout charges and a marked invoice step aside from the first day held, and come back', async () => {
    await adCharge(500, '2026-11-05', 100);
    await adCharge(700, '2026-11-15', 140);
    await fee(amazon, null, 90, { on: '2026-11-15' }); // no advert
    await bill(900, '2026-11-20', { ads: true });
    await bill(60, '2026-11-20');
    const without = {
      adSpend: null,
      fees: 1_290n,
      expenses: 960n,
      charges: 0n,
      invoices: 0n,
      netProfit: -2_250n,
    };
    expect(await adLines()).toEqual(without);
    expect((await summary()).current).toMatchObject({ adSpend: null, channelFees: 1_290n });
    const vat = await pnl.settlement(ctx, first, { from: '2026-10-01', to: '2026-12-31' });

    // Connected, and no report read yet: nothing changes.
    const p = await adsProfile();
    const c = await campaign(p);
    expect(await adLines()).toEqual(without);

    await held(p, '2026-11-10');
    await spent(p, c, '2026-11-10', 300);
    await spent(p, c, '2026-11-15', 401);
    expect(await adLines()).toEqual({
      adSpend: 701n,
      fees: 590n,
      expenses: 60n,
      charges: 700n,
      invoices: 900n,
      netProfit: -1_351n,
    });
    expect((await summary()).current).toMatchObject({
      adSpend: 701n,
      channelFees: 590n,
      contributionProfit: -1_291n,
    });
    // Before the first day the payout and the invoice are all there is.
    expect(await adLines({ from: '2026-11-01', to: '2026-11-09' })).toMatchObject({
      adSpend: 0n,
      fees: 500n,
      charges: 0n,
    });
    // An older day read later moves the first day back.
    await held(p, '2026-11-01');
    expect(await adLines()).toMatchObject({ adSpend: 701n, fees: 90n, charges: 1_200n });
    // VQ-2: the VAT of all three is claimed as always.
    expect(
      (await pnl.settlement(ctx, first, { from: '2026-10-01', to: '2026-12-31' })).figures,
    ).toEqual(vat.figures);

    await owner.query(
      `SELECT set_config('app.workspace_id', $1, false), app.ads_profile_data_purge($2)`,
      [ctx.workspaceId, p.id],
    );
    expect(await adLines()).toEqual(without);
    expect((await summary()).current).toMatchObject({ adSpend: null, channelFees: 1_290n });
  });

  it('[ADS-5][AD-6][PRF-2] uploaded reports count once too: a charge steps aside only for days that were uploaded, and all of them for a connection', async () => {
    const id = randomUUID();
    await owner.query(
      `INSERT INTO app.ads_profiles (workspace_id, id, company_id, source, amazon_account_id,
         created_at, updated_at) VALUES ($1, $2, $3, 'csv', $4, now(), now())`,
      [ctx.workspaceId, id, first, amazon],
    );
    const p = { id, account: randomUUID(), company: first };
    await adCharge(700, '2026-11-15');
    await adCharge(500, '2026-11-30');
    await bill(900, '2026-11-15', { ads: true });
    const c = await campaign(p);
    await held(p, '2026-11-01', '2026-11-14');
    await spent(p, c, '2026-11-14', 650);
    // Nothing was uploaded for the two weeks before the 30th: its charge stays a cost.
    expect(await adLines()).toMatchObject({
      adSpend: 650n,
      fees: 500n,
      charges: 700n,
      invoices: 900n,
    });
    expect((await summary()).current).toMatchObject({ adSpend: 650n, channelFees: 500n });

    const live = await adsProfile();
    expect(await adLines()).toMatchObject({ adSpend: null, fees: 1_200n, charges: 0n });
    expect((await summary()).current).toMatchObject({ adSpend: null, channelFees: 1_200n });
    await held(live, '2026-11-20');
    await spent(live, await campaign(live), '2026-11-20', 480);
    expect(await adLines()).toMatchObject({ adSpend: 480n, fees: 700n, charges: 500n });
    for (const what of BY) {
      const rows = await breakdown(what);
      expect(
        rows.reduce((n, r) => n + (r.figures.adSpend ?? 0n), 0n),
        what,
      ).toBe(480n);
    }
  });

  it('[AD-6][PRF-2] a payout charge of the profile’s own seller counts once, also where nobody linked the two', async () => {
    const sellerId = `A${randomUUID().replaceAll('-', '').slice(0, 14).toUpperCase()}`;
    const p = await adsProfile(null);
    await held(p, '2026-11-01');
    await spent(p, await campaign(p), '2026-11-15', 401);
    await adCharge(700, '2026-11-15', 140);
    const named = (id: string) =>
      owner.query('UPDATE app.ads_profiles SET seller_id = $1 WHERE id = $2', [id, p.id]);
    await owner.query(
      `INSERT INTO app.amazon_accounts (workspace_id, channel_account_id, company_id,
         selling_partner_id, authorised_at, created_at) VALUES ($1, $2, $3, $4, now(), now())`,
      [ctx.workspaceId, amazon, first, sellerId],
    );
    // Another seller's adverts are not in these reports: its charge is a cost of its own.
    await named('A0OTHERSELLER');
    expect(await adLines()).toMatchObject({ adSpend: 401n, fees: 700n, charges: 0n });
    await named(sellerId);
    expect(await adLines()).toMatchObject({ adSpend: 401n, fees: 0n, charges: 700n });
    expect((await summary()).current).toMatchObject({ adSpend: 401n, channelFees: 0n });
  });

  describe('a seller account that was deleted and connected again (F-M19-milestone-01)', () => {
    const later = new Date('2026-12-14T09:00:00.000Z');
    /** The seller account Amazon knows by this ID; `null` makes a new one. */
    const seller = async (id: string | null, sellerId: string) => {
      const account = id ?? randomUUID();
      if (id === null) {
        await owner.query(
          `INSERT INTO app.channel_accounts (id, workspace_id, company_id, provider, display_name)
           VALUES ($1, $2, $3, 'amazon', 'Marketplace, again')`,
          [account, ctx.workspaceId, first],
        );
      }
      await owner.query(
        `INSERT INTO app.amazon_accounts (workspace_id, channel_account_id, company_id,
           selling_partner_id, uk_confirmed_at, authorised_at, created_at)
         VALUES ($1, $2, $3, $4, now(), now(), now())`,
        [ctx.workspaceId, account, first, sellerId],
      );
      return account;
    };
    const leave = async (account: string) => {
      await owner.query('UPDATE app.channel_accounts SET archived_at = now() WHERE id = $1', [
        account,
      ]);
      expect(
        await new AmazonAccountRepository(db).startDeletion(ctx, account, 'disconnected', NOW),
      ).toBe(true);
    };
    const dayTen = async (account: string) => {
      expect(await new AmazonAccountRepository(db).markDeleted(ctx, account, NOW, later)).toBe(
        true,
      );
    };
    const pick = async (p: Profile, amazonAccountId: string | null) => {
      const { rows } = await owner.query<{ id: string }>(
        'SELECT amazon_profile_id AS id FROM app.ads_profiles WHERE id = $1',
        [p.id],
      );
      await new AdsAccountRepository(db).setProfiles(
        ctx,
        by,
        {
          channelAccountId: p.account,
          profiles: [{ amazonProfileId: rows[0]?.id ?? '', amazonAccountId }],
          deleteRemoved: false,
        },
        later,
      );
    };
    const sellerId = () => `A${randomUUID().replaceAll('-', '').slice(0, 14).toUpperCase()}`;
    /** The reports hold the adverts: the charge of 7.00 is named and is no cost. */
    const once = async (what: string) => {
      expect(await adLines(), what).toMatchObject({
        adSpend: 401n,
        fees: 0n,
        charges: 700n,
        netProfit: -401n,
      });
      expect((await summary()).current, what).toMatchObject({
        adSpend: 401n,
        channelFees: 0n,
        contributionProfit: -401n,
      });
    };

    it.each([true, false])(
      '[AD-6][PRF-2][PL-2] past advert charges still count once (linked: %s)',
      async (linked) => {
        const id = sellerId();
        const p = await adsProfile(linked ? amazon : null);
        await owner.query('UPDATE app.ads_profiles SET seller_id = $1 WHERE id = $2', [id, p.id]);
        await seller(amazon, id);
        await held(p, '2026-11-01');
        await spent(p, await campaign(p), '2026-11-15', 401);
        await adCharge(700, '2026-11-15');
        await once('at the start');
        await leave(amazon);
        await dayTen(amazon);
        await once('after day 10');
        await pick(p, await seller(null, id));
        await once('connected again');
        await pick(p, null);
        await once('profiles saved once more');
      },
    );

    it('[AD-6][PRF-2] the new account is picked before day 10, by a profile that names no seller', async () => {
      const p = await adsProfile(amazon);
      await seller(amazon, sellerId());
      await held(p, '2026-11-01');
      await spent(p, await campaign(p), '2026-11-15', 401);
      await adCharge(700, '2026-11-15');
      await leave(amazon);
      await pick(p, await seller(null, sellerId()));
      await once('picked');
      await dayTen(amazon);
      await once('after day 10');
    });

    describe('and its Ads account too, so that nothing says which seller the old payouts were', () => {
      const orderOf = (account: string, ref: string) =>
        owner.query(
          `INSERT INTO app.orders (workspace_id, id, company_id, channel_account_id, provider,
             external_order_id, pii_subject, status, raw_status, placed_at, source_updated_at,
             tax_point_date, goods_pence, gross_pence, stock_moves, origin, created_at, updated_at)
           VALUES ($1, gen_random_uuid(), $2, $3::uuid, 'amazon', $4::text,
             $3::uuid::text || ':' || $4, 'dispatched', 'Shipped', $5::date, $5::date, $5::date, 1, 1,
             false, 'amazon', now(), now())`,
          [ctx.workspaceId, first, account, ref, DAY],
        );
      /** Both accounts at day 10, then both connected again: the reports hold the old days. */
      const bothBack = async () => {
        const id = sellerId();
        const old = await adsProfile(amazon);
        await seller(amazon, id);
        await held(old, '2026-11-01');
        await spent(old, await campaign(old), '2026-11-15', 401);
        await adCharge(700, '2026-11-15');
        await orderOf(amazon, '026-0000000-0000001');
        await leave(amazon);
        await dayTen(amazon);
        await owner.query(
          `SELECT set_config('app.workspace_id', $1, false), app.ads_account_data_purge($2, now())`,
          [ctx.workspaceId, old.account],
        );
        // The Ads data has gone, so the payouts are the cost again.
        expect(await adLines()).toMatchObject({ adSpend: null, fees: 700n, charges: 0n });
        const back = await seller(null, id);
        const p = await adsProfile(back);
        await held(p, '2026-11-01');
        await spent(p, await campaign(p), '2026-11-15', 401);
        return back;
      };
      const link = () => new AdsAccountRepository(db).linkReturnedSellers(ctx);

      it('[AD-6][PRF-2] one order number that both accounts have proves it is the same seller: the charges count once', async () => {
        const back = await bothBack();
        await orderOf(back, '026-0000000-0000001');
        expect(await link()).toBe(1);
        await once('both came back');
        expect(await link()).toBe(0);
      });

      it('[AD-6][PRF-2] without such an order nothing is guessed: another seller of the company keeps its costs', async () => {
        const back = await bothBack();
        await orderOf(back, '026-0000000-0000002');
        expect(await link()).toBe(0);
        expect(await adLines()).toMatchObject({ adSpend: 401n, fees: 700n, charges: 0n });
      });

      it('[AD-6][TEN-3] an account that never left is not linked, whatever its orders say', async () => {
        await seller(amazon, sellerId());
        await orderOf(amazon, '026-0000000-0000001');
        await adCharge(700, '2026-11-15');
        const other = await seller(null, sellerId());
        await orderOf(other, '026-0000000-0000001');
        const p = await adsProfile(other);
        await held(p, '2026-11-01');
        await spent(p, await campaign(p), '2026-11-15', 401);
        expect(await link()).toBe(0);
        expect(await adLines()).toMatchObject({ adSpend: 401n, fees: 700n, charges: 0n });
      });
    });

    it('[AD-6][ADS-5] an uploaded report points to the new account and keeps the old one', async () => {
      const upload = (day: string) =>
        new AdsImportRepository(db, { now: () => later }).run(ctx, by, {
          companyId: first,
          report: 'campaigns',
          apply: true,
          rows: [
            {
              ...{ day, campaign: 'Mugs', adGroup: null, target: null, matchType: null },
              ...{ searchTerm: null, asin: null, sku: null, impressions: 10, clicks: 1 },
              ...{ spend: pence(401n), sales: pence(0n), orders: 0, units: 0 },
            },
          ],
        });
      const id = sellerId();
      await seller(amazon, id);
      await adCharge(700, '2026-11-15');
      await upload('2026-11-15');
      await once('uploaded');
      await leave(amazon);
      await dayTen(amazon);
      await seller(null, id);
      await upload('2026-11-15');
      await once('uploaded again');
    });

    it('[AD-6][PRF-2] a wrong seller account that is put right is let go: its adverts are its own', async () => {
      const p = await adsProfile(amazon);
      await seller(amazon, sellerId());
      await held(p, '2026-11-01');
      await spent(p, await campaign(p), '2026-11-15', 401);
      await adCharge(700, '2026-11-15');
      await pick(p, await seller(null, sellerId()));
      expect(await adLines()).toMatchObject({ adSpend: 401n, fees: 700n, charges: 0n });
    });
  });

  it('[AD-6][PRF-3][FIN-2] on three muddles with adverts the P&L, Sales & Profit, every breakdown and the rows agree to the penny', async () => {
    await listing('AD-MUG', mug);
    await listing('AD-BOWL', bowl);
    await listing('AD-LOOSE', null);
    const linked = await adsProfile();
    const loose = await adsProfile(null, second);
    const campaigns = [await campaign(linked, 'One'), await campaign(linked, 'Two')];
    const other = await campaign(loose, 'Three');
    for (const seed of [11, 12, 13]) {
      const upTo = prng(seed);
      const day = () =>
        `2026-${upTo(1) === 0 ? '10' : '11'}-${String(1 + upTo(29)).padStart(2, '0')}`;
      await owner.query('DELETE FROM app.ads_product_days');
      await owner.query('DELETE FROM app.ads_campaign_days');
      await muddle(seed, 15);
      for (let i = 0; i < 6; i += 1) {
        await adCharge(upTo(900), day(), upTo(150));
        await bill(1 + upTo(900), day(), {
          ads: upTo(1) === 0,
          company: upTo(2) === 0 ? second : first,
        });
      }
      const from = addDays('2026-10-01', upTo(45));
      await held(linked, from);
      await held(loose, addDays(from, 5));
      for (let d = from; d <= '2026-11-30'; d = addDays(d, 1 + upTo(3))) {
        for (const c of campaigns) {
          const products = ['AD-MUG', 'AD-BOWL', 'AD-LOOSE', 'NO-LISTING', null].filter(
            () => upTo(1) === 0,
          );
          let sum = 0;
          for (const sku of products) {
            const amount = upTo(300);
            sum += amount;
            await spentOn(linked, c, d, sku, amount);
          }
          await spent(linked, c, d, sum + upTo(2) * upTo(100));
        }
        if (d >= addDays(from, 5)) await spent(loose, other, d, upTo(400));
      }
      const { rows: spend } = await owner.query<{ company_id: string; n: string }>(
        `SELECT company_id, sum(spend_pence)::text AS n FROM app.ads_campaign_days
          WHERE workspace_id = $1 AND day BETWEEN $2 AND $3 GROUP BY 1`,
        [ctx.workspaceId, NOV.from, NOV.to],
      );
      for (const companyId of [undefined, first, second]) {
        const s = await summary(ctx, companyId);
        const p = await adLines(NOV, ctx, companyId);
        const all = spend
          .filter((r) => companyId === undefined || r.company_id === companyId)
          .reduce((n, r) => n + BigInt(r.n), 0n);
        expect(p.adSpend, String(seed)).toBe(all);
        expect(s.current.adSpend).toBe(all);
        expect(s.current.channelFees).toBe(p.fees);
        // Nothing but Sales & Profit's own lines and the bills is in this P&L.
        expect(s.current.contributionProfit - p.expenses).toBe(p.netProfit);
        expect(s.series.reduce((n, d) => n + (d.figures.adSpend ?? 0n), 0n)).toBe(all);
        for (const what of BY) {
          const rows = await breakdown(what, ctx, NOV, companyId);
          const sum = (of: (r: ProfitBreakdownRow) => bigint) =>
            rows.reduce((n, r) => n + of(r), 0n);
          expect(
            sum((r) => r.figures.adSpend ?? 0n),
            what,
          ).toBe(all);
          expect(
            sum((r) => r.figures.contributionProfit),
            what,
          ).toBe(s.current.contributionProfit);
        }
        for (const [line, figure] of [
          ['ad_spend', p.adSpend],
          ['ad_payout_charges', p.charges],
          ['ad_invoices', p.invoices],
        ] as const) {
          const rows = await pnl.pnlRows(
            ctx,
            { ...NOV, line, ...(companyId === undefined ? {} : { companyId }) },
            { limit: 200, offset: 0 },
          );
          expect(rows.sum, line).toBe(figure);
          expect(
            rows.items.reduce((n, r) => n + r.amount, 0n),
            line,
          ).toBe(figure);
        }
      }
    }
  }, 120_000);

  it('[AD-6][PRF-3] by SKU the spend is where the listing points, and what has no SKU is the row without one', async () => {
    await listing('AD-MUG', mug);
    const p = await adsProfile();
    const [sp, brand] = [await campaign(p, 'Mugs'), await campaign(p, 'Brand')];
    await held(p, '2026-11-01');
    await spent(p, sp, DAY, 1_000);
    await spentOn(p, sp, DAY, 'AD-MUG', 600);
    await spentOn(p, sp, DAY, 'NO-LISTING', 250); // 150 more has no product at all
    await spent(p, brand, DAY, 333);
    const rows = await breakdown('sku');
    expect(row(rows, mug)?.figures).toMatchObject({ adSpend: 600n, contributionProfit: -600n });
    expect(row(rows, null)?.figures.adSpend).toBe(733n);
    // A listing mapped later counts at once.
    await listing('NO-LISTING', bowl);
    expect(row(await breakdown('sku'), bowl)?.figures.adSpend).toBe(250n);
    // An Ads account without a seller account has a row of its own.
    const alone = await adsProfile(null, second);
    await held(alone, '2026-11-01');
    await spent(alone, await campaign(alone), DAY, 50);
    expect(
      (await breakdown('channel_account')).map((r) => [r.name, r.provider, r.figures.adSpend]),
    ).toEqual([
      ['Adverts', 'amazon_ads', 50n],
      ['Marketplace', 'amazon', 1_333n],
    ]);
  });

  it("[AD-6][PRF-6] an order's share of its SKUs' adverts is an estimate beside the profit, never in it", async () => {
    await listing('AD-MUG', mug);
    const p = await adsProfile();
    const c = await campaign(p);
    const o = await sell({
      lines: [
        { sku: mug, gross: 2_400, vat: 400, quantity: 2 },
        { sku: bowl, gross: 1_200, vat: 200 },
      ],
    });
    await sell({ lines: [{ sku: mug, gross: 1_200, vat: 200, quantity: 1 }] });
    const onEbay = await sell({ account: ebay, lines: [{ sku: mug, gross: 1_200, vat: 200 }] });
    expect((await profit.order(ctx, o.id)).adSpendEstimate).toBeNull();
    await held(p, '2026-11-01');
    await spent(p, c, DAY, 500);
    await spentOn(p, c, DAY, 'AD-MUG', 500);
    const card = await profit.order(ctx, o.id);
    // 500 over the 3 mugs Amazon sold that day, 2 of them here.
    expect(card.adSpendEstimate).toEqual({ amount: 333n, profitAfter: 2_667n });
    expect(card.profit.exVat).toBe(3_000n);
    expect((await profit.order(ctx, onEbay.id)).adSpendEstimate).toBeNull();
    const old = await sell({ on: '2026-10-20', lines: [{ sku: mug, gross: 1_200, vat: 200 }] });
    expect((await profit.order(ctx, old.id)).adSpendEstimate).toBeNull();
  });

  it('[AD-5][ADS-3] the last days are Provisional, and a user without the company sees no advert of it', async () => {
    const p = await adsProfile();
    await held(p, '2026-10-01');
    await spent(p, await campaign(p), DAY, 500);
    expect((await summary()).signals.adSpendProvisional).toBe(false);
    const december = { range: { from: '2026-12-01', to: '2026-12-14' }, before: NOV };
    expect((await profit.summary(ctx, december)).signals.adSpendProvisional).toBe(true);
    const beta = only(second);
    expect((await summary(beta)).current.adSpend).toBeNull();
    expect((await profit.summary(beta, december)).signals.adSpendProvisional).toBe(false);
    expect((await adLines(NOV, beta)).adSpend).toBeNull();
    expect((await breakdown('sku', beta)).length).toBe(0);
  });

  it('[PRF-3] a cluster: one name, an account in one cluster only, and no overwriting', async () => {
    const own = await profit.createCluster(ctx, by, { name: 'Own', accountIds: [shop] });
    expect(own).toMatchObject({ name: 'Own', version: 1, accounts: [{ id: shop, name: 'Shop' }] });
    const add = (name: string, ...accountIds: string[]) =>
      refusal(profit.createCluster(ctx, by, { name, accountIds }));
    expect(await add('OWN', ebay)).toBe('cluster_name_taken');
    expect(await add('Other', shop, ebay)).toBe('in_another_cluster');
    expect(await add('Other', randomUUID())).toBe('not_found');
    expect((await profit.clusters(ctx)).map((c) => c.name)).toEqual(['Own']);

    const change = (version: number, name: string, ...accountIds: string[]) =>
      profit.updateCluster(ctx, by, own.id, { name, accountIds, version });
    const next = await change(1, 'Not Amazon', shop, ebay);
    expect([next.version, next.accounts.map((a) => a.name)]).toEqual([2, ['Bay', 'Shop']]);
    expect(await refusal(change(1, 'Lost', shop))).toBe('version_conflict');
    expect(await refusal(profit.deleteCluster(ctx, by, randomUUID()))).toBe('not_found');
    await profit.deleteCluster(ctx, by, own.id);
    expect(await profit.clusters(ctx)).toEqual([]);

    const { rows } = await owner.query<{ action: string }>(
      `SELECT action FROM app.audit_events WHERE workspace_id = $1 ORDER BY occurred_at, id`,
      [ctx.workspaceId],
    );
    expect(rows.map((r) => r.action).sort()).toEqual([
      'profit_cluster.changed',
      'profit_cluster.created',
      'profit_cluster.deleted',
    ]);
  });

  it('[PRF-3] a name that somebody else saves at the same moment is taken, not an error', async () => {
    const own = await profit.createCluster(ctx, by, { name: 'Own', accountIds: [shop] });
    const other = await owner.connect();
    try {
      await other.query('BEGIN');
      await other.query(
        `INSERT INTO app.profit_clusters (workspace_id, id, name, created_at, updated_at)
         VALUES ($1, $2, 'Main', now(), now())`,
        [ctx.workspaceId, randomUUID()],
      );
      const change = refusal(
        profit.updateCluster(ctx, by, own.id, { name: 'main', accountIds: [shop], version: 1 }),
      );
      await vi.waitFor(async () => {
        const { rows } = await other.query(
          `SELECT 1 FROM pg_stat_activity WHERE wait_event_type = 'Lock'`,
        );
        expect(rows).toHaveLength(1);
      });
      await other.query('COMMIT');
      expect(await change).toBe('cluster_name_taken');
    } finally {
      other.release();
    }
    expect((await profit.clusters(ctx)).map((c) => [c.name, c.version])).toEqual([['Own', 1]]);
  });

  it('[PRF-1][PRF-3][CAP-7] a year of 100,000 orders answers in under 2 seconds', async () => {
    const YEAR: DayRange = { from: '2026-01-01', to: '2026-12-31' };
    const values = [ctx.workspaceId, first, amazon, mug, bowl, feeType];
    // md5 of a number and its kind: ids the other tables can work out again.
    const id = (kind: string, n = 'i') => `md5('${kind}' || ${n} || $1::text)::uuid`;
    const some = `generate_series(1, 100000) i`;
    const day = `(DATE '2026-01-01' + i % 365)`;
    // Loads without triggers and foreign keys: the load is not what is timed.
    await owner.query(`SET session_replication_role = replica`);
    try {
      await owner.query(
        `INSERT INTO app.orders (workspace_id, id, company_id, channel_account_id, provider,
           external_order_id, pii_subject, status, raw_status, placed_at, source_updated_at,
           tax_point_date, goods_pence, gross_pence, vat_pence, vat_recorded_at, stock_moves,
           origin, created_at, updated_at)
         SELECT $1::uuid, ${id('o')}, $2::uuid, $3::uuid, 'amazon', 'O' || i, 'S' || i, 'dispatched',
                'Shipped', ${day}, ${day}, ${day}, 2400, 2400, 400, now(), false, 'amazon', now(), now()
           FROM ${some}`,
        values.slice(0, 3),
      );
      await owner.query(
        `INSERT INTO app.order_lines (workspace_id, id, company_id, order_id, line_no,
           external_line_id, title, quantity, unit_gross_pence, line_gross_pence, vat_pence,
           vat_type, vat_rate_bp, snapshot_at, cogs_pence, master_sku_id, provisional_rate_bp,
           stored_unmapped, created_at)
         SELECT $1::uuid, md5('l' || n || ':' || i || $1::text)::uuid, $2::uuid, ${id('o')}, n,
                n::text, 'Item', 1, 1200, 1200, 200, 'standard', 2000, now(), 300,
                CASE n WHEN 1 THEN $3::uuid ELSE $4::uuid END, 2000, false, now()
           FROM ${some}, generate_series(1, 2) n`,
        [ctx.workspaceId, first, mug, bowl],
      );
      await owner.query(
        `INSERT INTO app.vat_ledger (workspace_id, id, company_id, order_id, entry_key, kind,
           group_key, vat_type, rate_bp, provisional, gross_pence, vat_pence, net_pence,
           tax_point_date, period_date, created_at)
         SELECT $1::uuid, ${id('v')}, $2::uuid, ${id('o')}, 'e' || i, 'sale', 'g', 'standard', 2000,
                false, 2400, 400, 2000, ${day}, ${day}, now() FROM ${some}`,
        values.slice(0, 2),
      );
      await owner.query(
        `INSERT INTO app.channel_entries (workspace_id, id, company_id, channel_account_id,
           transaction_ref, line, revision, kind, code, order_ref, posted_at, posted_on, period_date,
           amount_pence, fee_type_id, treatment, vat_source, net_pence, vat_pence, gross_pence,
           reverse_charge_vat_pence, created_at)
         SELECT $1::uuid, ${id('f')}, $2::uuid, $3::uuid, 'T' || i, 'fee', 1, 'fee', 'Commission',
                'O' || i, ${day}, ${day}, ${day}, -360, $4::uuid, 'uk_vat', 'channel', 301, 59, 360,
                0, now() FROM ${some}`,
        [ctx.workspaceId, first, amazon, feeType],
      );
      await owner.query(
        `INSERT INTO app.shipments (workspace_id, id, company_id, carrier_account_id, provider,
           service_code, status, idempotency_key, label_format, cost_pence, vat_rate_bp, created_at,
           updated_at)
         SELECT $1::uuid, ${id('s')}, $2::uuid, $3::uuid, 'evri', 'standard', 'created', 'K' || i,
                'THERMAL', 295, 2000, ${day} + interval '12 hours', now() FROM ${some}`,
        values.slice(0, 3),
      );
      await owner.query(
        `INSERT INTO app.shipment_orders (workspace_id, shipment_id, order_id, company_id, position,
           cost_share_pence, live)
         SELECT $1::uuid, ${id('s')}, ${id('o')}, $2::uuid, 1, 295, true FROM ${some}`,
        values.slice(0, 2),
      );
    } finally {
      await owner.query(`RESET session_replication_role`);
    }
    // As autovacuum leaves tables after a load.
    await owner.query(`VACUUM ANALYZE`);

    const before: DayRange = { from: '2025-01-01', to: '2025-12-31' };
    const took: Record<string, number> = {};
    const timed = async <T>(name: string, run: () => Promise<T>): Promise<T> => {
      const start = performance.now();
      const result = await run();
      took[name] = Math.round(performance.now() - start);
      return result;
    };
    // The first read on a new connection takes about a second longer.
    await profit.summary(ctx, { range: YEAR, before });
    const s = await timed('summary', () => profit.summary(ctx, { range: YEAR, before }));
    expect(s.current).toMatchObject({ orders: 100_000, contributionProfit: 80_400_000n });
    for (const what of BY) {
      const rows = await timed(what, () =>
        profit.breakdown(ctx, { range: YEAR, before, by: what }),
      );
      expect(rows.reduce((n, r) => n + r.figures.contributionProfit, 0n)).toBe(80_400_000n);
    }
    const { rows } = await owner.query<{ id: string }>(
      `SELECT id FROM app.orders WHERE workspace_id = $1 AND external_order_id = 'O5'`,
      [ctx.workspaceId],
    );
    await timed('order', () => profit.order(ctx, rows[0]?.id ?? ''));
    // By SKU every order here is split over two products, the slowest case there is: about 3 s.
    // CI's machines are shared, so there it only catches a plan that went wrong.
    const slow = process.env['CI'] === undefined ? 1 : 4;
    const over = ([what, ms]: [string, number]) => ms >= (what === 'sku' ? 4_000 : 2_000) * slow;
    expect(Object.entries(took).filter(over)).toEqual([]);
  }, 120_000);
});
