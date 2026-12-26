import { createHash, randomUUID } from 'node:crypto';
import {
  adsMetrics,
  type AdsCsvReport,
  type AdsCsvRow,
  type AdsMetrics,
  type DayRange,
  type TenantContext,
} from '@omnibridge/core';
import { sql, type Kysely } from 'kysely';
import { AdsEditRefused } from './ads-changes.ts';
import { replaceDays, type AdsDayRow } from './ads-warehouse.ts';
import { AuditLog } from './audit.ts';
import { one, visibleCompany, type FinanceActor, type Trx } from './finance-shared.ts';
import type { MainDb } from './schema.ts';
import { withBoundTenant } from './tenant.ts';

/*
 * ADS-5: console reports uploaded for a company without an Ads connection, in the same warehouse. They
 * are a profile of source `csv`, one per company. A file replaces every day from its first to its
 * last, so the same file twice changes nothing. Once Amazon is connected the uploads count no more
 * (ADS_COUNTS in figure-rows.ts); they stay, for when the connection ends.
 */

export interface AdsImportSummary {
  range: DayRange | null;
  /** The days of the range that are here already. */
  daysReplaced: number;
  totals: AdsMetrics;
}

/** The console names things and gives no IDs, so a name is the ID, in one length. */
const named = (...names: (string | null)[]) =>
  `csv:${createHash('sha256').update(JSON.stringify(names)).digest('hex')}`;

const dayRow = (r: AdsCsvRow): AdsDayRow => {
  const targetId = r.target === null ? null : named(r.campaign, r.adGroup, r.target, r.matchType);
  return {
    day: r.day,
    campaignId: named(r.campaign),
    adGroupId: r.adGroup === null ? null : named(r.campaign, r.adGroup),
    targetId,
    targetText: r.target,
    matchType: r.matchType,
    searchTerm: r.searchTerm,
    asin: r.asin,
    sellerSku: r.sku,
    impressions: r.impressions,
    clicks: r.clicks,
    spendPence: Number(r.spend),
    orders: r.orders,
    // Some console reports have no units, and the warehouse has no word for that.
    units: r.units ?? 0,
    salesPence: Number(r.sales),
    names: { campaign: r.campaign, adGroup: r.adGroup },
  };
};

export class AdsImportRepository {
  readonly #db: Kysely<MainDb>;
  readonly #audit: AuditLog;
  readonly #now: () => Date;

  constructor(db: Kysely<MainDb>, options: { now?: () => Date } = {}) {
    this.#db = db;
    this.#audit = new AuditLog(db);
    this.#now = options.now ?? (() => new Date());
  }

  /** What the rows are; with `apply` they are stored. Refused for a company with a connection. */
  run(
    ctx: TenantContext,
    by: FinanceActor,
    input: {
      companyId: string;
      report: AdsCsvReport;
      rows: readonly AdsCsvRow[];
      apply: boolean;
    },
  ): Promise<AdsImportSummary> {
    return withBoundTenant(this.#db, ctx, async (trx, own) => {
      if ((await visibleCompany(trx, own, input.companyId)) === undefined) {
        throw new AdsEditRefused('not_found');
      }
      const { rows: connected } = await sql`
        SELECT 1 FROM app.ads_accounts
         WHERE workspace_id = ${own.workspaceId}::uuid AND company_id = ${input.companyId}::uuid
           AND deleted_at IS NULL LIMIT 1`.execute(trx);
      if (connected.length > 0) throw new AdsEditRefused('ads_connected');

      const range = rangeOf(input.rows);
      const summary: AdsImportSummary = {
        range,
        daysReplaced: 0,
        totals: adsMetrics({
          impressions: input.rows.reduce((n, r) => n + r.impressions, 0),
          clicks: input.rows.reduce((n, r) => n + r.clicks, 0),
          spend: input.rows.reduce((n, r) => n + r.spend, 0n),
          sales: input.rows.reduce((n, r) => n + r.sales, 0n),
          orders: input.rows.reduce((n, r) => n + r.orders, 0),
          units: input.rows.reduce((n, r) => n + (r.units ?? 0), 0),
        }),
      };
      if (range === null) return summary;
      const known = await profileOf(trx, own, input.companyId);
      if (known !== undefined) {
        summary.daysReplaced = await daysHeld(trx, own, known, input.report, range);
      }
      if (!input.apply) return summary;

      const at = this.#now();
      const profile = known ?? (await addProfile(trx, own, input.companyId, at));
      await linkSeller(trx, own, profile, input.companyId);
      await replaceDays(
        trx,
        own,
        { id: profile, companyId: input.companyId },
        { dataset: input.report, ...range },
        input.rows.map(dayRow),
        at,
      );
      await sql`
        INSERT INTO app.ads_coverage AS c (workspace_id, profile_id, dataset, company_id, from_day,
          to_day, read_at)
        VALUES (${own.workspaceId}::uuid, ${profile}::uuid, ${input.report},
          ${input.companyId}::uuid, ${range.from}::date, ${range.to}::date, ${at})
        ON CONFLICT (workspace_id, profile_id, dataset) DO UPDATE
           SET from_day = least(c.from_day, excluded.from_day),
               to_day = greatest(c.to_day, excluded.to_day), read_at = excluded.read_at`.execute(
        trx,
      );
      await this.#audit.record(own, {
        action: 'advertising.report_imported',
        ...by,
        entityId: input.companyId,
        after: { report: input.report, ...range, row_count: input.rows.length },
      });
      return summary;
    });
  }
}

function rangeOf(rows: readonly AdsCsvRow[]): DayRange | null {
  const [first] = rows;
  if (first === undefined) return null;
  const range = { from: first.day, to: first.day };
  for (const { day } of rows) {
    if (day < range.from) range.from = day;
    if (day > range.to) range.to = day;
  }
  return range;
}

/** The company's uploads, held until the end of the transaction. */
async function profileOf(
  trx: Trx,
  ctx: TenantContext,
  companyId: string,
): Promise<string | undefined> {
  const { rows } = await sql<{ id: string }>`
    SELECT id FROM app.ads_profiles
     WHERE workspace_id = ${ctx.workspaceId}::uuid AND company_id = ${companyId}::uuid
       AND source = 'csv' FOR UPDATE`.execute(trx);
  return rows[0]?.id;
}

/** Two first uploads at once: the second waits for the first here, and gets its row. */
async function addProfile(
  trx: Trx,
  ctx: TenantContext,
  companyId: string,
  at: Date,
): Promise<string> {
  await sql`
    INSERT INTO app.ads_profiles (workspace_id, id, company_id, source, created_at, updated_at)
    VALUES (${ctx.workspaceId}::uuid, ${randomUUID()}::uuid, ${companyId}::uuid, 'csv', ${at}, ${at})
    ON CONFLICT (workspace_id, company_id) WHERE source = 'csv' DO NOTHING`.execute(trx);
  return one([await profileOf(trx, ctx, companyId)]);
}

/** AD-6: the file does not say whose adverts they are. With one seller account there is no doubt. */
const linkSeller = (trx: Trx, ctx: TenantContext, profileId: string, companyId: string) =>
  sql`
    UPDATE app.ads_profiles SET amazon_account_id = (
      SELECT CASE WHEN count(*) = 1 THEN (array_agg(a.id))[1] END FROM app.channel_accounts a
       WHERE a.workspace_id = ${ctx.workspaceId}::uuid AND a.company_id = ${companyId}::uuid
         AND a.provider = 'amazon' AND a.archived_at IS NULL)
     WHERE workspace_id = ${ctx.workspaceId}::uuid AND id = ${profileId}::uuid`.execute(trx);

const DAYS_OF = {
  campaigns: 'app.ads_campaign_days',
  targets: 'app.ads_target_days',
  search_terms: 'app.ads_term_days',
  products: 'app.ads_product_days',
} as const satisfies Record<AdsCsvReport, string>;

async function daysHeld(
  trx: Trx,
  ctx: TenantContext,
  profileId: string,
  report: AdsCsvReport,
  { from, to }: DayRange,
): Promise<number> {
  const { rows } = await sql<{ n: string }>`
    SELECT count(DISTINCT day)::text AS n FROM ${sql.table(DAYS_OF[report])}
     WHERE workspace_id = ${ctx.workspaceId}::uuid AND profile_id = ${profileId}::uuid
       AND day BETWEEN ${from}::date AND ${to}::date`.execute(trx);
  return Number(one(rows).n);
}
