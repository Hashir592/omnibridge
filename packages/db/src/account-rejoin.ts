import type { TenantContext } from '@omnibridge/core';
import { sql, type Kysely, type RawBuilder } from 'kysely';
import type { MainDb } from './schema.ts';
import { withStatementLimit } from './tenant.ts';

/**
 * T-2106 (AMZ-13, EBAY-11): the deleted accounts of the same company and channel as `account`. A
 * deletion keeps their orders and money by law; the account they are under is no longer anyone's.
 * Not `purged`: the deletion has begun (on eBay, a termination covers the account) and not ended.
 */
export const deletedTwins = (
  ctx: TenantContext,
  channelAccountId: string,
): RawBuilder<{ id: string; purged: boolean }> => sql`
  SELECT o.id, d.channel_account_id IS NOT NULL AS purged
    FROM app.channel_accounts c
    JOIN app.channel_accounts o
      ON o.workspace_id = c.workspace_id AND o.company_id = c.company_id
     AND o.provider = c.provider AND o.id <> c.id
    LEFT JOIN app.account_deletions d
      ON d.workspace_id = o.workspace_id AND d.channel_account_id = o.id
    LEFT JOIN app.amazon_accounts a
      ON a.workspace_id = o.workspace_id AND a.channel_account_id = o.id
   WHERE c.workspace_id = ${ctx.workspaceId}::uuid AND c.id = ${channelAccountId}::uuid
     AND c.archived_at IS NULL
     AND (a.deleted_at IS NOT NULL
          OR (o.archived_at IS NOT NULL
              AND (d.channel_account_id IS NOT NULL
                   OR (o.provider = 'ebay' AND o.created_at <= app.ebay_termination_started()))))`;

/**
 * A seller whose account was deleted connects again as a new account, and is read 90 days back. An
 * order number that a deleted account has too proves it is the same seller: app.account_rejoin moves
 * the kept records to the new account, in this transaction, before anything of it is stored twice.
 * Without such a number nothing is guessed.
 */
export async function rejoinDeletedAccounts(
  trx: Kysely<MainDb>,
  ctx: TenantContext,
  channelAccountId: string,
  orderRefs: readonly string[],
): Promise<{ from: string; moved: Record<string, number> }[]> {
  const { rows } = await sql<{ id: string; purged: boolean }>`
    SELECT t.id, t.purged FROM (${deletedTwins(ctx, channelAccountId)}) t
     CROSS JOIN LATERAL (
       SELECT 1 FROM app.orders k
        WHERE k.workspace_id = ${ctx.workspaceId}::uuid AND k.channel_account_id = t.id
          AND k.external_order_id = ANY (${sql.val(orderRefs)}::text[]) LIMIT 1) k
     ORDER BY t.id`.execute(trx);
  const done: { from: string; moved: Record<string, number> }[] = [];
  for (const { id, purged } of rows) {
    // Its deletion has begun and not ended. Moved now, the rest of its data would be missed; stored
    // now, the order would be there twice for good. The poll comes back.
    if (!purged) throw new Error('the seller’s old account is still being deleted');
    // Every record of the account at once, so it gets the limit that its deletion had.
    const { rows: result } = await withStatementLimit(trx, '9min', () =>
      sql<{ moved: Record<string, number> | null }>`
        SELECT app.account_rejoin(${id}::uuid, ${channelAccountId}::uuid,
                                  ${sql.val(orderRefs)}::text[]) AS moved`.execute(trx),
    );
    const moved = result[0]?.moved;
    if (moved != null) done.push({ from: id, moved });
  }
  return done;
}
