import { randomUUID } from 'node:crypto';
import { ADS_DEFAULTS, addDays, type TenantContext } from '@omnibridge/core';
import { sql, type Kysely } from 'kysely';
import type { Trx } from './finance-shared.ts';
import type { MainDb } from './schema.ts';
import { withTenantTransaction } from './tenant.ts';

/*
 * The Amazon Ads warehouse and its report queue (T-1901: ADS-3, ADS-4, ADR-116 10). The days held of
 * a report are always one unbroken range (app.ads_coverage): a day is read again as a whole, and
 * replaced. A report that was stored has no row in the queue any more.
 */

export type AdsDatasetName = 'campaigns' | 'targets' | 'search_terms' | 'products';
export const ADS_DATASET_NAMES: readonly AdsDatasetName[] = [
  'campaigns',
  'products',
  'targets',
  'search_terms',
];

/** Amazon's most in one report. */
const REPORT_DAYS = 120;
/** ADR-116 (10): the first read, and once a week, as late orders still change these days. */
const WEEKLY_DAYS = 60;
const HISTORY_MONTHS = 24;
const MINUTE = 60_000;
const CHUNK = 5_000;

interface Figures {
  impressions: number;
  clicks: number;
  spendPence: number;
  orders: number;
  units: number;
  salesPence: number;
}

/** One line of a daily report, as the adapter reads it. */
export interface AdsDayRow extends Figures {
  day: string;
  campaignId: string;
  adGroupId: string | null;
  targetId: string | null;
  targetText: string | null;
  matchType: 'exact' | 'phrase' | 'broad' | null;
  searchTerm: string | null;
  asin: string | null;
  sellerSku: string | null;
  /** Of an uploaded report, which gives names and no IDs (ADS-5). Amazon's list names the rest. */
  names?: { campaign: string; adGroup: string | null };
}

type State = 'enabled' | 'paused' | 'archived';

/** What there is at Amazon, with Amazon's IDs. */
export interface AdsStructure {
  campaigns: readonly {
    id: string;
    name: string;
    adProduct: 'sponsored_products' | 'sponsored_brands' | 'sponsored_display';
    targeting: 'auto' | 'manual' | null;
    state: State;
    budget: { period: 'daily' | 'lifetime'; pence: number } | null;
    startDate: string | null;
    endDate: string | null;
    bidStrategy: 'down_only' | 'up_and_down' | 'fixed' | 'rule_based' | null;
  }[];
  adGroups: readonly {
    id: string;
    campaignId: string;
    name: string;
    state: State;
    defaultBidPence: number | null;
  }[];
  targets: readonly {
    id: string;
    campaignId: string | null;
    adGroupId: string | null;
    negative: boolean;
    kind: 'keyword' | 'product' | 'category' | 'auto' | 'other';
    text: string;
    matchType: 'exact' | 'phrase' | 'broad' | null;
    state: State;
    bidPence: number | null;
  }[];
}

/** A report that has the platform's one place. */
export interface AdsReport {
  id: string;
  companyId: string;
  profileId: string;
  channelAccountId: string;
  advertiserAccountId: string | null;
  kind: 'refresh' | 'history';
  dataset: AdsDatasetName;
  from: string;
  to: string;
  amazonReportId: string | null;
  askedAt: Date | null;
  tries: number;
}

export interface ClaimedAdsReport {
  workspaceId: string;
  companyId: string;
  channelAccountId: string;
  reportId: string;
}

/**
 * ADS-4: the platform's one place for a report and the day's count, across all workspaces. IDs only,
 * so no tenant context is involved.
 */
export class AdsReportSlot {
  readonly #db: Kysely<MainDb>;
  readonly #perDay: number;
  readonly #leaseMs: number;

  constructor(db: Kysely<MainDb>, options: { perDay: number; leaseMs?: number }) {
    this.#db = db;
    this.#perDay = options.perDay;
    this.#leaseMs = options.leaseMs ?? 15 * MINUTE;
  }

  /** The next report and the place with it; undefined while there is none to ask for now. */
  async claim(now: Date): Promise<ClaimedAdsReport | undefined> {
    const { rows } = await sql<{
      workspace_id: string;
      company_id: string;
      channel_account_id: string;
      report_id: string;
    }>`SELECT * FROM app.ads_report_claim(${now}, ${this.#until(now)}, ${this.#perDay})`.execute(
      this.#db,
    );
    const [r] = rows;
    return r === undefined
      ? undefined
      : {
          workspaceId: r.workspace_id,
          companyId: r.company_id,
          channelAccountId: r.channel_account_id,
          reportId: r.report_id,
        };
  }

  /** Before each send. False: do not send. */
  async count(report: Pick<AdsReport, 'id' | 'kind'>, now: Date): Promise<boolean> {
    const { rows } = await sql<{ ok: boolean }>`
      SELECT app.ads_report_count(${report.id}::uuid, ${report.kind === 'refresh'}, ${now},
                                  ${this.#until(now)}, ${this.#perDay}) AS ok`.execute(this.#db);
    return rows[0]?.ok === true;
  }

  /** Keeps the place. False: another report has it, and this one is asked for again later. */
  async hold(reportId: string, now: Date): Promise<boolean> {
    const { rows } = await sql<{ ok: boolean }>`
      SELECT app.ads_report_hold(${reportId}::uuid, ${this.#until(now)}) AS ok`.execute(this.#db);
    return rows[0]?.ok === true;
  }

  async release(reportId: string, pausedUntil?: Date): Promise<void> {
    await sql`
      SELECT app.ads_report_release(${reportId}::uuid, ${pausedUntil ?? null}::timestamptz)`.execute(
      this.#db,
    );
  }

  #until(now: Date): Date {
    return new Date(now.getTime() + this.#leaseMs);
  }
}

export class AdsWarehouse {
  readonly #db: Kysely<MainDb>;

  constructor(db: Kysely<MainDb>) {
    this.#db = db;
  }

  // ---- What there is at Amazon (ADS-3) -----------------------------------------------------------

  /**
   * The whole list of a profile. What Amazon lists no more is archived and keeps its figures. An
   * ad group or target whose campaign is not in the list is left out; answers how many.
   */
  storeStructure(
    ctx: TenantContext,
    profileId: string,
    s: AdsStructure,
    at: Date,
  ): Promise<{ leftOut: number }> {
    return withTenantTransaction(this.#db, ctx, async (trx) => {
      const profile = await lockProfile(trx, ctx, profileId);
      if (profile === undefined) return { leftOut: 0 };
      const own = {
        workspace_id: ctx.workspaceId,
        company_id: profile.companyId,
        profile_id: profileId,
        read_at: at,
      };
      await upsert(
        trx,
        'ads_campaigns',
        'amazon_campaign_id',
        s.campaigns.map((c) => ({
          ...own,
          amazon_campaign_id: c.id,
          name: cut(c.name, 500),
          ad_product: c.adProduct,
          targeting: c.targeting,
          state: c.state,
          budget_period: c.budget?.period ?? null,
          budget_pence: c.budget?.pence ?? null,
          start_date: c.startDate,
          end_date: c.endDate,
          bid_strategy: c.bidStrategy,
        })),
      );
      const campaigns = await idsOf(trx, ctx, profileId, 'ads_campaigns', 'amazon_campaign_id');
      const groups = s.adGroups.flatMap((g) => {
        const campaign = campaigns.get(g.campaignId);
        return campaign === undefined ? [] : [{ ...g, campaign }];
      });
      await upsert(
        trx,
        'ads_ad_groups',
        'amazon_ad_group_id',
        groups.map((g) => ({
          ...own,
          campaign_id: g.campaign,
          amazon_ad_group_id: g.id,
          name: cut(g.name, 500),
          state: g.state,
          default_bid_pence: g.defaultBidPence,
        })),
      );
      const adGroups = await idsOf(trx, ctx, profileId, 'ads_ad_groups', 'amazon_ad_group_id');
      const campaignOf = new Map(groups.map((g) => [g.id, g.campaign]));
      const targets = s.targets.flatMap((t) => {
        const campaign =
          (t.campaignId === null ? undefined : campaigns.get(t.campaignId)) ??
          (t.adGroupId === null ? undefined : campaignOf.get(t.adGroupId));
        const adGroup = t.adGroupId === null ? null : adGroups.get(t.adGroupId);
        return campaign === undefined || adGroup === undefined ? [] : [{ ...t, campaign, adGroup }];
      });
      await upsert(
        trx,
        'ads_targets',
        'amazon_target_id',
        targets.map((t) => ({
          ...own,
          campaign_id: t.campaign,
          ad_group_id: t.adGroup,
          amazon_target_id: t.id,
          negative: t.negative,
          kind: t.kind,
          text: cut(t.text, 1_000),
          match_type: t.matchType,
          state: t.state,
          bid_pence: t.bidPence,
        })),
      );
      for (const table of ['ads_campaigns', 'ads_ad_groups', 'ads_targets']) {
        await sql`
          UPDATE ${sql.table(`app.${table}`)}
             SET state = 'archived', changed_outside_at = ${at}
           WHERE workspace_id = ${ctx.workspaceId}::uuid AND profile_id = ${profileId}::uuid
             AND state <> 'archived' AND read_at < ${at}`.execute(trx);
      }
      await sql`
        UPDATE app.ads_profiles SET structure_read_at = ${at}
         WHERE workspace_id = ${ctx.workspaceId}::uuid AND id = ${profileId}::uuid`.execute(trx);
      return {
        leftOut: s.adGroups.length - groups.length + (s.targets.length - targets.length),
      };
    });
  }

  // ---- The queue (ADS-4) -------------------------------------------------------------------------

  /**
   * The daily reports of a profile, up to yesterday: the Provisional days; 60 days on a Sunday and
   * the first time; and after a gap from the day it began, with the days that were Provisional then.
   * What still waits of an earlier day is in these. Once a day.
   */
  queueRefresh(ctx: TenantContext, profileId: string, today: string, at: Date): Promise<boolean> {
    return withTenantTransaction(this.#db, ctx, async (trx) => {
      const profile = await lockProfile(trx, ctx, profileId);
      if (profile === undefined || (profile.refreshDay !== null && profile.refreshDay >= today)) {
        return false;
      }
      const ws = sql`${ctx.workspaceId}::uuid`;
      const { rows: settings } = await sql<{ days: number }>`
        SELECT provisional_days::integer AS days FROM app.ads_settings
         WHERE workspace_id = ${ws}`.execute(trx);
      const provisional = settings[0]?.days ?? ADS_DEFAULTS.provisionalDays;
      const sunday = new Date(`${today}T00:00:00Z`).getUTCDay() === 0;
      await sql`
        DELETE FROM app.ads_reports
         WHERE workspace_id = ${ws} AND profile_id = ${profileId}::uuid AND kind = 'refresh'
           AND state <> 'running'`.execute(trx);
      const { rows: held } = await sql<{ dataset: AdsDatasetName; to_day: string }>`
        SELECT dataset, to_day::text AS to_day FROM app.ads_coverage
         WHERE workspace_id = ${ws} AND profile_id = ${profileId}::uuid`.execute(trx);
      const to = addDays(today, -1);
      for (const dataset of ADS_DATASET_NAMES) {
        const last = held.find((h) => h.dataset === dataset)?.to_day;
        const days =
          last === undefined || sunday ? Math.max(WEEKLY_DAYS, provisional) : provisional;
        let from = addDays(today, -days);
        // What the day after the last read should have read.
        const left = last === undefined ? from : addDays(last, 2 - provisional);
        if (left < from) from = left;
        for (let day = from; day <= to; day = addDays(day, REPORT_DAYS)) {
          const end = addDays(day, REPORT_DAYS - 1);
          await insertReport(trx, ctx, profile, {
            kind: 'refresh',
            dataset,
            from: day,
            to: end < to ? end : to,
            at,
          });
        }
      }
      await sql`
        UPDATE app.ads_profiles SET refresh_day = ${today}::date
         WHERE workspace_id = ${ws} AND id = ${profileId}::uuid`.execute(trx);
      return true;
    });
  }

  /** The report that has the place; undefined when it lost it, or its profile was left out. */
  async report(ctx: TenantContext, reportId: string): Promise<AdsReport | undefined> {
    const { rows } = await withTenantTransaction(this.#db, ctx, (trx) =>
      sql<{
        company_id: string;
        profile_id: string;
        channel_account_id: string;
        advertiser_account_id: string | null;
        kind: AdsReport['kind'];
        dataset: AdsDatasetName;
        from_day: string;
        to_day: string;
        amazon_report_id: string | null;
        asked_at: Date | null;
        tries: number;
      }>`
        SELECT r.company_id, r.profile_id, r.channel_account_id, p.advertiser_account_id, r.kind,
               r.dataset, r.from_day::text AS from_day, r.to_day::text AS to_day,
               r.amazon_report_id, r.asked_at, r.tries::integer AS tries
          FROM app.ads_reports r
          JOIN app.ads_profiles p ON p.workspace_id = r.workspace_id AND p.id = r.profile_id
         WHERE r.workspace_id = ${ctx.workspaceId}::uuid AND r.id = ${reportId}::uuid
           AND r.state = 'running'`.execute(trx),
    );
    const [r] = rows;
    return r === undefined
      ? undefined
      : {
          id: reportId,
          companyId: r.company_id,
          profileId: r.profile_id,
          channelAccountId: r.channel_account_id,
          advertiserAccountId: r.advertiser_account_id,
          kind: r.kind,
          dataset: r.dataset,
          from: r.from_day,
          to: r.to_day,
          amazonReportId: r.amazon_report_id,
          askedAt: r.asked_at,
          tries: r.tries,
        };
  }

  async asked(ctx: TenantContext, reportId: string, amazonId: string, at: Date): Promise<void> {
    await withTenantTransaction(this.#db, ctx, (trx) =>
      sql`UPDATE app.ads_reports SET amazon_report_id = ${amazonId}, asked_at = ${at}
           WHERE workspace_id = ${ctx.workspaceId}::uuid AND id = ${reportId}::uuid
             AND state = 'running'`.execute(trx),
    );
  }

  /** It is asked for again later: after `waitMs`, or a wait that doubles with each try. */
  async again(
    ctx: TenantContext,
    reportId: string,
    code: string,
    at: Date,
    waitMs?: number,
  ): Promise<void> {
    await withTenantTransaction(this.#db, ctx, (trx) =>
      sql`UPDATE app.ads_reports
             SET state = 'waiting', amazon_report_id = NULL, asked_at = NULL, error = ${code},
                 tries = tries + 1,
                 not_before = ${at}::timestamptz + CASE WHEN ${waitMs ?? null}::bigint IS NULL
                   THEN least(interval '10 minutes' * power(2, least(tries, 8)), interval '12 hours')
                   ELSE ${waitMs ?? null}::bigint * interval '1 millisecond' END
           WHERE workspace_id = ${ctx.workspaceId}::uuid AND id = ${reportId}::uuid
             AND state = 'running'`.execute(trx),
    );
  }

  /** Amazon cannot build it: two reports of half the days. False for a single day, which failed. */
  split(ctx: TenantContext, report: AdsReport, at: Date): Promise<boolean> {
    return withTenantTransaction(this.#db, ctx, async (trx) => {
      if ((await lockProfile(trx, ctx, report.profileId)) === undefined) return true;
      const days = (Date.parse(report.to) - Date.parse(report.from)) / 86_400_000 + 1;
      const middle = addDays(report.from, Math.ceil(days / 2) - 1);
      const { rows } = await sql`
        UPDATE app.ads_reports
           SET state = ${days > 1 ? 'waiting' : 'failed'}, to_day = ${middle}::date,
               amazon_report_id = NULL, asked_at = NULL, error = 'ads_too_large'
         WHERE workspace_id = ${ctx.workspaceId}::uuid AND id = ${report.id}::uuid
           AND state = 'running' RETURNING 1`.execute(trx);
      if (days === 1) return false;
      if (rows.length > 0) {
        await insertReport(
          trx,
          ctx,
          { ...report, id: report.profileId },
          {
            kind: report.kind,
            dataset: report.dataset,
            from: addDays(middle, 1),
            to: report.to,
            at,
          },
        );
      }
      return true;
    });
  }

  /** Amazon keeps no days as old as these: the history of this report ends here. */
  async endHistory(ctx: TenantContext, report: AdsReport): Promise<void> {
    await withTenantTransaction(this.#db, ctx, async (trx) => {
      if ((await lockProfile(trx, ctx, report.profileId)) === undefined) return;
      await sql`
        DELETE FROM app.ads_reports
         WHERE workspace_id = ${ctx.workspaceId}::uuid AND profile_id = ${report.profileId}::uuid
           AND dataset = ${report.dataset} AND kind = 'history'`.execute(trx);
      await historyDone(trx, ctx, report);
    });
  }

  /**
   * ADS-4: replaces the report's days by what it holds, in one transaction, and queues the next
   * older days. Rows of a campaign that is not known yet are kept under its ID until the next list
   * names it: spend is never left out. Undefined when the report lost its place meanwhile, or its
   * profile was left out.
   */
  store(
    ctx: TenantContext,
    report: AdsReport,
    rows: readonly AdsDayRow[],
    today: string,
    at: Date,
  ): Promise<{ stored: number; unnamed: number } | undefined> {
    return withTenantTransaction(this.#db, ctx, async (trx) => {
      if ((await lockProfile(trx, ctx, report.profileId)) === undefined) return undefined;
      const { rows: mine } = await sql`
        DELETE FROM app.ads_reports
         WHERE workspace_id = ${ctx.workspaceId}::uuid AND id = ${report.id}::uuid
           AND state = 'running' AND amazon_report_id = ${report.amazonReportId}
        RETURNING 1`.execute(trx);
      if (mine.length === 0) return undefined;
      const inRange = rows.filter((r) => r.day >= report.from && r.day <= report.to);
      const result = await replaceDays(
        trx,
        ctx,
        { id: report.profileId, companyId: report.companyId },
        report,
        inRange,
        at,
      );
      await cover(trx, ctx, report, at);
      await queueHistory(trx, ctx, report, today, at);
      return result;
    });
  }
}

const cut = (text: string, max: number) => {
  const t = text.trim();
  return t === '' ? '(no name)' : Array.from(t).slice(0, max).join('');
};

interface Profile {
  id: string;
  companyId: string;
  channelAccountId: string;
}

/**
 * A picked profile, first of all that a job writes for it: AdsAccountRepository.setProfiles takes it
 * first too, so the two never wait for each other. Undefined when it was left out.
 */
async function lockProfile(
  trx: Trx,
  ctx: TenantContext,
  id: string,
): Promise<(Profile & { refreshDay: string | null }) | undefined> {
  const { rows } = await sql<{
    company_id: string;
    channel_account_id: string;
    refresh_day: string | null;
  }>`
    SELECT company_id, channel_account_id, refresh_day::text AS refresh_day FROM app.ads_profiles
     WHERE workspace_id = ${ctx.workspaceId}::uuid AND id = ${id}::uuid AND picked
       FOR UPDATE`.execute(trx);
  const [p] = rows;
  return p === undefined
    ? undefined
    : {
        id,
        companyId: p.company_id,
        channelAccountId: p.channel_account_id,
        refreshDay: p.refresh_day,
      };
}

async function insertReport(
  trx: Trx,
  ctx: TenantContext,
  profile: Profile,
  r: { kind: AdsReport['kind']; dataset: AdsDatasetName; from: string; to: string; at: Date },
): Promise<void> {
  await sql`
    INSERT INTO app.ads_reports (workspace_id, id, company_id, profile_id, channel_account_id, kind,
      dataset, from_day, to_day, not_before, created_at)
    VALUES (${ctx.workspaceId}::uuid, ${randomUUID()}::uuid, ${profile.companyId}::uuid,
      ${profile.id}::uuid, ${profile.channelAccountId}::uuid, ${r.kind}, ${r.dataset},
      ${r.from}::date, ${r.to}::date, ${r.at}, ${r.at})
    ON CONFLICT ON CONSTRAINT ads_reports_once DO NOTHING`.execute(trx);
}

const historyDone = (trx: Trx, ctx: TenantContext, r: Pick<AdsReport, 'profileId' | 'dataset'>) =>
  sql`UPDATE app.ads_coverage SET history_done = true
       WHERE workspace_id = ${ctx.workspaceId}::uuid AND profile_id = ${r.profileId}::uuid
         AND dataset = ${r.dataset}`.execute(trx);

/** The next older days, newest first, back to 24 months: one report at a time per kind. */
async function queueHistory(
  trx: Trx,
  ctx: TenantContext,
  report: AdsReport,
  today: string,
  at: Date,
): Promise<void> {
  const { rows } = await sql<{ from_day: string; oldest: string; done: boolean }>`
    SELECT c.from_day::text AS from_day, c.history_done AS done,
           (${today}::date - ${HISTORY_MONTHS} * interval '1 month')::date::text AS oldest
      FROM app.ads_coverage c
     WHERE c.workspace_id = ${ctx.workspaceId}::uuid AND c.profile_id = ${report.profileId}::uuid
       AND c.dataset = ${report.dataset}
       AND NOT EXISTS (
         SELECT 1 FROM app.ads_reports r
          WHERE r.workspace_id = c.workspace_id AND r.profile_id = c.profile_id
            AND r.dataset = c.dataset AND r.kind = 'history')`.execute(trx);
  const [held] = rows;
  if (held === undefined || held.done) return;
  const to = addDays(held.from_day, -1);
  if (to < held.oldest) {
    await historyDone(trx, ctx, report);
    return;
  }
  const from = addDays(to, 1 - REPORT_DAYS);
  await insertReport(
    trx,
    ctx,
    { ...report, id: report.profileId },
    {
      kind: 'history',
      dataset: report.dataset,
      from: from < held.oldest ? held.oldest : from,
      to,
      at,
    },
  );
}

/** The days held grow by the report's; they never have a gap. */
async function cover(trx: Trx, ctx: TenantContext, r: AdsReport, at: Date): Promise<void> {
  const { rows } = await sql`
    INSERT INTO app.ads_coverage AS c (workspace_id, profile_id, dataset, company_id, from_day,
      to_day, read_at)
    VALUES (${ctx.workspaceId}::uuid, ${r.profileId}::uuid, ${r.dataset}, ${r.companyId}::uuid,
      ${r.from}::date, ${r.to}::date, ${at})
    ON CONFLICT (workspace_id, profile_id, dataset) DO UPDATE
       SET from_day = least(c.from_day, excluded.from_day),
           to_day = greatest(c.to_day, excluded.to_day), read_at = excluded.read_at
     WHERE excluded.from_day <= c.to_day + 1 AND excluded.to_day >= c.from_day - 1
    RETURNING 1`.execute(trx);
  if (rows.length === 0) throw new Error('the days of an Ads report do not touch the days held');
}

// ---- Rows ----------------------------------------------------------------------------------------

type Row = Record<string, unknown>;

/** The money of a row that an edit can change (AD-2). */
const MONEY = {
  ads_campaigns: 'budget_pence',
  ads_ad_groups: 'default_bid_pence',
  ads_targets: 'bid_pence',
} as const;

/**
 * Inserts or updates by Amazon's own ID; the row keeps ours. Another state or amount than the one
 * held was set at Amazon, as our own edits are held already: rules leave such a row alone (AD-3).
 */
async function upsert(
  trx: Trx,
  table: keyof typeof MONEY,
  key: string,
  rows: readonly Row[],
): Promise<void> {
  // Amazon's pages can overlap while something changes: the last one counts.
  const once = [...new Map(rows.map((r) => [r[key], r])).values()];
  const [first] = once;
  if (first === undefined) return;
  const columns = Object.keys(first);
  const set = columns.filter((c) => !['workspace_id', 'profile_id', 'company_id', key].includes(c));
  for (let i = 0; i < once.length; i += CHUNK) {
    const part = once.slice(i, i + CHUNK).map((r) => ({ id: randomUUID(), ...r }));
    await sql`
      INSERT INTO ${sql.table(`app.${table}`)} AS t (id, ${sql.join(columns.map((c) => sql.ref(c)))})
      SELECT x.id, ${sql.join(columns.map((c) => sql.ref(`x.${c}`)))}
        FROM jsonb_populate_recordset(NULL::${sql.table(`app.${table}`)},
                                      ${JSON.stringify(part)}::jsonb) x
      ON CONFLICT (workspace_id, profile_id, ${sql.ref(key)}) DO UPDATE
         SET ${sql.join(set.map((c) => sql`${sql.ref(c)} = ${sql.ref(`excluded.${c}`)}`))},
             changed_outside_at = CASE
               WHEN t.read_at IS NOT NULL
                    AND (t.state <> excluded.state OR ${sql.ref(`t.${MONEY[table]}`)}
                         IS DISTINCT FROM ${sql.ref(`excluded.${MONEY[table]}`)})
               THEN excluded.read_at ELSE t.changed_outside_at END
       -- An edit or a new campaign made while the list was read is newer than the list (AD-2).
       WHERE t.read_at IS NULL OR t.read_at <= excluded.read_at OR t.state = 'archived'`.execute(
      trx,
    );
  }
}

/** Our ID of each of Amazon's. */
async function idsOf(
  trx: Trx,
  ctx: TenantContext,
  profileId: string,
  table: 'ads_campaigns' | 'ads_ad_groups' | 'ads_targets',
  key: string,
): Promise<Map<string, string>> {
  const { rows } = await sql<{ id: string; amazon_id: string }>`
    SELECT id, ${sql.ref(key)} AS amazon_id FROM ${sql.table(`app.${table}`)}
     WHERE workspace_id = ${ctx.workspaceId}::uuid AND profile_id = ${profileId}::uuid`.execute(
    trx,
  );
  return new Map(rows.map((r) => [r.amazon_id, r.id]));
}

const FIGURES = ['impressions', 'clicks', 'spend_pence', 'orders', 'units', 'sales_pence'] as const;
const figuresOf = (r: Figures) => ({
  impressions: r.impressions,
  clicks: r.clicks,
  spend_pence: r.spendPence,
  orders: r.orders,
  units: r.units,
  sales_pence: r.salesPence,
});

const DAYS = {
  campaigns: 'ads_campaign_days',
  targets: 'ads_target_days',
  search_terms: 'ads_term_days',
  products: 'ads_product_days',
} as const;

/** The days of one report, whole: what the range held before is gone. */
export async function replaceDays(
  trx: Trx,
  ctx: TenantContext,
  profile: { id: string; companyId: string },
  { dataset, from, to }: { dataset: AdsDatasetName; from: string; to: string },
  rows: readonly AdsDayRow[],
  at: Date,
): Promise<{ stored: number; unnamed: number }> {
  const own = {
    workspace_id: ctx.workspaceId,
    company_id: profile.companyId,
    profile_id: profile.id,
  };
  // What Amazon does not list any more is archived. An upload does not say; it was running then.
  const stateOf = (r: AdsDayRow) => (r.names === undefined ? 'archived' : 'enabled');
  const known = (
    table: 'ads_campaigns' | 'ads_ad_groups' | 'ads_targets',
    key: string,
    wanted: readonly (readonly [string, Row])[],
  ) => ensure(trx, ctx, profile.id, table, key, new Map(wanted));

  const campaigns = await known(
    'ads_campaigns',
    'amazon_campaign_id',
    rows.map((r) => [
      r.campaignId,
      {
        ...own,
        name: cut(r.names?.campaign ?? `Campaign ${r.campaignId}`, 500),
        ad_product: 'sponsored_products',
        state: stateOf(r),
        read_at: at,
      },
    ]),
  );
  const campaign = (r: AdsDayRow) => campaigns.ids.get(r.campaignId);
  let unnamed = campaigns.added;
  let groups = new Map<string, string>();
  let targets = new Map<string, string>();
  if (dataset !== 'campaigns') {
    const found = await known(
      'ads_ad_groups',
      'amazon_ad_group_id',
      rows.flatMap((r) =>
        r.adGroupId === null
          ? []
          : [
              [
                r.adGroupId,
                {
                  ...own,
                  campaign_id: campaign(r),
                  name: cut(r.names?.adGroup ?? `Ad group ${r.adGroupId}`, 500),
                  state: stateOf(r),
                },
              ] as const,
            ],
      ),
    );
    groups = found.ids;
    unnamed += found.added;
  }
  const group = (r: AdsDayRow) => (r.adGroupId === null ? null : (groups.get(r.adGroupId) ?? null));
  if (dataset === 'targets' || dataset === 'search_terms') {
    const found = await known(
      'ads_targets',
      'amazon_target_id',
      rows.flatMap((r) =>
        r.targetId === null
          ? []
          : [
              [
                r.targetId,
                {
                  ...own,
                  campaign_id: campaign(r),
                  ad_group_id: group(r),
                  negative: false,
                  kind: r.matchType === null ? 'other' : 'keyword',
                  text: cut(r.targetText ?? `Target ${r.targetId}`, 1_000),
                  match_type: r.matchType,
                  state: stateOf(r),
                },
              ] as const,
            ],
      ),
    );
    targets = found.ids;
    unnamed += found.added;
  }
  const target = (r: AdsDayRow) => (r.targetId === null ? null : (targets.get(r.targetId) ?? null));

  const columns: Record<AdsDatasetName, (r: AdsDayRow) => Row> = {
    campaigns: (r) => ({ campaign_id: campaign(r) }),
    targets: (r) => ({ campaign_id: campaign(r), ad_group_id: group(r), target_id: target(r) }),
    search_terms: (r) => ({
      campaign_id: campaign(r),
      ad_group_id: group(r),
      target_id: target(r),
      term: cut(r.searchTerm ?? '', 1_000),
    }),
    products: (r) => ({
      campaign_id: campaign(r),
      ad_group_id: group(r),
      asin: r.asin,
      seller_sku: r.sellerSku,
    }),
  };
  // Lines that are the same in everything we keep are one.
  const sums = new Map<string, Row & ReturnType<typeof figuresOf>>();
  for (const r of rows) {
    if (dataset === 'targets' && target(r) === null) continue;
    const what = { day: r.day, ...columns[dataset](r) };
    const key = JSON.stringify(what);
    const had = sums.get(key);
    const now = figuresOf(r);
    if (had === undefined) sums.set(key, { ...own, ...what, ...now });
    else for (const f of FIGURES) had[f] += now[f];
  }
  const numbered = dataset === 'search_terms' || dataset === 'products';
  const next = new Map<unknown, number>();
  const stored = [...sums.values()].map((r) => {
    if (!numbered) return r;
    const n = next.get(r.day) ?? 0;
    next.set(r.day, n + 1);
    return { ...r, n };
  });

  const table = sql.table(`app.${DAYS[dataset]}`);
  await sql`
    DELETE FROM ${table}
     WHERE workspace_id = ${ctx.workspaceId}::uuid AND profile_id = ${profile.id}::uuid
       AND day BETWEEN ${from}::date AND ${to}::date`.execute(trx);
  for (let i = 0; i < stored.length; i += CHUNK) {
    await sql`
      INSERT INTO ${table}
      SELECT * FROM jsonb_populate_recordset(NULL::${table},
                                             ${JSON.stringify(stored.slice(i, i + CHUNK))}::jsonb)`.execute(
      trx,
    );
  }
  return { stored: stored.length, unnamed };
}

/** The IDs of what the rows name; what is not known yet is added as it is named here. */
async function ensure(
  trx: Trx,
  ctx: TenantContext,
  profileId: string,
  table: 'ads_campaigns' | 'ads_ad_groups' | 'ads_targets',
  key: string,
  wanted: ReadonlyMap<string, Row>,
): Promise<{ ids: Map<string, string>; added: number }> {
  const ids = await idsOf(trx, ctx, profileId, table, key);
  const missing = [...wanted].filter(([amazonId]) => !ids.has(amazonId));
  if (missing.length === 0) return { ids, added: 0 };
  await upsert(
    trx,
    table,
    key,
    missing.map(([amazonId, row]) => ({ ...row, [key]: amazonId })),
  );
  return { ids: await idsOf(trx, ctx, profileId, table, key), added: missing.length };
}
