import { randomUUID } from 'node:crypto';
import {
  AMAZON_HEALTH_DEFAULTS,
  type AmazonHealthBand,
  type AmazonHealthMetric,
  type AmazonHealthThresholds,
  type TenantContext,
} from '@omnibridge/core';
import { sql, type Kysely, type Transaction } from 'kysely';
import type { MainDb } from './schema.ts';
import { withTenantTransaction } from './tenant.ts';

export type AmazonReportKind = 'health' | 'feedback' | 'returns';

/** Where an account's daily report of one kind is (T-1802). */
export interface AmazonReportPosition {
  /** The report Amazon is preparing; null when none was asked for. */
  reportId: string | null;
  askedAt: Date | null;
  readAt: Date | null;
  /** The last report could not be read; null again once one is (HLT-4). */
  failedAt: Date | null;
}

export interface AmazonHealthFigures {
  status: 'normal' | 'at_risk' | 'deactivated';
  rating: AmazonHealthBand | null;
  metrics: Record<
    AmazonHealthMetric,
    { value: number | null; from: string | null; to: string | null }
  >;
}

export interface AmazonFeedbackRow {
  id: string;
  channelAccountId: string;
  companyId: string;
  stars: number;
  leftOn: string;
  comment: string | null;
  /** The buyer's words were there and an erasure request took them (DEL-4). */
  commentRemoved: boolean;
  orderRef: string;
  orderId: string | null;
}

export interface AmazonFeedbackCounts {
  positive: number | null;
  neutral: number;
  negative: number;
}

export interface AmazonHealthCardRow {
  channelAccountId: string;
  companyId: string;
  health: (AmazonHealthFigures & { capturedAt: Date }) | undefined;
  failedAt: Date | null;
  feedback: {
    average: number | null;
    count: number;
    periods: {
      '30d': AmazonFeedbackCounts;
      '90d': AmazonFeedbackCounts;
      '12m': AmazonFeedbackCounts;
    };
    recent: AmazonFeedbackRow[];
    readAt: Date | null;
  };
}

export interface AmazonFeedbackFilter {
  companyId?: string | undefined;
  channelAccountId?: string | undefined;
  rating?: 'positive' | 'neutral' | 'negative' | undefined;
}

interface Account {
  channelAccountId: string;
  companyId: string;
}

interface FeedbackSqlRow {
  id: string;
  channel_account_id: string;
  company_id: string;
  stars: string;
  left_on: string;
  comment: string | null;
  comment_removed: boolean;
  order_ref: string;
  order_id: string | null;
}

const feedbackRow = (r: FeedbackSqlRow): AmazonFeedbackRow => ({
  id: r.id,
  channelAccountId: r.channel_account_id,
  companyId: r.company_id,
  stars: Number(r.stars),
  leftOn: r.left_on,
  comment: r.comment,
  commentRemoved: r.comment_removed,
  orderRef: r.order_ref,
  orderId: r.order_id,
});

/** One count per side (positive, neutral, negative) and period in days. */
type CountColumn = `${'p' | 'u' | 'n'}${'30' | '90' | '365'}`;

const FEEDBACK_COLUMNS = sql`
  f.id, f.channel_account_id, f.company_id, f.stars, f.left_on::text AS left_on, f.comment,
  f.text_removed_at IS NOT NULL AS comment_removed, f.order_ref,
  (SELECT o.id FROM app.orders o
    WHERE o.workspace_id = f.workspace_id AND o.channel_account_id = f.channel_account_id
      AND o.external_order_id = f.order_ref) AS order_id`;

/** What Amazon's daily reports said: health, feedback, and where each report is (T-1802). */
export class AmazonHealthRepository {
  readonly #db: Kysely<MainDb>;

  constructor(db: Kysely<MainDb>) {
    this.#db = db;
  }

  async position(
    ctx: TenantContext,
    channelAccountId: string,
    kind: AmazonReportKind,
  ): Promise<AmazonReportPosition> {
    const { rows } = await withTenantTransaction(this.#db, ctx, (trx) =>
      sql<{
        report_id: string | null;
        asked_at: Date | null;
        read_at: Date | null;
        failed_at: Date | null;
      }>`SELECT report_id, asked_at, read_at, failed_at FROM app.amazon_reports
          WHERE workspace_id = ${ctx.workspaceId}::uuid
            AND channel_account_id = ${channelAccountId}::uuid AND kind = ${kind}`.execute(trx),
    );
    const r = rows[0];
    return {
      reportId: r?.report_id ?? null,
      askedAt: r?.asked_at ?? null,
      readAt: r?.read_at ?? null,
      failedAt: r?.failed_at ?? null,
    };
  }

  /** Amazon is preparing this report: a later run asks for it by its ID and never asks twice. */
  async asked(
    ctx: TenantContext,
    account: Account,
    kind: AmazonReportKind,
    reportId: string,
    at: Date,
  ): Promise<void> {
    await withTenantTransaction(this.#db, ctx, (trx) =>
      sql`INSERT INTO app.amazon_reports
            (workspace_id, channel_account_id, company_id, kind, report_id, asked_at)
          VALUES (${ctx.workspaceId}::uuid, ${account.channelAccountId}::uuid,
                  ${account.companyId}::uuid, ${kind}, ${reportId}, ${at})
          ON CONFLICT (workspace_id, channel_account_id, kind) DO UPDATE
             SET report_id = EXCLUDED.report_id, asked_at = EXCLUDED.asked_at`.execute(trx),
    );
  }

  /**
   * This report is over. `none`: Amazon had nothing to say, so what is stored stands. For returns
   * that is an answer too (there are none), so a later claim is known to be new (`storeReturns`).
   */
  async finished(
    ctx: TenantContext,
    channelAccountId: string,
    kind: AmazonReportKind,
    outcome: 'read' | 'failed' | 'none',
    at: Date,
  ): Promise<void> {
    await withTenantTransaction(this.#db, ctx, (trx) =>
      sql`UPDATE app.amazon_reports
             SET report_id = NULL,
                 read_at = CASE WHEN ${outcome === 'read' || (outcome === 'none' && kind === 'returns')} THEN ${at}::timestamptz ELSE read_at END,
                 failed_at = CASE WHEN ${outcome === 'failed'} THEN ${at}::timestamptz
                                  WHEN ${outcome === 'read'} THEN NULL ELSE failed_at END
           WHERE workspace_id = ${ctx.workspaceId}::uuid
             AND channel_account_id = ${channelAccountId}::uuid AND kind = ${kind}`.execute(trx),
    );
  }

  /** Stores the day's reading (a second one that day replaces it) and answers the one before it. */
  async storeHealth(
    ctx: TenantContext,
    account: Account,
    figures: AmazonHealthFigures,
    at: { day: string; now: Date; parserVersion: number },
  ): Promise<AmazonHealthFigures | undefined> {
    return withTenantTransaction(this.#db, ctx, async (trx) => {
      const { rows } = await sql<{
        account_status: AmazonHealthFigures['status'];
        rating: AmazonHealthFigures['rating'];
        metrics: AmazonHealthFigures['metrics'];
      }>`SELECT account_status, rating, metrics FROM app.amazon_health_snapshots
          WHERE workspace_id = ${ctx.workspaceId}::uuid
            AND channel_account_id = ${account.channelAccountId}::uuid
          ORDER BY day DESC LIMIT 1`.execute(trx);
      await sql`
        INSERT INTO app.amazon_health_snapshots
          (workspace_id, channel_account_id, company_id, day, account_status, rating, metrics,
           parser_version, captured_at)
        VALUES (${ctx.workspaceId}::uuid, ${account.channelAccountId}::uuid,
                ${account.companyId}::uuid, ${at.day}::date, ${figures.status}, ${figures.rating},
                ${JSON.stringify(figures.metrics)}::jsonb, ${at.parserVersion}, ${at.now})
        ON CONFLICT (workspace_id, channel_account_id, day) DO UPDATE
           SET account_status = EXCLUDED.account_status, rating = EXCLUDED.rating,
               metrics = EXCLUDED.metrics, parser_version = EXCLUDED.parser_version,
               captured_at = EXCLUDED.captured_at`.execute(trx);
      const before = rows[0];
      return before === undefined
        ? undefined
        : { status: before.account_status, rating: before.rating, metrics: before.metrics };
    });
  }

  /**
   * The report is the truth for the days it covers: a changed rating is changed, and feedback
   * Amazon removed since goes, but only from the report's oldest day on, as Amazon does not say how
   * far back it reaches. Anything older than 12 months goes too. `rated`: what is new or was
   * rated differently before.
   */
  async storeFeedback(
    ctx: TenantContext,
    account: Account,
    report: readonly { leftOn: string; stars: number; comment: string | null; orderId: string }[],
    at: { day: string; now: Date },
  ): Promise<{ rated: { id: string; stars: number; leftOn: string }[]; removed: string[] }> {
    // One per order (Amazon lets a buyer rate an order once); a repeated row is the same one.
    const byOrder = new Map(report.map((r) => [r.orderId, r]));
    const oldest = [...byOrder.values()].map((r) => r.leftOn).sort()[0];
    return withTenantTransaction(this.#db, ctx, async (trx) => {
      const { rows: held } = await sql<{ order_ref: string; stars: string }>`
        SELECT order_ref, stars FROM app.amazon_feedback
         WHERE workspace_id = ${ctx.workspaceId}::uuid
           AND channel_account_id = ${account.channelAccountId}::uuid`.execute(trx);
      const starsBefore = new Map(held.map((h) => [h.order_ref, Number(h.stars)]));
      const input = [...byOrder.values()].map((r) => ({
        id: randomUUID(),
        order_ref: r.orderId,
        stars: r.stars,
        left_on: r.leftOn,
        comment: r.comment,
      }));
      const { rows: stored } = await sql<{ id: string; order_ref: string }>`
        INSERT INTO app.amazon_feedback AS f
          (workspace_id, id, channel_account_id, company_id, order_ref, stars, left_on, comment,
           text_removed_at, first_seen_at, updated_at)
        SELECT ${ctx.workspaceId}::uuid, i.id, ${account.channelAccountId}::uuid,
               ${account.companyId}::uuid, i.order_ref, i.stars, i.left_on,
               CASE WHEN e.erased THEN NULL ELSE i.comment END,
               CASE WHEN e.erased AND i.comment IS NOT NULL THEN ${at.now}::timestamptz END,
               ${at.now}, ${at.now}
          FROM jsonb_to_recordset(${JSON.stringify(input)}::jsonb)
               AS i(id uuid, order_ref text, stars bigint, left_on date, comment text)
         CROSS JOIN LATERAL (
            -- DEL-4: the report can name the words of a buyer who was erased before it came.
            SELECT EXISTS (
              SELECT 1 FROM app.orders o
                JOIN app.pii_tombstones t ON t.workspace_id = o.workspace_id AND t.pii_ref = o.pii_ref
                JOIN app.deletion_runs r ON r.workspace_id = t.workspace_id AND r.id = t.run_id
               WHERE o.workspace_id = ${ctx.workspaceId}::uuid
                 AND o.channel_account_id = ${account.channelAccountId}::uuid
                 AND o.external_order_id = i.order_ref AND r.trigger = 'erasure') AS erased) e
         WHERE i.left_on > ${at.day}::date - interval '1 year'
        ON CONFLICT (workspace_id, channel_account_id, order_ref) DO UPDATE
           SET stars = EXCLUDED.stars, left_on = EXCLUDED.left_on,
               comment = CASE WHEN f.text_removed_at IS NULL THEN EXCLUDED.comment END,
               text_removed_at = coalesce(f.text_removed_at, EXCLUDED.text_removed_at),
               updated_at = EXCLUDED.updated_at
        RETURNING f.id, f.order_ref`.execute(trx);
      const { rows: removed } = await sql<{ id: string }>`
        DELETE FROM app.amazon_feedback f
         WHERE f.workspace_id = ${ctx.workspaceId}::uuid
           AND f.channel_account_id = ${account.channelAccountId}::uuid
           AND (f.left_on <= ${at.day}::date - interval '1 year'
                OR (f.left_on >= ${oldest ?? null}::date
                    AND NOT f.order_ref = ANY (${[...byOrder.keys()]}::text[])))
        RETURNING f.id`.execute(trx);
      return {
        rated: stored.flatMap(({ id, order_ref: ref }) => {
          const row = byOrder.get(ref);
          return row === undefined || starsBefore.get(ref) === row.stars
            ? []
            : [{ id, stars: row.stars, leftOn: row.leftOn }];
        }),
        removed: removed.map((r) => r.id),
      };
    });
  }

  /**
   * ORD-7: the returns of the report's days, updated in place; an older one stays as it was. Before
   * `finished`, so that the account's first report is known: a claim already on it is of unknown
   * age (no deadline). `claimed`: the ones whose A-to-z flag is new; `cleared`: no longer flagged.
   */
  async storeReturns(
    ctx: TenantContext,
    account: Account,
    report: readonly {
      orderId: string;
      rma: string;
      requestedOn: string;
      status: string;
      reason: string | null;
      skus: readonly string[];
      refundedPence: number;
      aToZ: boolean;
    }[],
    at: { day: string; now: Date },
  ): Promise<{
    claimed: { id: string; requestedOn: string; first: boolean }[];
    cleared: string[];
  }> {
    return withTenantTransaction(this.#db, ctx, async (trx) => {
      const { rows: read } = await sql<object>`
        SELECT 1 FROM app.amazon_reports
         WHERE workspace_id = ${ctx.workspaceId}::uuid
           AND channel_account_id = ${account.channelAccountId}::uuid
           AND kind = 'returns' AND read_at IS NOT NULL`.execute(trx);
      const first = read.length === 0;
      const { rows: flagged } = await sql<{ id: string }>`
        SELECT id FROM app.amazon_returns
         WHERE workspace_id = ${ctx.workspaceId}::uuid
           AND channel_account_id = ${account.channelAccountId}::uuid AND a_to_z`.execute(trx);
      const before = new Set(flagged.map((r) => r.id));
      const input = report.map((r) => ({
        id: randomUUID(),
        order_ref: r.orderId,
        rma: r.rma,
        requested_on: r.requestedOn,
        status: r.status,
        reason: r.reason,
        skus: r.skus,
        refunded_pence: r.refundedPence,
        a_to_z: r.aToZ,
      }));
      const { rows: stored } = await sql<{ id: string; requested_on: string; a_to_z: boolean }>`
        INSERT INTO app.amazon_returns AS r
          (workspace_id, id, channel_account_id, company_id, order_ref, rma, requested_on, status,
           reason, skus, refunded_pence, a_to_z, claim_seen_on, first_seen_at, updated_at)
        SELECT ${ctx.workspaceId}::uuid, i.id, ${account.channelAccountId}::uuid,
               ${account.companyId}::uuid, i.order_ref, i.rma, i.requested_on, i.status, i.reason,
               i.skus, i.refunded_pence, i.a_to_z,
               CASE WHEN i.a_to_z AND ${!first} THEN ${at.day}::date END, ${at.now}, ${at.now}
          FROM jsonb_to_recordset(${JSON.stringify(input)}::jsonb)
               AS i(id uuid, order_ref text, rma text, requested_on date, status text, reason text,
                    skus text[], refunded_pence bigint, a_to_z boolean)
        ON CONFLICT (workspace_id, channel_account_id, order_ref, rma) DO UPDATE
           SET requested_on = EXCLUDED.requested_on, status = EXCLUDED.status,
               reason = EXCLUDED.reason, skus = EXCLUDED.skus,
               refunded_pence = EXCLUDED.refunded_pence, a_to_z = EXCLUDED.a_to_z,
               claim_seen_on = CASE WHEN NOT EXCLUDED.a_to_z THEN NULL
                                    WHEN r.a_to_z THEN r.claim_seen_on
                                    ELSE ${at.day}::date END,
               updated_at = EXCLUDED.updated_at
        RETURNING r.id, r.requested_on::text AS requested_on, r.a_to_z`.execute(trx);
      return {
        claimed: stored
          .filter((r) => r.a_to_z && !before.has(r.id))
          .map((r) => ({ id: r.id, requestedOn: r.requested_on, first })),
        cleared: stored.filter((r) => !r.a_to_z && before.has(r.id)).map((r) => r.id),
      };
    });
  }

  /** HLT-7: the due days of the account's own merchant orders that shipped late in the period. */
  async lateDays(
    ctx: TenantContext,
    channelAccountId: string,
    period: { from: string; to: string },
  ): Promise<string[]> {
    const { rows } = await withTenantTransaction(this.#db, ctx, (trx) =>
      sql<{ day: string }>`
        SELECT (o.ship_by AT TIME ZONE 'Europe/London')::date::text AS day
          FROM app.orders o
         WHERE o.workspace_id = ${ctx.workspaceId}::uuid
           AND o.channel_account_id = ${channelAccountId}::uuid
           AND NOT o.fba AND NOT o.dispatch_estimated AND o.dispatched_at > o.ship_by
           AND o.status <> 'cancelled'
           AND o.ship_by >= (${period.from}::date)::timestamp AT TIME ZONE 'Europe/London'
           AND o.ship_by < (${period.to}::date + 1)::timestamp AT TIME ZONE 'Europe/London'
         ORDER BY o.ship_by`.execute(trx),
    );
    return rows.map((r) => r.day);
  }

  /** The workspace's thresholds; the defaults until an admin changed them. */
  async thresholds(ctx: TenantContext): Promise<AmazonHealthThresholds> {
    const { rows } = await withTenantTransaction(this.#db, ctx, (trx) =>
      sql<{ thresholds: AmazonHealthThresholds }>`
        SELECT thresholds FROM app.amazon_health_thresholds
         WHERE workspace_id = ${ctx.workspaceId}::uuid`.execute(trx),
    );
    return rows[0]?.thresholds ?? AMAZON_HEALTH_DEFAULTS;
  }

  async putThresholds(
    ctx: TenantContext,
    thresholds: AmazonHealthThresholds,
    at: Date,
  ): Promise<void> {
    await withTenantTransaction(this.#db, ctx, (trx) =>
      sql`INSERT INTO app.amazon_health_thresholds (workspace_id, thresholds, updated_at)
          VALUES (${ctx.workspaceId}::uuid, ${JSON.stringify(thresholds)}::jsonb, ${at})
          ON CONFLICT (workspace_id) DO UPDATE
             SET thresholds = EXCLUDED.thresholds, updated_at = EXCLUDED.updated_at`.execute(trx),
    );
  }

  /** HLT-1, HLT-6: a card per connected Amazon account in the caller's company scope. */
  async cards(
    ctx: TenantContext,
    filter: { companyId?: string | undefined },
    today: string,
  ): Promise<AmazonHealthCardRow[]> {
    return withTenantTransaction(this.#db, ctx, async (trx) => {
      const { rows } = await sql<
        {
          channel_account_id: string;
          company_id: string;
          account_status: AmazonHealthFigures['status'] | null;
          rating: AmazonHealthFigures['rating'];
          metrics: AmazonHealthFigures['metrics'] | null;
          captured_at: Date | null;
          failed_at: Date | null;
          feedback_read_at: Date | null;
          stars: string | null;
        } & Record<CountColumn, string>
      >`
        SELECT a.channel_account_id, a.company_id, h.account_status, h.rating, h.metrics,
               h.captured_at, rh.failed_at, rf.read_at AS feedback_read_at, f.*
          FROM app.amazon_accounts a
          JOIN app.channel_accounts c
            ON c.workspace_id = a.workspace_id AND c.id = a.channel_account_id
          LEFT JOIN LATERAL (
            SELECT s.* FROM app.amazon_health_snapshots s
             WHERE s.workspace_id = a.workspace_id
               AND s.channel_account_id = a.channel_account_id
             ORDER BY s.day DESC LIMIT 1) h ON true
          LEFT JOIN app.amazon_reports rh
            ON rh.workspace_id = a.workspace_id AND rh.channel_account_id = a.channel_account_id
           AND rh.kind = 'health'
          LEFT JOIN app.amazon_reports rf
            ON rf.workspace_id = a.workspace_id AND rf.channel_account_id = a.channel_account_id
           AND rf.kind = 'feedback'
         CROSS JOIN LATERAL (
            SELECT count(*) FILTER (WHERE x.stars >= 4 AND x.age < 30) AS p30,
                   count(*) FILTER (WHERE x.stars = 3 AND x.age < 30) AS u30,
                   count(*) FILTER (WHERE x.stars <= 2 AND x.age < 30) AS n30,
                   count(*) FILTER (WHERE x.stars >= 4 AND x.age < 90) AS p90,
                   count(*) FILTER (WHERE x.stars = 3 AND x.age < 90) AS u90,
                   count(*) FILTER (WHERE x.stars <= 2 AND x.age < 90) AS n90,
                   count(*) FILTER (WHERE x.stars >= 4) AS p365,
                   count(*) FILTER (WHERE x.stars = 3) AS u365,
                   count(*) FILTER (WHERE x.stars <= 2) AS n365,
                   sum(x.stars) AS stars
              FROM (SELECT b.stars, ${today}::date - b.left_on AS age
                      FROM app.amazon_feedback b
                     WHERE b.workspace_id = a.workspace_id
                       AND b.channel_account_id = a.channel_account_id
                       AND b.left_on > ${today}::date - interval '1 year') x) f
         WHERE a.workspace_id = ${ctx.workspaceId}::uuid AND a.deleted_at IS NULL
           AND c.archived_at IS NULL
           AND (${filter.companyId ?? null}::uuid IS NULL
                OR a.company_id = ${filter.companyId ?? null}::uuid)
         ORDER BY c.display_name, a.channel_account_id`.execute(trx);
      const { rows: recent } = await sql<FeedbackSqlRow>`
        SELECT ${FEEDBACK_COLUMNS}
          FROM app.amazon_accounts a
         CROSS JOIN LATERAL (
            SELECT * FROM app.amazon_feedback b
             WHERE b.workspace_id = a.workspace_id
               AND b.channel_account_id = a.channel_account_id
             ORDER BY b.left_on DESC, b.id LIMIT 5) f
         WHERE a.workspace_id = ${ctx.workspaceId}::uuid
         ORDER BY f.left_on DESC, f.id`.execute(trx);

      return rows.map((r) => {
        // Amazon documents this report as 1 to 3 stars only: with none above, positive is unknown.
        const known = Number(r.p365) > 0;
        const counts = (days: '30' | '90' | '365'): AmazonFeedbackCounts => ({
          positive: known ? Number(r[`p${days}`]) : null,
          neutral: Number(r[`u${days}`]),
          negative: Number(r[`n${days}`]),
        });
        const count = Number(r.p365) + Number(r.u365) + Number(r.n365);
        return {
          channelAccountId: r.channel_account_id,
          companyId: r.company_id,
          health:
            r.account_status === null || r.metrics === null || r.captured_at === null
              ? undefined
              : {
                  status: r.account_status,
                  rating: r.rating,
                  metrics: r.metrics,
                  capturedAt: r.captured_at,
                },
          failedAt: r.failed_at,
          feedback: {
            average: known ? Math.round((Number(r.stars) / count) * 10) / 10 : null,
            count,
            periods: { '30d': counts('30'), '90d': counts('90'), '12m': counts('365') },
            recent: recent
              .filter((f) => f.channel_account_id === r.channel_account_id)
              .map(feedbackRow),
            readAt: r.feedback_read_at,
          },
        };
      });
    });
  }

  /** CS-4: one page of feedback, newest first, with its size up to `countUpTo`. */
  async listFeedback(
    ctx: TenantContext,
    filter: AmazonFeedbackFilter,
    page: { offset: number; limit: number },
    countUpTo: number,
  ): Promise<{ items: AmazonFeedbackRow[]; total: number }> {
    const stars = { positive: [4, 5], neutral: [3], negative: [1, 2] } as const;
    const from = sql`
        FROM app.amazon_feedback f
        JOIN app.channel_accounts c
          ON c.workspace_id = f.workspace_id AND c.id = f.channel_account_id
       WHERE f.workspace_id = ${ctx.workspaceId}::uuid AND c.archived_at IS NULL
         AND (${filter.companyId ?? null}::uuid IS NULL
              OR f.company_id = ${filter.companyId ?? null}::uuid)
         AND (${filter.channelAccountId ?? null}::uuid IS NULL
              OR f.channel_account_id = ${filter.channelAccountId ?? null}::uuid)
         AND (${filter.rating === undefined}
              OR f.stars = ANY (${filter.rating === undefined ? [] : [...stars[filter.rating]]}::bigint[]))`;
    return withTenantTransaction(this.#db, ctx, async (trx) => {
      const { rows } = await sql<FeedbackSqlRow>`
        SELECT ${FEEDBACK_COLUMNS} ${from}
         ORDER BY f.left_on DESC, f.id LIMIT ${page.limit} OFFSET ${page.offset}`.execute(trx);
      const { rows: n } = await sql<{ n: string }>`
        SELECT count(*) AS n FROM (SELECT 1 ${from} LIMIT ${countUpTo}) x`.execute(trx);
      return { items: rows.map(feedbackRow), total: Number(n[0]?.n ?? 0) };
    });
  }

  /**
   * DEL-4: deletes the comment of one feedback for good; the stars stay, and no later report brings it
   * back. Undefined: it is not there. `cleared` is false when there were no words.
   */
  async clearFeedbackText(
    ctx: TenantContext,
    feedbackId: string,
    at: Date,
  ): Promise<{ cleared: boolean; row: AmazonFeedbackRow } | undefined> {
    return withTenantTransaction(this.#db, ctx, async (trx) => {
      const cleared = await sql`
        UPDATE app.amazon_feedback SET comment = NULL, text_removed_at = ${at}
         WHERE workspace_id = ${ctx.workspaceId}::uuid AND id = ${feedbackId}::uuid
           AND comment IS NOT NULL`.execute(trx);
      const { rows } = await sql<FeedbackSqlRow>`
        SELECT ${FEEDBACK_COLUMNS} FROM app.amazon_feedback f
         WHERE f.workspace_id = ${ctx.workspaceId}::uuid
           AND f.id = ${feedbackId}::uuid`.execute(trx);
      const row = rows[0];
      return row === undefined
        ? undefined
        : { cleared: Number(cleared.numAffectedRows ?? 0) > 0, row: feedbackRow(row) };
    });
  }
}

/**
 * DEL-4: an erasure request also clears the comment on the feedback of that buyer's orders, which no
 * later report brings back. An expired buyer record clears nothing (ADR-111).
 */
export async function forgetAmazonFeedback(
  trx: Transaction<MainDb>,
  piiRefs: readonly string[],
  run: { trigger: string; at: Date },
): Promise<void> {
  if (run.trigger !== 'erasure') return;
  await sql`SELECT app.amazon_feedback_remove_text(${sql.val(piiRefs)}::uuid[], ${run.at})`.execute(
    trx,
  );
}
