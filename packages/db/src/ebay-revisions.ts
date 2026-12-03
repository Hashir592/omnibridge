import { providerDay, type Notifier, type TenantContext } from '@omnibridge/core';
import { sql, type Kysely } from 'kysely';
import type { MainDb } from './schema.ts';
import { withTenantTransaction } from './tenant.ts';

/** EBAY-9: eBay allows 250 revisions per listing per day; we alert at 200 and hold at 240. */
export const EBAY_REVISIONS = { alert: 200, hold: 240, limit: 250 } as const;

/** eBay's day ends at midnight US Pacific (EBAY-8, EBAY-9). */
const EBAY_ZONE = 'America/Los_Angeles';

/**
 * EBAY-9, RL-2, AT-7: the revision counter of every eBay listing a stock write carries, counted
 * before the write is sent, in the caller's transaction (the send's own start). A listing that
 * already took 240 revisions today holds the whole write until eBay's reset, with one notice;
 * the first write after the reset clears the hold and the notice.
 */
export class EbayRevisionGuard {
  readonly #db: Kysely<MainDb>;
  readonly #notifier: Pick<Notifier, 'raise' | 'resolve'>;

  constructor(db: Kysely<MainDb>, options: { notifier: Pick<Notifier, 'raise' | 'resolve'> }) {
    this.#db = db;
    this.#notifier = options.notifier;
  }

  async admit(
    ctx: TenantContext,
    writeId: string,
    at: Date,
  ): Promise<{ ok: true } | { ok: false; until: Date }> {
    return withTenantTransaction(this.#db, ctx, async (trx) => {
      const day = providerDay('ebay', at);
      const { rows } = await sql<{
        id: string;
        channel_account_id: string;
        revisions: number;
        held: boolean;
        reset_at: Date;
      }>`
        SELECT l.id, l.channel_account_id,
               (CASE WHEN l.revision_day = ${day}::date THEN l.revisions_today ELSE 0 END)::int
                 AS revisions,
               l.revision_hold_until IS NOT NULL AS held,
               ((${day}::date + 1)::timestamp AT TIME ZONE ${EBAY_ZONE}) AS reset_at
          FROM app.listing_writes lw
          JOIN app.listings l ON l.workspace_id = lw.workspace_id AND l.id = lw.listing_id
         WHERE lw.workspace_id = ${ctx.workspaceId}::uuid
           AND lw.outbound_write_id = ${writeId}::uuid AND l.provider = 'ebay'
         ORDER BY l.id
         FOR NO KEY UPDATE OF l`.execute(trx);
      const record = (id: string) => ({ kind: 'listing', id });
      // A hold from an earlier day is over: eBay has reset.
      for (const r of rows) {
        if (r.held && r.revisions < EBAY_REVISIONS.hold) {
          await sql`UPDATE app.listings SET revision_hold_until = NULL, updated_at = ${at}
                     WHERE workspace_id = ${ctx.workspaceId}::uuid AND id = ${r.id}::uuid`.execute(
            trx,
          );
          await this.#notifier.resolve(ctx, 'ebay.revision_hold', record(r.id));
        }
      }
      const full = rows.filter((r) => r.revisions >= EBAY_REVISIONS.hold);
      if (full.length > 0) {
        const until = full[0]?.reset_at ?? at;
        for (const r of full) {
          if (r.held) continue;
          await sql`UPDATE app.listings SET revision_hold_until = ${r.reset_at}, updated_at = ${at}
                     WHERE workspace_id = ${ctx.workspaceId}::uuid AND id = ${r.id}::uuid`.execute(
            trx,
          );
          await this.#notifier.raise(ctx, {
            type: 'ebay.revision_hold',
            record: record(r.id),
            channelAccountId: r.channel_account_id,
          });
        }
        return { ok: false, until };
      }
      for (const r of rows) {
        const n = r.revisions + 1;
        await sql`UPDATE app.listings SET revision_day = ${day}::date, revisions_today = ${n},
                         updated_at = ${at}
                   WHERE workspace_id = ${ctx.workspaceId}::uuid AND id = ${r.id}::uuid`.execute(
          trx,
        );
        if (n === EBAY_REVISIONS.alert) {
          await this.#notifier.raise(ctx, {
            type: 'ebay.revisions_high',
            record: record(r.id),
            channelAccountId: r.channel_account_id,
          });
        }
      }
      return { ok: true };
    });
  }
}
