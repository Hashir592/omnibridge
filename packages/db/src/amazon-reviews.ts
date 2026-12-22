import type { TenantContext } from '@omnibridge/core';
import { sql, type Kysely } from 'kysely';
import type { MainDb } from './schema.ts';
import { withTenantTransaction } from './tenant.ts';

export type ReviewRequestResult = 'sent' | 'not_eligible' | 'error';

export interface ReviewRequestAccount {
  channelAccountId: string;
  companyId: string;
  enabled: boolean;
  excludedSkus: string[];
  counts: { sent: number; notEligible: number; error: number };
}

export interface ReviewCandidate {
  orderId: string;
  orderRef: string;
}

/**
 * CS-5: the orders to ask about. Today is from 5 days after the earliest promised delivery day to
 * 30 days after the latest; the order went out and was not cancelled or fully refunded; none of its
 * SKUs is left out; the account's switch is on; and nothing was ever sent for it. Both the search
 * and the claim use it, so an order that changed in between is not asked about.
 */
const candidates = (ctx: TenantContext, channelAccountId: string, today: string) => sql`
    FROM app.orders o
    JOIN app.amazon_review_settings r
      ON r.workspace_id = o.workspace_id AND r.channel_account_id = o.channel_account_id
     AND r.enabled
    LEFT JOIN app.amazon_solicitations s
      ON s.workspace_id = o.workspace_id AND s.order_id = o.id
   WHERE o.workspace_id = ${ctx.workspaceId}::uuid
     AND o.channel_account_id = ${channelAccountId}::uuid
     AND o.status IN ('dispatched', 'delivered', 'partly_refunded')
     AND ${today}::date >= (o.deliver_from AT TIME ZONE 'Europe/London')::date + 5
     AND ${today}::date <= (o.deliver_by AT TIME ZONE 'Europe/London')::date + 30
     AND s.requested_at IS NULL
     AND NOT EXISTS (SELECT 1 FROM app.order_lines l
                      WHERE l.workspace_id = o.workspace_id AND l.order_id = o.id
                        AND l.removed_at IS NULL AND l.external_sku = ANY (r.excluded_skus))`;

/** Amazon review requests: the switch, the candidates and one result per order (CS-5). */
export class AmazonReviewRepository {
  readonly #db: Kysely<MainDb>;

  constructor(db: Kysely<MainDb>) {
    this.#db = db;
  }

  /** The next order not yet looked at today, those never looked at first. */
  async next(
    ctx: TenantContext,
    channelAccountId: string,
    today: string,
  ): Promise<ReviewCandidate | undefined> {
    const { rows } = await withTenantTransaction(this.#db, ctx, (trx) =>
      sql<{ id: string; ref: string }>`
        SELECT o.id, o.external_order_id AS ref ${candidates(ctx, channelAccountId, today)}
           AND (s.checked_at IS NULL
                OR (s.checked_at AT TIME ZONE 'Europe/London')::date < ${today}::date)
         ORDER BY s.checked_at NULLS FIRST, o.placed_at, o.id
         LIMIT 1`.execute(trx),
    );
    const r = rows[0];
    return r === undefined ? undefined : { orderId: r.id, orderRef: r.ref };
  }

  /** What was learnt without asking the buyer: the order is looked at again tomorrow. */
  async looked(
    ctx: TenantContext,
    channelAccountId: string,
    orderId: string,
    state: 'not_eligible' | 'error',
    at: Date,
  ): Promise<void> {
    await withTenantTransaction(this.#db, ctx, (trx) =>
      sql`INSERT INTO app.amazon_solicitations AS s
            (workspace_id, order_id, channel_account_id, company_id, state, checked_at)
          SELECT o.workspace_id, o.id, o.channel_account_id, o.company_id, ${state}, ${at}
            FROM app.orders o
           WHERE o.workspace_id = ${ctx.workspaceId}::uuid AND o.id = ${orderId}::uuid
             AND o.channel_account_id = ${channelAccountId}::uuid
          ON CONFLICT (workspace_id, order_id) DO UPDATE
             SET state = EXCLUDED.state, checked_at = EXCLUDED.checked_at
           WHERE s.requested_at IS NULL`.execute(trx),
    );
  }

  /**
   * CS-5, one per order, ever: marks the order as asked, before the request is sent. False when it
   * already was, or is no candidate any more. It reads as an error until `sent`, so a lost answer
   * or a crash leaves an order that is never asked about again.
   */
  async claim(
    ctx: TenantContext,
    channelAccountId: string,
    orderId: string,
    today: string,
    at: Date,
  ): Promise<boolean> {
    const { rows } = await withTenantTransaction(this.#db, ctx, (trx) =>
      sql<object>`
        INSERT INTO app.amazon_solicitations AS t
          (workspace_id, order_id, channel_account_id, company_id, state, checked_at, requested_at)
        SELECT o.workspace_id, o.id, o.channel_account_id, o.company_id, 'error',
               ${at}::timestamptz, ${at}::timestamptz
          ${candidates(ctx, channelAccountId, today)} AND o.id = ${orderId}::uuid
        ON CONFLICT (workspace_id, order_id) DO UPDATE
           SET state = EXCLUDED.state, checked_at = EXCLUDED.checked_at,
               requested_at = EXCLUDED.requested_at
         WHERE t.requested_at IS NULL
        RETURNING 1`.execute(trx),
    );
    return rows.length > 0;
  }

  /** Amazon refused the claimed request, so nothing went out: the order may be asked about again. */
  async refused(ctx: TenantContext, orderId: string, at: Date): Promise<void> {
    await withTenantTransaction(this.#db, ctx, (trx) =>
      sql`UPDATE app.amazon_solicitations SET requested_at = NULL, checked_at = ${at}
           WHERE workspace_id = ${ctx.workspaceId}::uuid AND order_id = ${orderId}::uuid
             AND state = 'error'`.execute(trx),
    );
  }

  async sent(ctx: TenantContext, orderId: string, at: Date): Promise<void> {
    await withTenantTransaction(this.#db, ctx, (trx) =>
      sql`UPDATE app.amazon_solicitations SET state = 'sent', checked_at = ${at}
           WHERE workspace_id = ${ctx.workspaceId}::uuid AND order_id = ${orderId}::uuid
             AND requested_at IS NOT NULL`.execute(trx),
    );
  }

  /** Every connected Amazon account the caller may see, with its switch and its last 30 days. */
  async accounts(
    ctx: TenantContext,
    filter: { companyId?: string | undefined; channelAccountId?: string | undefined },
    since: Date,
  ): Promise<ReviewRequestAccount[]> {
    const { rows } = await withTenantTransaction(this.#db, ctx, (trx) =>
      sql<{
        channel_account_id: string;
        company_id: string;
        enabled: boolean | null;
        excluded_skus: string[] | null;
        sent: string;
        not_eligible: string;
        error: string;
      }>`
        SELECT a.channel_account_id, a.company_id, r.enabled, r.excluded_skus, n.*
          FROM app.amazon_accounts a
          JOIN app.channel_accounts c
            ON c.workspace_id = a.workspace_id AND c.id = a.channel_account_id
          LEFT JOIN app.amazon_review_settings r
            ON r.workspace_id = a.workspace_id AND r.channel_account_id = a.channel_account_id
         CROSS JOIN LATERAL (
            SELECT count(*) FILTER (WHERE s.state = 'sent') AS sent,
                   count(*) FILTER (WHERE s.state = 'not_eligible') AS not_eligible,
                   count(*) FILTER (WHERE s.state = 'error') AS error
              FROM app.amazon_solicitations s
             WHERE s.workspace_id = a.workspace_id
               AND s.channel_account_id = a.channel_account_id AND s.checked_at >= ${since}) n
         WHERE a.workspace_id = ${ctx.workspaceId}::uuid AND a.deleted_at IS NULL
           AND c.archived_at IS NULL
           AND (${filter.companyId ?? null}::uuid IS NULL
                OR a.company_id = ${filter.companyId ?? null}::uuid)
           AND (${filter.channelAccountId ?? null}::uuid IS NULL
                OR a.channel_account_id = ${filter.channelAccountId ?? null}::uuid)
         ORDER BY c.display_name, a.channel_account_id`.execute(trx),
    );
    return rows.map((r) => ({
      channelAccountId: r.channel_account_id,
      companyId: r.company_id,
      enabled: r.enabled ?? false,
      excludedSkus: r.excluded_skus ?? [],
      counts: {
        sent: Number(r.sent),
        notEligible: Number(r.not_eligible),
        error: Number(r.error),
      },
    }));
  }

  /** The newest results, for the accounts `accounts` shows. */
  async recent(
    ctx: TenantContext,
    filter: { companyId?: string | undefined },
    limit: number,
  ): Promise<
    {
      channelAccountId: string;
      orderId: string;
      orderRef: string;
      result: ReviewRequestResult;
      at: Date;
    }[]
  > {
    const { rows } = await withTenantTransaction(this.#db, ctx, (trx) =>
      sql<{
        channel_account_id: string;
        order_id: string;
        ref: string;
        state: ReviewRequestResult;
        checked_at: Date;
      }>`
        SELECT s.channel_account_id, s.order_id, o.external_order_id AS ref, s.state, s.checked_at
          FROM app.amazon_solicitations s
          JOIN app.orders o ON o.workspace_id = s.workspace_id AND o.id = s.order_id
          JOIN app.channel_accounts c
            ON c.workspace_id = s.workspace_id AND c.id = s.channel_account_id
         WHERE s.workspace_id = ${ctx.workspaceId}::uuid AND c.archived_at IS NULL
           AND (${filter.companyId ?? null}::uuid IS NULL
                OR s.company_id = ${filter.companyId ?? null}::uuid)
         ORDER BY s.checked_at DESC, s.order_id
         LIMIT ${limit}`.execute(trx),
    );
    return rows.map((r) => ({
      channelAccountId: r.channel_account_id,
      orderId: r.order_id,
      orderRef: r.ref,
      result: r.state,
      at: r.checked_at,
    }));
  }

  async put(
    ctx: TenantContext,
    account: { channelAccountId: string; companyId: string },
    settings: { enabled: boolean; excludedSkus: readonly string[] },
    at: Date,
  ): Promise<void> {
    await withTenantTransaction(this.#db, ctx, (trx) =>
      sql`INSERT INTO app.amazon_review_settings
            (workspace_id, channel_account_id, company_id, enabled, excluded_skus, updated_at)
          VALUES (${ctx.workspaceId}::uuid, ${account.channelAccountId}::uuid,
                  ${account.companyId}::uuid, ${settings.enabled},
                  ${sql.val([...settings.excludedSkus])}::text[], ${at})
          ON CONFLICT (workspace_id, channel_account_id) DO UPDATE
             SET enabled = EXCLUDED.enabled, excluded_skus = EXCLUDED.excluded_skus,
                 updated_at = EXCLUDED.updated_at`.execute(trx),
    );
  }
}
