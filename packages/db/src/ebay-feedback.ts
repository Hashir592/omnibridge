import type { TenantContext } from '@omnibridge/core';
import { sql, type Kysely, type Transaction } from 'kysely';
import type { EbayAccountRef } from './ebay-inbox.ts';
import type { NewOutboundWrite } from './outbound.ts';
import type { MainDb } from './schema.ts';
import { withTenantTransaction } from './tenant.ts';

/** The buyer's username stays in the vault this long after the feedback was left, as CS-2's names. */
export const EBAY_FEEDBACK_NAME_DAYS = 30;

type Rating = 'positive' | 'neutral' | 'negative' | 'withdrawn';
type ReplyState = 'sending' | 'sent' | 'failed';

/** One feedback as eBay has it. `id` and `piiRef` count for one that is new here only. */
export interface EbayFeedbackInput {
  id: string;
  externalId: string;
  rating: Rating;
  comment: string | null;
  leftAt: Date;
  itemId: string | null;
  itemTitle: string | null;
  piiRef: string | null;
  reply: string | null;
  /** eBay deleted this buyer before the feedback was read: its words are not kept (ADR-108). */
  textRemoved?: boolean;
  /** Our reply here as it was typed, and the same without the buyer's name or contacts. */
  heldReply?: { typed: string; clean: string };
}

export interface EbayFeedbackRow {
  id: string;
  externalId: string;
  channelAccountId: string;
  companyId: string;
  rating: Rating;
  comment: string | null;
  /** ADR-109: the comment went on an eBay deletion notice or an erasure request, for good. */
  commentRemoved: boolean;
  leftAt: Date;
  buyerRef: string | null;
  itemTitle: string | null;
  orderId: string | null;
  orderRef: string | null;
  reply: { text: string; byName: string | null; at: Date | null; state: ReplyState } | null;
}

type Counts = { positive: number; neutral: number; negative: number };
/** eBay's own counts, per period in days. */
export type EbayFeedbackPeriods = Record<'30' | '180' | '365', Counts>;

export interface EbayFeedbackCountsRow {
  channelAccountId: string;
  companyId: string;
  counts: EbayFeedbackPeriods | null;
  readAt: Date | null;
}

export interface EbayFeedbackFilter {
  companyId?: string | undefined;
  channelAccountId?: string | undefined;
  rating?: Rating | undefined;
}

interface FeedbackSqlRow {
  id: string;
  external_id: string;
  channel_account_id: string;
  company_id: string;
  rating: Rating;
  comment: string | null;
  comment_removed: boolean;
  left_at: Date;
  pii_ref: string | null;
  item_title: string | null;
  order_id: string | null;
  order_ref: string | null;
  reply_text: string | null;
  reply_by_name: string | null;
  reply_at: Date | null;
  reply_state: ReplyState | null;
}

const feedbackRow = (r: FeedbackSqlRow): EbayFeedbackRow => ({
  id: r.id,
  externalId: r.external_id,
  channelAccountId: r.channel_account_id,
  companyId: r.company_id,
  rating: r.rating,
  comment: r.comment,
  commentRemoved: r.comment_removed,
  leftAt: r.left_at,
  buyerRef: r.pii_ref,
  itemTitle: r.item_title,
  orderId: r.order_id,
  orderRef: r.order_ref,
  reply:
    r.reply_text === null || r.reply_state === null
      ? null
      : { text: r.reply_text, byName: r.reply_by_name, at: r.reply_at, state: r.reply_state },
});

/** An order row is company-scoped, so another company's order reads as none. */
const FEEDBACK = sql`
  SELECT f.id, f.external_id, f.channel_account_id, f.company_id, f.rating, f.comment,
         f.text_removed_at IS NOT NULL AS comment_removed, f.left_at, f.pii_ref, f.item_title, o.id AS order_id, o.external_order_id AS order_ref,
         f.reply_text, u.name AS reply_by_name, f.reply_at, f.reply_state
    FROM app.ebay_feedback f
    LEFT JOIN app.orders o ON o.workspace_id = f.workspace_id AND o.id = f.order_id
    LEFT JOIN app.users u ON u.id = f.reply_by`;

/** eBay seller feedback in db-main (T-1502, CS-3): never who left it (DP-5). */
export class EbayFeedbackRepository {
  readonly #db: Kysely<MainDb>;

  constructor(db: Kysely<MainDb>) {
    this.#db = db;
  }

  // ---- Reading eBay (the worker) ---------------------------------------------------------------

  async position(
    ctx: TenantContext,
    channelAccountId: string,
  ): Promise<{ readAt: Date | null; fullAt: Date | null }> {
    const { rows } = await withTenantTransaction(this.#db, ctx, (trx) =>
      sql<{ read_at: Date | null; full_at: Date | null }>`
        SELECT feedback_read_at AS read_at, feedback_full_at AS full_at FROM app.ebay_accounts
         WHERE workspace_id = ${ctx.workspaceId}::uuid
           AND channel_account_id = ${channelAccountId}::uuid`.execute(trx),
    );
    return { readAt: rows[0]?.read_at ?? null, fullAt: rows[0]?.full_at ?? null };
  }

  /** What is here of these, to tell what is new or changed. */
  async known(
    ctx: TenantContext,
    channelAccountId: string,
    externalIds: readonly string[],
  ): Promise<
    Map<
      string,
      {
        id: string;
        rating: Rating;
        comment: string | null;
        reply: string | null;
        textRemoved: boolean;
      }
    >
  > {
    const { rows } = await withTenantTransaction(this.#db, ctx, (trx) =>
      sql<{
        external_id: string;
        id: string;
        rating: Rating;
        comment: string | null;
        reply: string | null;
        textRemoved: boolean;
      }>`
        SELECT external_id, id, rating, comment, reply_text AS reply,
               text_removed_at IS NOT NULL AS "textRemoved"
          FROM app.ebay_feedback
         WHERE workspace_id = ${ctx.workspaceId}::uuid
           AND channel_account_id = ${channelAccountId}::uuid
           AND external_id = ANY (${sql.val(externalIds)}::text[])`.execute(trx),
    );
    return new Map(rows.map(({ external_id, ...r }) => [external_id, r]));
  }

  /**
   * Stores one page. `rated`: what is new or was rated differently before. A reply eBay shows
   * replaces ours, unless ours is on its way: its own write says how that ended. A comment and reply
   * that were removed stay removed, whatever eBay still shows (ADR-108).
   */
  async store(
    ctx: TenantContext,
    account: EbayAccountRef,
    page: readonly EbayFeedbackInput[],
    at: Date,
  ): Promise<{ rated: { id: string; rating: Rating; leftAt: Date }[] }> {
    if (page.length === 0) return { rated: [] };
    const before = await this.known(
      ctx,
      account.channelAccountId,
      page.map((f) => f.externalId),
    );
    const input = page.map((f) => ({
      id: f.id,
      external_id: f.externalId,
      rating: f.rating,
      comment: f.textRemoved === true ? null : f.comment,
      left_at: f.leftAt,
      item_id: f.itemId,
      item_title: f.itemTitle,
      pii_ref: f.piiRef,
      reply: f.textRemoved === true ? null : f.reply,
      removed: f.textRemoved === true,
    }));
    // A line break eBay shows as a space does not make ours another reply.
    const sameWords = sql`btrim(regexp_replace(EXCLUDED.reply_text, '\\s+', ' ', 'g'))
                          = btrim(regexp_replace(f.reply_text, '\\s+', ' ', 'g'))`;
    const held = page.flatMap((f) =>
      f.heldReply === undefined ? [] : [{ external_id: f.externalId, ...f.heldReply }],
    );
    const { rows } = await withTenantTransaction(this.#db, ctx, async (trx) => {
      // DP-5: first our own replies, so that eBay's words are compared with the same words. One on
      // its way is sent as it was typed, and waits for the next read.
      if (held.length > 0) {
        await sql`
          UPDATE app.ebay_feedback f SET reply_text = h.clean
            FROM jsonb_to_recordset(${JSON.stringify(held)}::jsonb)
                 AS h(external_id text, typed text, clean text)
           WHERE f.workspace_id = ${ctx.workspaceId}::uuid
             AND f.channel_account_id = ${account.channelAccountId}::uuid
             AND f.external_id = h.external_id AND f.reply_text = h.typed
             AND f.reply_state <> 'sending'`.execute(trx);
      }
      return sql<{ id: string; external_id: string; rating: Rating; left_at: Date }>`
        INSERT INTO app.ebay_feedback AS f
          (workspace_id, id, origin, channel_account_id, company_id, external_id, rating, comment,
           left_at, item_id, item_title, pii_ref, reply_text, reply_state, text_removed_at,
           first_seen_at, seen_at)
        SELECT ${ctx.workspaceId}::uuid, i.id, 'ebay', ${account.channelAccountId}::uuid,
               ${account.companyId}::uuid, i.external_id, i.rating, i.comment, i.left_at,
               i.item_id, i.item_title, i.pii_ref, i.reply,
               CASE WHEN i.reply IS NOT NULL THEN 'sent' END,
               CASE WHEN i.removed THEN ${at}::timestamptz END, ${at}, ${at}
          FROM jsonb_to_recordset(${JSON.stringify(input)}::jsonb)
               AS i(id uuid, external_id text, rating text, comment text, left_at timestamptz,
                    item_id text, item_title text, pii_ref uuid, reply text,
                    removed boolean)
        ON CONFLICT (workspace_id, channel_account_id, external_id) DO UPDATE
           SET rating = EXCLUDED.rating, left_at = EXCLUDED.left_at,
               comment = CASE WHEN f.text_removed_at IS NULL THEN EXCLUDED.comment END,
               item_title = coalesce(EXCLUDED.item_title, f.item_title),
               seen_at = EXCLUDED.seen_at,
               reply_text = CASE WHEN f.text_removed_at IS NOT NULL THEN NULL
                                 WHEN f.reply_state = 'sending' THEN f.reply_text
                                 ELSE coalesce(EXCLUDED.reply_text, f.reply_text) END,
               reply_state = CASE WHEN f.text_removed_at IS NOT NULL THEN NULL
                                  WHEN f.reply_state = 'sending' THEN f.reply_state
                                  ELSE coalesce(EXCLUDED.reply_state, f.reply_state) END,
               reply_by = CASE WHEN f.reply_state = 'sending' OR EXCLUDED.reply_text IS NULL
                                 OR ${sameWords} THEN f.reply_by END,
               reply_at = CASE WHEN f.reply_state = 'sending' OR EXCLUDED.reply_text IS NULL
                                 OR ${sameWords} THEN f.reply_at END
        RETURNING f.id, f.external_id, f.rating, f.left_at`.execute(trx);
    });
    return {
      rated: rows
        .filter((r) => before.get(r.external_id)?.rating !== r.rating)
        .map((r) => ({ id: r.id, rating: r.rating, leftAt: r.left_at })),
    };
  }

  /**
   * After a read. A full one also drops what eBay removed: what this read and the full one before
   * it (`missingSince`) both did not have, as a page can slip while it is read. What is older than
   * 12 months goes too. Answers the ones that went. A deletion that came between a page's vault write
   * and its store found no row: it is applied to the row here (ADR-108).
   */
  async finish(
    ctx: TenantContext,
    account: EbayAccountRef,
    read: {
      at: Date;
      full: boolean;
      counts: EbayFeedbackPeriods;
      oldest: Date;
      missingSince: Date | null;
    },
  ): Promise<{ removed: string[] }> {
    return withTenantTransaction(this.#db, ctx, async (trx) => {
      await sql`
        INSERT INTO app.ebay_accounts (workspace_id, channel_account_id, company_id,
                                       feedback_read_at, feedback_full_at, feedback_counts)
        VALUES (${ctx.workspaceId}::uuid, ${account.channelAccountId}::uuid,
                ${account.companyId}::uuid, ${read.at}, ${read.full ? read.at : null},
                ${JSON.stringify(read.counts)}::jsonb)
        ON CONFLICT (workspace_id, channel_account_id) DO UPDATE
           SET feedback_read_at = excluded.feedback_read_at,
               feedback_full_at = coalesce(excluded.feedback_full_at,
                                           ebay_accounts.feedback_full_at),
               feedback_counts = excluded.feedback_counts`.execute(trx);
      const late = await sql<{ pii_ref: string; trigger: string }>`
        SELECT f.pii_ref, r.trigger
          FROM app.ebay_feedback f
          JOIN app.pii_tombstones t ON t.workspace_id = f.workspace_id AND t.pii_ref = f.pii_ref
          JOIN app.deletion_runs r ON r.workspace_id = t.workspace_id AND r.id = t.run_id
         WHERE f.workspace_id = ${ctx.workspaceId}::uuid
           AND f.channel_account_id = ${account.channelAccountId}::uuid`.execute(trx);
      for (const l of late.rows) {
        await forgetEbayFeedback(trx, ctx, [l.pii_ref], { trigger: l.trigger, at: read.at });
      }
      const { rows } = await sql<{ id: string }>`
        DELETE FROM app.ebay_feedback
         WHERE workspace_id = ${ctx.workspaceId}::uuid
           AND channel_account_id = ${account.channelAccountId}::uuid
           AND (left_at < ${read.oldest} OR seen_at < ${read.missingSince}::timestamptz)
        RETURNING id`.execute(trx);
      return { removed: rows.map((r) => r.id) };
    });
  }

  /**
   * Feedback with a buyer but no order, newest first, each with the orders it could be about: the
   * same listing, placed before it was left and not asked about yet.
   */
  async withoutOrder(
    ctx: TenantContext,
    channelAccountId: string,
    limit: number,
  ): Promise<{ id: string; piiRef: string; orders: { id: string; piiRef: string }[] }[]> {
    const { rows } = await withTenantTransaction(this.#db, ctx, (trx) =>
      sql<{ id: string; pii_ref: string; orders: { id: string; piiRef: string }[] }>`
        SELECT f.id, f.pii_ref, c.orders
          FROM app.ebay_feedback f
          JOIN LATERAL (
            SELECT jsonb_agg(jsonb_build_object('id', x.id, 'piiRef', x.pii_ref)
                             ORDER BY x.placed_at DESC, x.id) AS orders
              FROM (SELECT DISTINCT o.id, o.pii_ref, o.placed_at
                      FROM app.listings l
                      JOIN app.order_lines ol
                        ON ol.workspace_id = l.workspace_id AND ol.listing_id = l.id
                      JOIN app.orders o ON o.workspace_id = ol.workspace_id AND o.id = ol.order_id
                     WHERE l.workspace_id = f.workspace_id
                       AND l.channel_account_id = f.channel_account_id
                       AND l.external_id = f.item_id
                       AND o.channel_account_id = f.channel_account_id AND o.pii_ref IS NOT NULL
                       AND o.placed_at <= f.left_at
                       AND (f.order_checked_at IS NULL OR o.created_at > f.order_checked_at)
                     ORDER BY o.placed_at DESC, o.id LIMIT 500) x) c ON c.orders IS NOT NULL
         WHERE f.workspace_id = ${ctx.workspaceId}::uuid
           AND f.channel_account_id = ${channelAccountId}::uuid
           AND f.pii_ref IS NOT NULL AND f.item_id IS NOT NULL AND f.order_id IS NULL
         ORDER BY f.left_at DESC, f.id LIMIT ${limit}`.execute(trx),
    );
    return rows.map((r) => ({ id: r.id, piiRef: r.pii_ref, orders: r.orders }));
  }

  /** The order found, or none among those that existed at `checkedAt`. */
  async linkOrder(
    ctx: TenantContext,
    feedbackId: string,
    orderId: string | null,
    checkedAt: Date,
  ): Promise<void> {
    await withTenantTransaction(this.#db, ctx, (trx) =>
      sql`UPDATE app.ebay_feedback
             SET order_id = ${orderId}::uuid, order_checked_at = ${checkedAt}
           WHERE workspace_id = ${ctx.workspaceId}::uuid
             AND id = ${feedbackId}::uuid`.execute(trx),
    );
  }

  // ---- The reply -------------------------------------------------------------------------------

  /**
   * CS-3: takes the one reply of a feedback. `taken`: it has one that is sent or on its way, the
   * buyer took the feedback back, or its comment was removed; the row lock settles two at once.
   */
  async startReply(
    ctx: TenantContext,
    feedbackId: string,
    reply: { text: string; userId: string; at: Date },
  ): Promise<EbayFeedbackRow | 'taken' | undefined> {
    const taken = await withTenantTransaction(this.#db, ctx, async (trx) => {
      const { rows } = await sql<object>`
        UPDATE app.ebay_feedback
           SET reply_text = ${reply.text}, reply_by = ${reply.userId}::uuid,
               reply_at = ${reply.at}, reply_state = 'sending', reply_write_id = NULL
         WHERE workspace_id = ${ctx.workspaceId}::uuid AND id = ${feedbackId}::uuid
           AND rating <> 'withdrawn' AND text_removed_at IS NULL
           AND (reply_state IS NULL OR reply_state = 'failed')
        RETURNING id`.execute(trx);
      return rows.length === 0;
    });
    const row = await this.get(ctx, feedbackId);
    return row !== undefined && taken ? 'taken' : row;
  }

  async get(ctx: TenantContext, feedbackId: string): Promise<EbayFeedbackRow | undefined> {
    const { rows } = await withTenantTransaction(this.#db, ctx, (trx) =>
      sql<FeedbackSqlRow>`
        ${FEEDBACK} WHERE f.workspace_id = ${ctx.workspaceId}::uuid
                      AND f.id = ${feedbackId}::uuid`.execute(trx),
    );
    return rows[0] === undefined ? undefined : feedbackRow(rows[0]);
  }

  /**
   * DEL-4: deletes the comment and our reply of one feedback for good; the rating stays, and no later
   * read brings them back. Undefined: it is not there. `cleared` is false when there were no words.
   */
  async clearText(
    ctx: TenantContext,
    feedbackId: string,
    at: Date,
  ): Promise<{ cleared: boolean; row: EbayFeedbackRow } | undefined> {
    const { rows } = await withTenantTransaction(this.#db, ctx, (trx) =>
      sql<{ cleared: boolean }>`
        SELECT app.ebay_feedback_clear_text(${feedbackId}::uuid, ${at}) AS cleared`.execute(trx),
    );
    const row = await this.get(ctx, feedbackId);
    return row === undefined ? undefined : { cleared: rows[0]?.cleared === true, row };
  }

  async setReplyWrite(ctx: TenantContext, feedbackId: string, writeId: string): Promise<void> {
    await withTenantTransaction(this.#db, ctx, (trx) =>
      sql`UPDATE app.ebay_feedback SET reply_write_id = ${writeId}::uuid
           WHERE workspace_id = ${ctx.workspaceId}::uuid
             AND id = ${feedbackId}::uuid`.execute(trx),
    );
  }

  /** The words a write sends; undefined when the feedback is gone or has another reply now. */
  async replyText(ctx: TenantContext, writeId: string): Promise<string | undefined> {
    const { rows } = await withTenantTransaction(this.#db, ctx, (trx) =>
      sql<{ reply_text: string }>`
        SELECT reply_text FROM app.ebay_feedback
         WHERE workspace_id = ${ctx.workspaceId}::uuid AND reply_write_id = ${writeId}::uuid
           AND reply_state = 'sending'`.execute(trx),
    );
    return rows[0]?.reply_text;
  }

  /** DP-5: eBay has the reply, so its words stay here without the buyer's name or contacts. */
  async keepReplyClean(ctx: TenantContext, writeId: string, clean: string): Promise<void> {
    await withTenantTransaction(this.#db, ctx, (trx) =>
      sql`UPDATE app.ebay_feedback SET reply_text = ${clean}
           WHERE workspace_id = ${ctx.workspaceId}::uuid AND reply_write_id = ${writeId}::uuid
             AND reply_state = 'sending'`.execute(trx),
    );
  }

  /** Told of every settled write: a reply's own write says whether eBay shows it. */
  async settled(ctx: TenantContext, writeId: string): Promise<void> {
    await withTenantTransaction(this.#db, ctx, (trx) =>
      sql`UPDATE app.ebay_feedback f
             SET reply_state = CASE WHEN w.state = 'sent' THEN 'sent' ELSE 'failed' END
            FROM app.outbound_writes w
           WHERE f.workspace_id = ${ctx.workspaceId}::uuid AND f.reply_write_id = ${writeId}::uuid
             AND f.reply_state = 'sending'
             AND w.workspace_id = f.workspace_id AND w.id = f.reply_write_id
             AND w.state IN ('sent', 'failed', 'cancelled')`.execute(trx),
    );
  }

  // ---- The screens (the web app) ---------------------------------------------------------------

  /** CS-3: one page of the last 12 months, newest first, with its size up to `countUpTo`. */
  async list(
    ctx: TenantContext,
    filter: EbayFeedbackFilter,
    since: Date,
    page: { offset: number; limit: number },
    countUpTo: number,
  ): Promise<{ items: EbayFeedbackRow[]; total: number }> {
    const where = sql`
       WHERE f.workspace_id = ${ctx.workspaceId}::uuid AND f.left_at >= ${since}
         AND EXISTS (SELECT 1 FROM app.channel_accounts c
                      WHERE c.workspace_id = f.workspace_id AND c.id = f.channel_account_id
                        AND c.archived_at IS NULL)
         AND (${filter.companyId ?? null}::uuid IS NULL
              OR f.company_id = ${filter.companyId ?? null}::uuid)
         AND (${filter.channelAccountId ?? null}::uuid IS NULL
              OR f.channel_account_id = ${filter.channelAccountId ?? null}::uuid)
         AND (${filter.rating ?? null}::text IS NULL OR f.rating = ${filter.rating ?? null}::text)`;
    return withTenantTransaction(this.#db, ctx, async (trx) => {
      const { rows } = await sql<FeedbackSqlRow>`
        ${FEEDBACK} ${where}
         ORDER BY f.left_at DESC, f.id LIMIT ${page.limit} OFFSET ${page.offset}`.execute(trx);
      const { rows: n } = await sql<{ n: string }>`
        SELECT count(*) AS n
          FROM (SELECT 1 FROM app.ebay_feedback f ${where} LIMIT ${countUpTo}) x`.execute(trx);
      return { items: rows.map(feedbackRow), total: Number(n[0]?.n ?? 0) };
    });
  }

  /** CS-3: eBay's own counts, one row per eBay account in the caller's scope. */
  async counts(
    ctx: TenantContext,
    filter: { companyId?: string | undefined },
  ): Promise<EbayFeedbackCountsRow[]> {
    const { rows } = await withTenantTransaction(this.#db, ctx, (trx) =>
      sql<{
        id: string;
        company_id: string;
        counts: EbayFeedbackPeriods | null;
        read_at: Date | null;
      }>`
        SELECT c.id, c.company_id, a.feedback_counts AS counts, a.feedback_read_at AS read_at
          FROM app.channel_accounts c
          LEFT JOIN app.ebay_accounts a
            ON a.workspace_id = c.workspace_id AND a.channel_account_id = c.id
         WHERE c.workspace_id = ${ctx.workspaceId}::uuid AND c.provider = 'ebay'
           AND c.archived_at IS NULL
           AND (${filter.companyId ?? null}::uuid IS NULL
                OR c.company_id = ${filter.companyId ?? null}::uuid)
         ORDER BY c.display_name, c.id`.execute(trx),
    );
    return rows.map((r) => ({
      channelAccountId: r.id,
      companyId: r.company_id,
      counts: r.counts,
      readAt: r.read_at,
    }));
  }
}

/** CS-3: the write that shows a reply on eBay, by reference: its text is read when it is sent. */
export function ebayFeedbackReplyWrite(
  feedback: Pick<EbayFeedbackRow, 'id' | 'externalId' | 'channelAccountId'>,
  at: Date,
): NewOutboundWrite {
  return {
    channelAccountId: feedback.channelAccountId,
    provider: 'ebay',
    operation: 'ebay.feedback_reply',
    urgent: true,
    idempotencyKey: `ebay.feedback_reply:${feedback.id}:${at.toISOString()}`,
    payload: { external_id: feedback.externalId },
  };
}

/**
 * DP-5: feedback whose buyer a deletion run removed stays, with nobody behind it (CS-3). On an eBay
 * deletion notice or an erasure request its comment and our reply go too, and a reply not sent yet is
 * dropped (ADR-108); when the name only expired, they stay.
 */
export async function forgetEbayFeedback(
  trx: Transaction<MainDb>,
  ctx: TenantContext,
  piiRefs: readonly string[],
  run: { trigger: string; at: Date },
): Promise<void> {
  if (run.trigger === 'ebay_account_deletion' || run.trigger === 'erasure') {
    await sql`SELECT app.ebay_feedback_remove_text(${sql.val(piiRefs)}::uuid[], ${run.at})`.execute(
      trx,
    );
    return;
  }
  await sql`UPDATE app.ebay_feedback SET pii_ref = NULL
             WHERE workspace_id = ${ctx.workspaceId}::uuid
               AND pii_ref = ANY (${sql.val(piiRefs)}::uuid[])`.execute(trx);
}
