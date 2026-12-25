import {
  addDays,
  ADS_DEFAULTS,
  adsCoveredBy,
  adsMetrics,
  adsTermAllowed,
  londonDate,
  type AdsMetrics,
  type AdsSettings,
  type AdsSums,
  type DayRange,
  type TenantContext,
} from '@omnibridge/core';
import { sql, type Kysely, type RawBuilder } from 'kysely';
import { readWaiting } from './ads-changes.ts';
import { AuditLog } from './audit.ts';
import { ADS_COUNTS } from './figure-rows.ts';
import {
  FinanceRefused,
  one,
  requireCompany,
  startsWith,
  type FinanceActor,
  type PageSlice,
  type Trx,
} from './finance-shared.ts';
import type { MainDb } from './schema.ts';
import { withBoundTenant, withTenantTransaction } from './tenant.ts';

/*
 * What the advertising screens read (T-1901: ADS-3, AD-1, AD-5, AD-6, ADR-116). Every figure is a sum
 * of the stored days, and its ratios come from the sum (adsMetrics). Each report has its own table,
 * so ad groups, targets, search terms and products can add up to less than the campaigns.
 */

export type AdProduct = 'sponsored_products' | 'sponsored_brands' | 'sponsored_display';
export type AdsState = 'enabled' | 'paused' | 'archived';
export type AdsMatchType = 'exact' | 'phrase' | 'broad';
export type AdsSort = 'spend' | 'sales' | 'orders' | 'clicks' | 'impressions' | 'acos' | 'name';

/** How far the reports of a profile are (ADS-4). */
export interface AdsFreshness {
  lastReadAt: Date | null;
  from: string | null;
  to: string | null;
  provisionalFrom: string | null;
  history: 'reading' | 'done' | 'none';
  late: boolean;
}

export interface AdsProfileRow {
  id: string;
  companyId: string;
  name: string;
  source: 'amazon' | 'csv';
  canEdit: boolean;
  freshness: AdsFreshness;
}

export interface AdsFigures {
  metrics: AdsMetrics;
  before: AdsMetrics;
  /** Some of its days can still change (AD-5). */
  provisional: boolean;
}

export interface AdsPoint {
  day: string;
  metrics: AdsMetrics;
}

export interface AdsSummary extends AdsFigures {
  /** Every day, oldest first. */
  series: AdsPoint[];
  beforeSeries: AdsPoint[];
  freshness: AdsFreshness | null;
}

export interface AdsList<T> {
  items: (T & AdsFigures)[];
  total: number;
  /** Every row, not just this page. */
  totals: AdsFigures;
  freshness: AdsFreshness | null;
}

/** An edit that is not at Amazon yet (AD-2). */
interface Waiting {
  waitingChanges: number;
  lastChangeFailed: boolean;
}

export interface AdsCampaignRow extends Waiting {
  id: string;
  profileId: string;
  companyId: string;
  amazonCampaignId: string;
  name: string;
  adProduct: AdProduct;
  targeting: 'auto' | 'manual' | null;
  state: AdsState;
  budget: { period: 'daily' | 'lifetime'; amount: bigint } | null;
}

export interface AdsCampaign extends AdsCampaignRow {
  startDate: string | null;
  endDate: string | null;
  bidStrategy: 'down_only' | 'up_and_down' | 'fixed' | 'rule_based' | null;
  adGroups: number;
  readAt: Date;
}

interface Named {
  id: string;
  name: string;
}

interface Parents {
  campaign: Named;
  adGroup: Named | null;
}

export interface AdsAdGroupRow extends Waiting {
  id: string;
  campaign: Named;
  name: string;
  state: AdsState;
  defaultBid: bigint | null;
}

export interface AdsTargetRow extends Parents, Waiting {
  id: string;
  kind: 'keyword' | 'product' | 'category' | 'auto' | 'other';
  text: string;
  matchType: AdsMatchType | null;
  state: AdsState;
  bid: bigint | null;
}

export interface AdsNegativeRow extends Parents {
  id: string;
  text: string;
  matchType: AdsMatchType | null;
  state: AdsState;
}

export interface AdsSearchTermRow extends Parents {
  term: string;
  target: { id: string; text: string } | null;
}

export interface AdsProductRow {
  asin: string | null;
  sellerSku: string | null;
  masterSku: { id: string; sku: string; title: string } | null;
}

/** AD-4: a term that cost money and sold nothing. */
export interface AdsNegativeSuggestion {
  campaign: Named;
  adGroup: Named;
  term: string;
  metrics: AdsMetrics;
}

/** An unknown profile, campaign or ad group has nothing; an unknown company is refused. */
export interface AdsScope {
  companyId?: string;
  profileId?: string;
  campaignId?: string;
  adGroupId?: string;
}

export interface AdsPeriod extends AdsScope {
  range: DayRange;
  before: DayRange;
}

export interface AdsListAsked extends AdsPeriod {
  sort: AdsSort;
  order: 'asc' | 'desc';
  q?: string;
  page: PageSlice;
}

export type StoredAdsSettings = AdsSettings & { version: number };

type Dataset = 'campaigns' | 'targets' | 'search_terms' | 'products';
const DAYS_OF = {
  campaigns: 'app.ads_campaign_days',
  targets: 'app.ads_target_days',
  search_terms: 'app.ads_term_days',
  products: 'app.ads_product_days',
} as const satisfies Record<Dataset, string>;

const METRICS = ['impressions', 'clicks', 'spend_pence', 'sales_pence', 'orders', 'units'] as const;
type Sums = Record<(typeof METRICS)[number], string>;
type BothSums = Record<`${'now' | 'was'}_${(typeof METRICS)[number]}`, string>;

/** The profiles a figure is about, and which of them have a Provisional day in the range. */
interface Found {
  ctx: TenantContext;
  asked: AdsPeriod;
  dataset: Dataset;
  profileIds: string[];
  provisionalIds: string[];
  freshness: AdsFreshness | null;
}

const when = <T>(value: T | undefined, test: (value: T) => RawBuilder<unknown>) =>
  value === undefined ? sql`true` : test(value);
const contains = (column: RawBuilder<unknown>, typed: string) =>
  sql`${column} ILIKE ${`%${startsWith(typed)}`}`;
const each = (of: (metric: (typeof METRICS)[number]) => RawBuilder<unknown>[]) =>
  sql.join(METRICS.flatMap(of));

const NONE_WAITING: Waiting = { waitingChanges: 0, lastChangeFailed: false };
/** AD-2: the rows of a page with what waits for each of them. */
async function withWaiting<T extends { id: string }>(
  trx: Trx,
  ctx: TenantContext,
  list: AdsList<T>,
): Promise<AdsList<T & Waiting>> {
  const waiting = await readWaiting(
    trx,
    ctx,
    list.items.map((i) => i.id),
  );
  const items = list.items.map((i) => ({ ...i, ...(waiting.get(i.id) ?? NONE_WAITING) }));
  return { ...list, items };
}

const metricsOf = (s: Sums): AdsMetrics =>
  adsMetrics({
    impressions: Number(s.impressions),
    clicks: Number(s.clicks),
    spend: BigInt(s.spend_pence),
    sales: BigInt(s.sales_pence),
    orders: Number(s.orders),
    units: Number(s.units),
  });
const figuresOf = (r: BothSums & { provisional: boolean }): AdsFigures => {
  const sums = (of: 'now' | 'was'): Sums => ({
    impressions: r[`${of}_impressions`],
    clicks: r[`${of}_clicks`],
    spend_pence: r[`${of}_spend_pence`],
    sales_pence: r[`${of}_sales_pence`],
    orders: r[`${of}_orders`],
    units: r[`${of}_units`],
  });
  return {
    metrics: metricsOf(sums('now')),
    before: metricsOf(sums('was')),
    provisional: r.provisional,
  };
};

export class AdsFigureRepository {
  readonly #db: Kysely<MainDb>;
  readonly #audit: AuditLog;
  readonly #now: () => Date;

  constructor(db: Kysely<MainDb>, options: { now?: () => Date } = {}) {
    this.#db = db;
    this.#audit = new AuditLog(db);
    this.#now = options.now ?? (() => new Date());
  }

  /** The picked Amazon profiles and the ones made by uploads, by name. */
  profiles(ctx: TenantContext, asked: { companyId?: string } = {}): Promise<AdsProfileRow[]> {
    return withTenantTransaction(this.#db, ctx, async (trx) => {
      await requireCompany(trx, ctx, asked.companyId);
      const { rows } = await sql<{
        id: string;
        company_id: string;
        name: string;
        source: AdsProfileRow['source'];
        can_edit: boolean;
      }>`
        SELECT x.* FROM (
          SELECT p.id, p.company_id, p.source, p.source = 'amazon' AND p.can_edit AS can_edit,
                 coalesce(p.name, CASE p.source WHEN 'csv' THEN 'Uploaded reports'
                                                ELSE 'Amazon Ads' END) AS name
            FROM app.ads_profiles p WHERE ${inUse(ctx, asked)}) x
         ORDER BY lower(x.name), x.id`.execute(trx);
      const fresh = await readFreshness(
        trx,
        ctx,
        londonDate(this.#now()),
        rows.map((r) => r.id),
      );
      return rows.map((r) => ({
        id: r.id,
        companyId: r.company_id,
        name: r.name,
        source: r.source,
        canEdit: r.can_edit,
        freshness: one([fresh.get(r.id)]),
      }));
    });
  }

  // ---- Figures (AD-1) --------------------------------------------------------------------------

  summary(
    ctx: TenantContext,
    asked: Omit<AdsPeriod, 'adGroupId'> & { adProduct?: AdProduct },
  ): Promise<AdsSummary> {
    return withTenantTransaction(this.#db, ctx, async (trx) => {
      const found = await this.#find(trx, ctx, asked, 'campaigns');
      const now = await readDays(trx, found, asked.range, asked.adProduct);
      const then = await readDays(trx, found, asked.before, asked.adProduct);
      return {
        metrics: now.total,
        before: then.total,
        provisional: found.provisionalIds.length > 0,
        series: now.series,
        beforeSeries: then.series,
        freshness: found.freshness,
      };
    });
  }

  campaigns(
    ctx: TenantContext,
    asked: Omit<AdsListAsked, 'adGroupId'> & { adProduct?: AdProduct; state?: AdsState },
  ): Promise<AdsList<AdsCampaignRow>> {
    return withTenantTransaction(this.#db, ctx, async (trx) => {
      const found = await this.#find(trx, ctx, asked, 'campaigns');
      const rows = sql<CampaignColumns>`
        SELECT ${CAMPAIGN}, ${provisional(found, 'c')}, ${SUMS_OR_ZERO}
          FROM app.ads_campaigns c
          LEFT JOIN ${sumsBy(found, ['campaign_id'])}
            ON f.workspace_id = c.workspace_id AND f.profile_id = c.profile_id
           AND f.campaign_id = c.id
         WHERE ${inProfiles(found, 'c')}
           AND ${when(asked.campaignId, (id) => sql`c.id = ${id}::uuid`)}
           AND ${when(asked.adProduct, (p) => sql`c.ad_product = ${p}`)}
           AND ${asked.state === undefined ? listed('c') : sql`c.state = ${asked.state}`}
           AND ${when(asked.q, (q) => contains(sql`c.name`, q))}`;
      return withWaiting(trx, ctx, await listOf(trx, found, asked, rows, campaignOf));
    });
  }

  campaign(ctx: TenantContext, id: string): Promise<AdsCampaign> {
    return withTenantTransaction(this.#db, ctx, async (trx) => {
      const { rows } = await sql<
        CampaignColumns & {
          start_date: string | null;
          end_date: string | null;
          bid_strategy: AdsCampaign['bidStrategy'];
          read_at: Date;
          ad_groups: string;
        }
      >`
        SELECT ${CAMPAIGN}, c.start_date::text AS start_date, c.end_date::text AS end_date,
               c.bid_strategy, c.read_at,
               (SELECT count(*) FROM app.ads_ad_groups g
                 WHERE g.workspace_id = c.workspace_id AND g.profile_id = c.profile_id
                   AND g.campaign_id = c.id AND ${current('g')})::text AS ad_groups
          FROM app.ads_campaigns c
         WHERE c.workspace_id = ${ctx.workspaceId}::uuid AND c.id = ${id}::uuid`.execute(trx);
      const [row] = rows;
      if (row === undefined) throw new FinanceRefused('not_found');
      const waiting = await readWaiting(trx, ctx, [row.id]);
      return {
        ...campaignOf(row),
        ...(waiting.get(row.id) ?? NONE_WAITING),
        startDate: row.start_date,
        endDate: row.end_date,
        bidStrategy: row.bid_strategy,
        adGroups: Number(row.ad_groups),
        readAt: row.read_at,
      };
    });
  }

  adGroups(ctx: TenantContext, asked: AdsListAsked): Promise<AdsList<AdsAdGroupRow>> {
    return withTenantTransaction(this.#db, ctx, async (trx) => {
      const found = await this.#find(trx, ctx, asked, 'targets');
      const rows = sql<Named & { state: AdsState; bid: string | null } & InCampaign>`
        SELECT g.id, g.name, g.state, g.default_bid_pence::text AS bid, c.id AS campaign_id,
               c.name AS campaign, ${provisional(found, 'g')}, ${SUMS_OR_ZERO}
          FROM app.ads_ad_groups g
          ${campaignJoin('g')}
          LEFT JOIN ${sumsBy(found, ['ad_group_id'])}
            ON f.workspace_id = g.workspace_id AND f.profile_id = g.profile_id
           AND f.ad_group_id = g.id
         WHERE ${inProfiles(found, 'g')} AND ${listed('g')}
           AND ${when(asked.campaignId, (id) => sql`g.campaign_id = ${id}::uuid`)}
           AND ${when(asked.adGroupId, (id) => sql`g.id = ${id}::uuid`)}
           AND ${when(asked.q, (q) => contains(sql`g.name`, q))}`;
      const list = await listOf(trx, found, asked, rows, (r) => ({
        id: r.id,
        campaign: { id: r.campaign_id, name: r.campaign },
        name: r.name,
        state: r.state,
        defaultBid: r.bid === null ? null : BigInt(r.bid),
      }));
      return withWaiting(trx, ctx, list);
    });
  }

  targets(ctx: TenantContext, asked: AdsListAsked): Promise<AdsList<AdsTargetRow>> {
    return withTenantTransaction(this.#db, ctx, async (trx) => {
      const found = await this.#find(trx, ctx, asked, 'targets');
      const rows = sql<
        Named & {
          kind: AdsTargetRow['kind'];
          match_type: AdsMatchType | null;
          state: AdsState;
          bid: string | null;
        } & ParentColumns
      >`
        SELECT t.id, t.text AS name, t.kind, t.match_type, t.state, t.bid_pence::text AS bid,
               ${PARENTS}, ${provisional(found, 't')}, ${SUMS_OR_ZERO}
          FROM app.ads_targets t
          ${campaignJoin('t')} ${adGroupJoin('t')}
          LEFT JOIN ${sumsBy(found, ['target_id'])}
            ON f.workspace_id = t.workspace_id AND f.profile_id = t.profile_id
           AND f.target_id = t.id
         WHERE ${inProfiles(found, 't')} AND NOT t.negative AND ${listed('t')}
           AND ${inside(asked, 't')} AND ${when(asked.q, (q) => contains(sql`t.text`, q))}`;
      const list = await listOf(trx, found, asked, rows, (r) => ({
        id: r.id,
        ...parentsOf(r),
        kind: r.kind,
        text: r.name,
        matchType: r.match_type,
        state: r.state,
        bid: r.bid === null ? null : BigInt(r.bid),
      }));
      return withWaiting(trx, ctx, list);
    });
  }

  /** By text. One that is archived at Amazon keeps no advert away any more, so it is not here. */
  negatives(
    ctx: TenantContext,
    asked: AdsScope & { q?: string; page: PageSlice },
  ): Promise<{ items: AdsNegativeRow[]; total: number }> {
    return withTenantTransaction(this.#db, ctx, async (trx) => {
      const profileIds = await profilesIn(trx, ctx, asked);
      const where = sql`${inProfiles({ ctx, profileIds }, 't')} AND t.negative AND ${current('t')}
        AND ${inside(asked, 't')} AND ${when(asked.q, (q) => contains(sql`t.text`, q))}`;
      const { rows } = await sql<
        {
          id: string;
          text: string;
          match_type: AdsMatchType | null;
          state: AdsState;
        } & ParentColumns
      >`
        SELECT t.id, t.text, t.match_type, t.state, ${PARENTS}
          FROM app.ads_targets t ${campaignJoin('t')} ${adGroupJoin('t')}
         WHERE ${where}
         ORDER BY lower(t.text), t.id LIMIT ${asked.page.limit} OFFSET ${asked.page.offset}`.execute(
        trx,
      );
      const { rows: count } = await sql<{ n: string }>`
        SELECT count(*)::text AS n FROM app.ads_targets t WHERE ${where}`.execute(trx);
      return {
        items: rows.map((r) => ({
          id: r.id,
          ...parentsOf(r),
          text: r.text,
          matchType: r.match_type,
          state: r.state,
        })),
        total: Number(one(count).n),
      };
    });
  }

  /** A row for each term and what matched it, also when it has figures in the comparison alone. */
  searchTerms(ctx: TenantContext, asked: AdsListAsked): Promise<AdsList<AdsSearchTermRow>> {
    return withTenantTransaction(this.#db, ctx, async (trx) => {
      const found = await this.#find(trx, ctx, asked, 'search_terms');
      const typed = when(asked.q, (q) => contains(sql`d.term`, q));
      const rows = sql<Named & { target_id: string | null; target: string | null } & ParentColumns>`
        SELECT jsonb_build_array(f.term, f.campaign_id, f.ad_group_id, f.target_id)::text AS id,
               f.term AS name, t.id AS target_id, t.text AS target, ${PARENTS},
               ${provisional(found, 'f')}, ${SUMS_OR_ZERO}
          FROM ${sumsBy(found, ['term', 'campaign_id', 'ad_group_id', 'target_id'], typed)}
          ${campaignJoin('f')} ${adGroupJoin('f')}
          LEFT JOIN app.ads_targets t ON t.workspace_id = f.workspace_id
            AND t.profile_id = f.profile_id AND t.id = f.target_id`;
      return listOf(trx, found, asked, rows, (r): AdsSearchTermRow => ({
        term: r.name,
        ...parentsOf(r),
        target:
          r.target_id === null || r.target === null ? null : { id: r.target_id, text: r.target },
      }));
    });
  }

  /**
   * AD-6: the Master SKU is its listing's, in the profile's seller account. One seller SKU that two
   * accounts have on different Master SKUs is two rows. As for terms, the comparison alone counts.
   */
  products(ctx: TenantContext, asked: AdsListAsked): Promise<AdsList<AdsProductRow>> {
    return withTenantTransaction(this.#db, ctx, async (trx) => {
      const found = await this.#find(trx, ctx, asked, 'products');
      const typed = when(asked.q, (q) =>
        sql.join(
          ['f.asin', 'f.seller_sku', 's.sku', 's.title'].map((c) => contains(sql.ref(c), q)),
          sql` OR `,
        ),
      );
      const rows = sql<{
        asin: string | null;
        seller_sku: string | null;
        sku_id: string | null;
        sku: string | null;
        title: string | null;
      }>`
        SELECT jsonb_build_array(f.asin, f.seller_sku, s.id)::text AS id,
               coalesce(s.title, f.seller_sku, f.asin) AS name, f.asin, f.seller_sku,
               s.id AS sku_id, s.sku, s.title,
               bool_or(f.profile_id = ANY (${found.provisionalIds}::uuid[])) AS provisional,
               ${each((m) =>
                 ['now', 'was'].map((of) => {
                   const column = `${of}_${m}`;
                   return sql`sum(${sql.ref(`f.${column}`)}) AS ${sql.id(column)}`;
                 }),
               )}
          FROM ${sumsBy(found, ['asin', 'seller_sku'])}
          JOIN app.ads_profiles p ON p.workspace_id = f.workspace_id AND p.id = f.profile_id
          LEFT JOIN app.listings i ON i.workspace_id = f.workspace_id
            AND i.channel_account_id = p.amazon_account_id AND i.external_sku = f.seller_sku
          LEFT JOIN app.master_skus s ON s.workspace_id = i.workspace_id AND s.id = i.master_sku_id
         WHERE ${typed}
         GROUP BY f.asin, f.seller_sku, s.id, s.sku, s.title`;
      return listOf(trx, found, asked, rows, (r): AdsProductRow => ({
        asin: r.asin,
        sellerSku: r.seller_sku,
        masterSku:
          r.sku_id === null ? null : { id: r.sku_id, sku: r.sku ?? '', title: r.title ?? '' },
      }));
    });
  }

  /**
   * AD-4: the terms of an ad group that cost at least the set amount and brought no order over the
   * set days, the dearest first. Left out: what is a negative there or on its way, what cannot be
   * one, and what is archived.
   */
  negativeSuggestions(
    ctx: TenantContext,
    asked: Omit<AdsScope, 'adGroupId'> & { page: PageSlice },
  ): Promise<{
    items: AdsNegativeSuggestion[];
    total: number;
    range: DayRange;
    minSpend: bigint;
    freshness: AdsFreshness | null;
  }> {
    return withTenantTransaction(this.#db, ctx, async (trx) => {
      const { negativeDays, negativeMinSpend: minSpend } = await readSettings(trx, ctx);
      const yesterday = addDays(londonDate(this.#now()), -1);
      const range = { from: addDays(yesterday, 1 - negativeDays), to: yesterday };
      const found = await this.#find(trx, ctx, { ...asked, range, before: range }, 'search_terms');
      const sums = sql.join(METRICS.map((m) => sql`sum(${sql.ref(`d.${m}`)}) AS ${sql.id(m)}`));
      const { rows } = await sql<
        Sums & {
          term: string;
          campaign_id: string;
          campaign: string;
          ad_group_id: string;
          ad_group: string;
        }
      >`
        SELECT f.*, c.name AS campaign, g.name AS ad_group
          FROM (SELECT d.workspace_id, d.profile_id, d.campaign_id, d.ad_group_id,
                       min(d.term) AS term, ${sums}
                  FROM app.ads_term_days d
                 WHERE ${inProfiles(found, 'd')} AND ${inRange(range)} AND ${inside(asked, 'd')}
                 GROUP BY d.workspace_id, d.profile_id, d.campaign_id, d.ad_group_id, lower(d.term)
                HAVING sum(d.orders) = 0 AND sum(d.spend_pence) >= ${minSpend}) f
          ${campaignJoin('f')} ${adGroupJoin('f')}
         WHERE c.state <> 'archived' AND g.state <> 'archived'
           AND c.ad_product = 'sponsored_products'
         ORDER BY f.spend_pence DESC, lower(f.term), g.id`.execute(trx);
      const by = await readNegatives(
        trx,
        ctx,
        rows.map((r) => r.campaign_id),
      );
      const left = rows.filter(
        (r) =>
          adsTermAllowed(r.term) &&
          !adsCoveredBy(r.term, [
            ...(by.get(r.ad_group_id) ?? []),
            ...(by.get(r.campaign_id) ?? []),
          ]),
      );
      const { offset, limit } = asked.page;
      return {
        items: left.slice(offset, offset + limit).map((r) => ({
          campaign: { id: r.campaign_id, name: r.campaign },
          adGroup: { id: r.ad_group_id, name: r.ad_group },
          term: r.term,
          metrics: metricsOf(r),
        })),
        total: left.length,
        range,
        minSpend,
        freshness: found.freshness,
      };
    });
  }

  // ---- Settings (AD-4, AD-5) -------------------------------------------------------------------

  /** Version 0: nobody has saved them yet. */
  settings(ctx: TenantContext): Promise<StoredAdsSettings> {
    return withTenantTransaction(this.#db, ctx, (trx) => readSettings(trx, ctx));
  }

  saveSettings(
    ctx: TenantContext,
    by: FinanceActor,
    input: AdsSettings & { expectedVersion: number },
  ): Promise<StoredAdsSettings> {
    return withBoundTenant(this.#db, ctx, async (trx, bound) => {
      const before = await readSettings(trx, bound, sql`FOR UPDATE`);
      if (before.version !== input.expectedVersion) throw new FinanceRefused('version_conflict');
      // Two people can both find no row: the second one's insert meets the first one's version.
      const { rows } = await sql`
        INSERT INTO app.ads_settings AS s (workspace_id, negative_min_spend_pence, negative_days,
          provisional_days, rule_wait_days, rule_max_changes, updated_at)
        VALUES (${bound.workspaceId}::uuid, ${input.negativeMinSpend}, ${input.negativeDays},
          ${input.provisionalDays}, ${input.ruleWaitDays}, ${input.ruleMaxChanges}, ${this.#now()})
        ON CONFLICT (workspace_id) DO UPDATE
          SET negative_min_spend_pence = excluded.negative_min_spend_pence,
              negative_days = excluded.negative_days, provisional_days = excluded.provisional_days,
              rule_wait_days = excluded.rule_wait_days,
              rule_max_changes = excluded.rule_max_changes, version = s.version + 1,
              updated_at = excluded.updated_at
          WHERE s.version = ${input.expectedVersion}
        RETURNING s.version`.execute(trx);
      if (rows.length === 0) throw new FinanceRefused('version_conflict');
      const after = await readSettings(trx, bound);
      const [old, saved] = [settingsAudit(before), settingsAudit(after)];
      if (JSON.stringify(old) !== JSON.stringify(saved)) {
        await this.#audit.record(bound, {
          action: 'advertising.settings_changed',
          ...by,
          entityId: bound.workspaceId,
          before: old,
          after: saved,
        });
      }
      return after;
    });
  }

  async #find(trx: Trx, ctx: TenantContext, asked: AdsPeriod, dataset: Dataset): Promise<Found> {
    const today = londonDate(this.#now());
    const profileIds = await profilesIn(trx, ctx, asked);
    const fresh = await readFreshness(trx, ctx, today, profileIds);
    const { from, to } = asked.range;
    const { rows } = await sql<{ id: string }>`
      SELECT c.profile_id AS id FROM app.ads_coverage c
        LEFT JOIN app.ads_settings s ON s.workspace_id = c.workspace_id
       WHERE ${inProfiles({ ctx, profileIds }, 'c')} AND c.dataset = ${dataset}
         AND c.from_day <= ${to}::date
         AND least(c.to_day, ${to}::date) >= greatest(${from}::date, ${today}::date
               - coalesce(s.provisional_days, ${ADS_DEFAULTS.provisionalDays})::integer)`.execute(
      trx,
    );
    return {
      ctx,
      asked,
      dataset,
      profileIds,
      provisionalIds: rows.map((r) => r.id),
      freshness: [...fresh.values()].sort(leastFreshFirst)[0] ?? null,
    };
  }
}

// ---- Profiles and how fresh they are (ADS-4, AD-5) -------------------------------------------------

const inUse = (ctx: TenantContext, { companyId }: { companyId?: string }) =>
  sql`p.workspace_id = ${ctx.workspaceId}::uuid AND (p.picked OR p.source = 'csv') AND ${ADS_COUNTS}
    AND ${when(companyId, (id) => sql`p.company_id = ${id}::uuid`)}`;

async function profilesIn(trx: Trx, ctx: TenantContext, asked: AdsScope): Promise<string[]> {
  await requireCompany(trx, ctx, asked.companyId);
  const { rows } = await sql<{ id: string }>`
    SELECT p.id FROM app.ads_profiles p
     WHERE ${inUse(ctx, asked)} AND ${when(asked.profileId, (id) => sql`p.id = ${id}::uuid`)}
       AND ${when(
         asked.campaignId,
         (id) => sql`EXISTS (SELECT 1 FROM app.ads_campaigns c
           WHERE c.workspace_id = p.workspace_id AND c.profile_id = p.id AND c.id = ${id}::uuid)`,
       )}
       AND ${when(
         asked.adGroupId,
         (id) => sql`EXISTS (SELECT 1 FROM app.ads_ad_groups g
           WHERE g.workspace_id = p.workspace_id AND g.profile_id = p.id AND g.id = ${id}::uuid)`,
       )}`.execute(trx);
  return rows.map((r) => r.id);
}

/** Of these profiles, or of every one the user may see. `today` is the London day. */
export async function readFreshness(
  trx: Trx,
  ctx: TenantContext,
  today: string,
  profileIds?: readonly string[],
): Promise<Map<string, AdsFreshness>> {
  const { provisionalDays } = await readSettings(trx, ctx);
  const { rows } = await sql<{
    id: string;
    source: AdsProfileRow['source'];
    read_at: Date | null;
    from_day: string | null;
    to_day: string | null;
    done: boolean | null;
  }>`
    SELECT p.id, p.source, max(c.read_at) AS read_at, bool_and(c.history_done) AS done,
           (min(c.from_day) FILTER (WHERE c.dataset = 'campaigns'))::text AS from_day,
           (max(c.to_day) FILTER (WHERE c.dataset = 'campaigns'))::text AS to_day
      FROM app.ads_profiles p
      LEFT JOIN app.ads_coverage c ON c.workspace_id = p.workspace_id AND c.profile_id = p.id
     WHERE p.workspace_id = ${ctx.workspaceId}::uuid
       AND ${when(profileIds, (ids) => sql`p.id = ANY (${[...ids]}::uuid[])`)}
     GROUP BY p.id, p.source`.execute(trx);
  return new Map(
    rows.map((r) => [
      r.id,
      {
        lastReadAt: r.read_at,
        from: r.from_day,
        to: r.to_day,
        provisionalFrom: r.to_day === null ? null : addDays(today, -provisionalDays),
        history: r.source === 'csv' ? 'none' : r.done === true ? 'done' : 'reading',
        // Yesterday's report can take a day to come.
        late: r.source === 'amazon' && (r.to_day === null || r.to_day < addDays(today, -2)),
      },
    ]),
  );
}

function leastFreshFirst(a: AdsFreshness, b: AdsFreshness): number {
  if (a.late !== b.late) return a.late ? -1 : 1;
  return (a.to ?? '').localeCompare(b.to ?? '');
}

// ---- The rows of a list ----------------------------------------------------------------------------

/** Rows of `alias` in the profiles that count. */
const inProfiles = ({ ctx, profileIds }: Pick<Found, 'ctx' | 'profileIds'>, alias: string) =>
  sql`${sql.ref(`${alias}.workspace_id`)} = ${ctx.workspaceId}::uuid
    AND ${sql.ref(`${alias}.profile_id`)} = ANY (${profileIds}::uuid[])`;

const inside = ({ campaignId, adGroupId }: AdsScope, alias: string) =>
  sql`${when(campaignId, (id) => sql`${sql.ref(`${alias}.campaign_id`)} = ${id}::uuid`)}
    AND ${when(adGroupId, (id) => sql`${sql.ref(`${alias}.ad_group_id`)} = ${id}::uuid`)}`;

const inRange = ({ from, to }: DayRange) => sql`d.day BETWEEN ${from}::date AND ${to}::date`;

/** `f`: what the days add up to by these columns, `now_` in the range and `was_` in the comparison. */
const sumsBy = (
  { asked, dataset, ...found }: Found,
  columns: readonly string[],
  where: RawBuilder<unknown> = sql`true`,
) => {
  const keys = sql.join(['workspace_id', 'profile_id', ...columns].map((c) => sql.ref(`d.${c}`)));
  const sum = (metric: string, as: string, range: DayRange) =>
    sql`coalesce(sum(${sql.ref(`d.${metric}`)}) FILTER (WHERE ${inRange(range)}), 0)
      AS ${sql.id(`${as}_${metric}`)}`;
  return sql`(
    SELECT ${keys}, ${each((m) => [sum(m, 'now', asked.range), sum(m, 'was', asked.before)])}
      FROM ${sql.table(DAYS_OF[dataset])} d
     WHERE ${inProfiles(found, 'd')} AND (${inRange(asked.range)} OR ${inRange(asked.before)})
       AND ${inside(asked, 'd')} AND ${where}
     GROUP BY ${keys}) f`;
};

/** The same columns, for a row that may have no days at all. */
const SUMS_OR_ZERO = each((m) =>
  ['now', 'was'].map((of) => {
    const column = `${of}_${m}`;
    return sql`coalesce(${sql.ref(`f.${column}`)}, 0) AS ${sql.id(column)}`;
  }),
);

const provisional = ({ provisionalIds }: Found, alias: string) =>
  sql`${sql.ref(`${alias}.profile_id`)} = ANY (${provisionalIds}::uuid[]) AS provisional`;

/** Still at Amazon: not archived, and not known from a report alone. */
const current = (alias: string) =>
  sql`(${sql.ref(`${alias}.state`)} <> 'archived' AND ${sql.ref(`${alias}.read_at`)} IS NOT NULL)`;

/** Without a state asked for: what is current, and the rest only with figures in the range. */
const listed = (alias: string) =>
  sql`(${current(alias)} OR ${sql.join(
    METRICS.map((m) => sql.ref(`f.now_${m}`)),
    sql` + `,
  )} > 0)`;

interface CampaignColumns {
  id: string;
  name: string;
  profile_id: string;
  company_id: string;
  amazon_campaign_id: string;
  ad_product: AdProduct;
  targeting: AdsCampaignRow['targeting'];
  state: AdsState;
  budget_period: 'daily' | 'lifetime' | null;
  budget: string | null;
}
const CAMPAIGN = sql`c.id, c.name, c.profile_id, c.company_id, c.amazon_campaign_id, c.ad_product,
  c.targeting, c.state, c.budget_period, c.budget_pence::text AS budget`;
const campaignOf = (r: CampaignColumns): Omit<AdsCampaignRow, keyof Waiting> => ({
  id: r.id,
  profileId: r.profile_id,
  companyId: r.company_id,
  amazonCampaignId: r.amazon_campaign_id,
  name: r.name,
  adProduct: r.ad_product,
  targeting: r.targeting,
  state: r.state,
  budget:
    r.budget_period === null || r.budget === null
      ? null
      : { period: r.budget_period, amount: BigInt(r.budget) },
});

interface InCampaign {
  campaign_id: string;
  campaign: string;
}
interface ParentColumns extends InCampaign {
  ad_group_id: string | null;
  ad_group: string | null;
}
const PARENTS = sql`c.id AS campaign_id, c.name AS campaign, g.id AS ad_group_id, g.name AS ad_group`;
const campaignJoin = (alias: string) =>
  sql`JOIN app.ads_campaigns c ON c.workspace_id = ${sql.ref(`${alias}.workspace_id`)}
    AND c.profile_id = ${sql.ref(`${alias}.profile_id`)}
    AND c.id = ${sql.ref(`${alias}.campaign_id`)}`;
const adGroupJoin = (alias: string) =>
  sql`LEFT JOIN app.ads_ad_groups g ON g.workspace_id = ${sql.ref(`${alias}.workspace_id`)}
    AND g.profile_id = ${sql.ref(`${alias}.profile_id`)}
    AND g.id = ${sql.ref(`${alias}.ad_group_id`)}`;
const parentsOf = (r: ParentColumns): Parents => ({
  campaign: { id: r.campaign_id, name: r.campaign },
  adGroup:
    r.ad_group_id === null || r.ad_group === null ? null : { id: r.ad_group_id, name: r.ad_group },
});

const SORTED = {
  spend: sql`r.now_spend_pence`,
  sales: sql`r.now_sales_pence`,
  orders: sql`r.now_orders`,
  clicks: sql`r.now_clicks`,
  impressions: sql`r.now_impressions`,
  acos: sql`r.now_spend_pence / nullif(r.now_sales_pence, 0)`,
} as const satisfies Record<Exclude<AdsSort, 'name'>, RawBuilder<unknown>>;

/** By name is always A to Z. Rows without sales have no ACOS and are last either way. */
function orderOf({ sort, order }: Pick<AdsListAsked, 'sort' | 'order'>): RawBuilder<unknown> {
  const byName = sql`lower(r.name), r.id`;
  if (sort === 'name') return byName;
  return sql`${SORTED[sort]} ${order === 'asc' ? sql`ASC` : sql`DESC`} NULLS LAST, ${byName}`;
}

/** One page of `rows` and what all of them add up to, in one look at the figures. */
async function listOf<R, T>(
  trx: Trx,
  found: Found,
  asked: AdsListAsked,
  rows: RawBuilder<R>,
  item: (row: R) => T,
): Promise<AdsList<T>> {
  const { rows: page } = await sql<
    R &
      BothSums & {
        provisional: boolean;
        /** Null: the page is empty. */
        at: string | null;
        total: BothSums & { rows: string; provisional: boolean };
      }
  >`
    WITH r AS (${rows}), total AS (
      SELECT count(*)::text AS rows, coalesce(bool_or(r.provisional), false) AS provisional,
             ${each((m) =>
               ['now', 'was'].map((of) => {
                 const column = `${of}_${m}`;
                 return sql`coalesce(sum(${sql.ref(`r.${column}`)}), 0)::text AS ${sql.id(column)}`;
               }),
             )}
        FROM r
    )
    SELECT p.*, to_jsonb(total) AS total FROM total
      LEFT JOIN (SELECT r.*, row_number() OVER (ORDER BY ${orderOf(asked)}) AS at FROM r
                  ORDER BY at LIMIT ${asked.page.limit} OFFSET ${asked.page.offset}) p ON true
     ORDER BY p.at`.execute(trx);
  const { total } = one(page);
  return {
    items: page.filter((r) => r.at !== null).map((r) => ({ ...item(r), ...figuresOf(r) })),
    total: Number(total.rows),
    totals: figuresOf(total),
    freshness: found.freshness,
  };
}

const NOTHING: AdsSums = { impressions: 0, clicks: 0, spend: 0n, sales: 0n, orders: 0, units: 0 };

/** A row for every day of the range, and their sum. */
async function readDays(
  trx: Trx,
  found: Found,
  range: DayRange,
  adProduct: AdProduct | undefined,
): Promise<{ total: AdsMetrics; series: AdsPoint[] }> {
  const { rows } = await sql<Sums & { day: string }>`
    SELECT d.day::text AS day,
           ${each((m) => [sql`sum(${sql.ref(`d.${m}`)})::text AS ${sql.id(m)}`])}
      FROM app.ads_campaign_days d ${campaignJoin('d')}
     WHERE ${inProfiles(found, 'd')} AND ${inRange(range)}
       AND ${when(found.asked.campaignId, (id) => sql`d.campaign_id = ${id}::uuid`)}
       AND ${when(adProduct, (p) => sql`c.ad_product = ${p}`)}
     GROUP BY d.day`.execute(trx);
  const byDay = new Map(rows.map((r) => [r.day, metricsOf(r)]));
  const series: AdsPoint[] = [];
  for (let day = range.from; day <= range.to; day = addDays(day, 1)) {
    series.push({ day, metrics: byDay.get(day) ?? adsMetrics(NOTHING) });
  }
  const total = series.reduce<AdsSums>(
    (t, { metrics: m }) => ({
      impressions: t.impressions + m.impressions,
      clicks: t.clicks + m.clicks,
      spend: t.spend + m.spend,
      sales: t.sales + m.sales,
      orders: t.orders + m.orders,
      units: t.units + m.units,
    }),
    NOTHING,
  );
  return { total: adsMetrics(total), series };
}

/** AD-4: what is a negative or on its way to be one, by the ad group or campaign it is in. */
export async function readNegatives(
  trx: Trx,
  ctx: TenantContext,
  campaignIds: readonly string[],
): Promise<Map<string, { text: string; matchType: AdsMatchType | null }[]>> {
  const ids = [...new Set(campaignIds)];
  const { rows } = await sql<{ place: string; text: string; matchType: AdsMatchType | null }>`
    SELECT coalesce(t.ad_group_id, t.campaign_id) AS place, t.text, t.match_type AS "matchType"
      FROM app.ads_targets t
     WHERE t.workspace_id = ${ctx.workspaceId}::uuid AND t.negative AND t.state <> 'archived'
       AND t.campaign_id = ANY (${ids}::uuid[])
     UNION ALL
    SELECT coalesce(h.ad_group_id, h.campaign_id), h.text, h.new_word FROM app.ads_changes h
     WHERE h.workspace_id = ${ctx.workspaceId}::uuid AND h.kind = 'negative_add'
       AND h.done_at IS NULL AND h.problem IS NULL
       AND h.campaign_id = ANY (${ids}::uuid[])`.execute(trx);
  return Map.groupBy(rows, (r) => r.place);
}

// ---- Settings --------------------------------------------------------------------------------------

export async function readSettings(
  trx: Trx,
  ctx: TenantContext,
  suffix: RawBuilder<unknown> = sql``,
): Promise<StoredAdsSettings> {
  const { rows } = await sql<{
    min_spend: string;
    negative_days: number;
    provisional_days: number;
    rule_wait_days: number;
    rule_max_changes: number;
    version: string;
  }>`
    SELECT negative_min_spend_pence::text AS min_spend, negative_days::integer AS negative_days,
           provisional_days::integer AS provisional_days, rule_wait_days::integer AS rule_wait_days,
           rule_max_changes::integer AS rule_max_changes, version::text AS version
      FROM app.ads_settings WHERE workspace_id = ${ctx.workspaceId}::uuid ${suffix}`.execute(trx);
  const [row] = rows;
  if (row === undefined) return { ...ADS_DEFAULTS, version: 0 };
  return {
    negativeMinSpend: BigInt(row.min_spend),
    negativeDays: row.negative_days,
    provisionalDays: row.provisional_days,
    ruleWaitDays: row.rule_wait_days,
    ruleMaxChanges: row.rule_max_changes,
    version: Number(row.version),
  };
}

const settingsAudit = (s: AdsSettings) => ({
  negative_min_spend_pence: Number(s.negativeMinSpend),
  negative_days: s.negativeDays,
  provisional_days: s.provisionalDays,
  rule_wait_days: s.ruleWaitDays,
  rule_max_changes: s.ruleMaxChanges,
});
