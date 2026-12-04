import { providerDay, type Notifier, type TenantContext } from '@omnibridge/core';
import { sql, type Kysely, type RawBuilder } from 'kysely';
import type { MainDb } from './schema.ts';
import { withTenantTransaction } from './tenant.ts';

/** EBAY-9: eBay allows 250 revisions per listing per day; we alert at 200 and hold at 240. */
export const EBAY_REVISIONS = { alert: 200, hold: 240, limit: 250 } as const;

/** eBay's day ends at midnight US Pacific (EBAY-8, EBAY-9). */
const EBAY_ZONE = 'America/Los_Angeles';

/** One eBay listing (item ID) of an account, with every row that stands for it. */
interface ListingGroup {
  channelAccountId: string;
  /** The listing's rows in id order: its variations, or the one row of a single-SKU listing. */
  ids: string[];
  revisions: number;
  held: boolean;
  resetAt: Date;
}

/**
 * EBAY-9, RL-2, AT-7: the revision counter of every eBay listing a stock write carries, counted
 * before the write is sent, in the caller's transaction (the send's own start). eBay counts 250 a
 * day per listing (item ID), so every row of the account with the same `external_id` (each
 * variation) shares one count, kept on each row (F-M15-end-01). A listing that already took 240
 * revisions today holds the whole write until eBay's reset, with one notice; the first write
 * after the reset clears the hold and the notice.
 */
export class EbayRevisionGuard {
  readonly #db: Kysely<MainDb>;
  readonly #notifier: Pick<Notifier, 'raise' | 'resolve'>;

  constructor(db: Kysely<MainDb>, options: { notifier: Pick<Notifier, 'raise' | 'resolve'> }) {
    this.#db = db;
    this.#notifier = options.notifier;
  }

  /**
   * F-M15-end-02: the time a hold on any of the write's listings ends, if it has not yet; read
   * before the governor, so a held write reserves nothing from eBay's budget.
   */
  async heldUntil(ctx: TenantContext, writeId: string, at: Date): Promise<Date | undefined> {
    return withTenantTransaction(this.#db, ctx, async (trx) => {
      const { rows } = await sql<{ until: Date | null }>`
        SELECT max(l.revision_hold_until) AS until
          FROM app.listing_writes lw
          JOIN app.listings l ON l.workspace_id = lw.workspace_id AND l.id = lw.listing_id
         WHERE lw.workspace_id = ${ctx.workspaceId}::uuid
           AND lw.outbound_write_id = ${writeId}::uuid AND l.provider = 'ebay'
           AND l.revision_hold_until > ${at}`.execute(trx);
      return rows[0]?.until ?? undefined;
    });
  }

  async admit(
    ctx: TenantContext,
    writeId: string,
    at: Date,
  ): Promise<{ ok: true } | { ok: false; until: Date }> {
    return withTenantTransaction(this.#db, ctx, async (trx) => {
      const day = providerDay('ebay', at);
      // Every row of each listing the write touches, locked in id order.
      const { rows } = await sql<{
        id: string;
        channel_account_id: string;
        external_id: string;
        revisions: number;
        held: boolean;
        reset_at: Date;
      }>`
        SELECT l.id, l.channel_account_id, l.external_id,
               (CASE WHEN l.revision_day = ${day}::date THEN l.revisions_today ELSE 0 END)::int
                 AS revisions,
               l.revision_hold_until IS NOT NULL AS held,
               ((${day}::date + 1)::timestamp AT TIME ZONE ${EBAY_ZONE}) AS reset_at
          FROM app.listings l
         WHERE l.workspace_id = ${ctx.workspaceId}::uuid AND l.provider = 'ebay'
           AND (l.channel_account_id, l.external_id) IN (
                 SELECT w.channel_account_id, w.external_id
                   FROM app.listing_writes lw
                   JOIN app.listings w ON w.workspace_id = lw.workspace_id AND w.id = lw.listing_id
                  WHERE lw.workspace_id = ${ctx.workspaceId}::uuid
                    AND lw.outbound_write_id = ${writeId}::uuid AND w.provider = 'ebay')
         ORDER BY l.id
         FOR NO KEY UPDATE OF l`.execute(trx);
      const groups = new Map<string, ListingGroup>();
      for (const r of rows) {
        const key = `${r.channel_account_id}:${r.external_id}`;
        const g = groups.get(key);
        if (g === undefined) {
          groups.set(key, {
            channelAccountId: r.channel_account_id,
            ids: [r.id],
            revisions: r.revisions,
            held: r.held,
            resetAt: r.reset_at,
          });
        } else {
          g.ids.push(r.id);
          g.revisions = Math.max(g.revisions, r.revisions);
          g.held ||= r.held;
        }
      }
      const listings = [...groups.values()];
      const record = (g: ListingGroup) => ({ kind: 'listing', id: g.ids[0] ?? '' });
      const setRows = (g: ListingGroup, set: RawBuilder<unknown>) =>
        sql`UPDATE app.listings SET ${set}, updated_at = ${at}
             WHERE workspace_id = ${ctx.workspaceId}::uuid
               AND id = ANY(${g.ids}::uuid[])`.execute(trx);
      // A hold from an earlier day is over: eBay has reset.
      for (const g of listings) {
        if (g.held && g.revisions < EBAY_REVISIONS.hold) {
          await setRows(g, sql`revision_hold_until = NULL`);
          for (const id of g.ids) {
            await this.#notifier.resolve(ctx, 'ebay.revision_hold', { kind: 'listing', id });
          }
          g.held = false;
        }
      }
      const full = listings.filter((g) => g.revisions >= EBAY_REVISIONS.hold);
      if (full.length > 0) {
        const until = full[0]?.resetAt ?? at;
        for (const g of full) {
          // The hold sits on every row of the listing: the stock view reads it per row.
          await setRows(g, sql`revision_hold_until = ${g.resetAt}`);
          if (g.held) continue;
          await this.#notifier.raise(ctx, {
            type: 'ebay.revision_hold',
            record: record(g),
            channelAccountId: g.channelAccountId,
          });
        }
        return { ok: false, until };
      }
      // One revision per listing the write carries, however many of its variations it sets.
      for (const g of listings) {
        const n = g.revisions + 1;
        await setRows(g, sql`revision_day = ${day}::date, revisions_today = ${n}`);
        if (n === EBAY_REVISIONS.alert) {
          await this.#notifier.raise(ctx, {
            type: 'ebay.revisions_high',
            record: record(g),
            channelAccountId: g.channelAccountId,
          });
        }
      }
      return { ok: true };
    });
  }
}
