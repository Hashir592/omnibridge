import type { TenantContext } from '@omnibridge/core';
import { sql, type Kysely } from 'kysely';
import type { MainDb } from './schema.ts';
import { withTenantTransaction } from './tenant.ts';

/**
 * PRD 7.3 (AMZ-13, EBAY-11, AD-5): deletes everything db-main holds of an account that is to be deleted,
 * but the statutory finance subset, and records the counts for its certificate (DEL-3). Answers the
 * rows deleted per store. What goes and what stays is one rule, app.account_data_purge; each
 * channel's own function checks first that the account is to be deleted. As ob_worker. It is one
 * statement over the account's whole history, so it gets a limit of its own, under the job's 10
 * minutes, instead of a job's usual 60 seconds.
 */
export async function purgeAccountData(
  db: Kysely<MainDb>,
  ctx: TenantContext,
  purge: 'amazon_account_purge' | 'ebay_account_purge' | 'ads_account_purge',
  channelAccountId: string,
  at: Date,
): Promise<Record<string, number>> {
  return withTenantTransaction(db, ctx, async (trx) => {
    const before = await sql<{ limit: string }>`
      SELECT current_setting('statement_timeout') AS limit`.execute(trx);
    const limit = (value: string) =>
      sql`SELECT set_config('statement_timeout', ${value}, true)`.execute(trx);
    await limit('9min');
    // SHP-9: which orders had one buyer is not in the statutory finance subset.
    await sql`UPDATE app.orders SET same_buyer_order_id = NULL
               WHERE workspace_id = ${ctx.workspaceId}::uuid
                 AND channel_account_id = ${channelAccountId}::uuid
                 AND same_buyer_order_id IS NOT NULL`.execute(trx);
    const { rows } = await sql<{ deleted: Record<string, number> }>`
      SELECT app.${sql.raw(purge)}(${channelAccountId}::uuid, ${at}) AS deleted`.execute(trx);
    await limit(before.rows[0]?.limit ?? '60s');
    return rows[0]?.deleted ?? {};
  });
}
