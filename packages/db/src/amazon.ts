import type { ProviderMode, TenantContext } from '@omnibridge/core';
import { sql, type Kysely, type Transaction } from 'kysely';
import { pgCode } from './errors.ts';
import { purgeAccountData } from './account-purge.ts';
import type { MainDb } from './schema.ts';
import { withTenantTransaction } from './tenant.ts';

/**
 * ADS-2: a picked Ads profile without a seller account gets the one of its company with its seller
 * ID, once a call has proved that account. Whichever of the two was connected first, a payout's
 * advert charges and the reports are then known to be the same money (ADR-116 11).
 */
export async function linkAdsProfiles(
  trx: Transaction<MainDb>,
  ctx: Pick<TenantContext, 'workspaceId'>,
): Promise<void> {
  await sql`
    UPDATE app.ads_profiles p SET amazon_account_id = s.channel_account_id
      FROM app.amazon_accounts s
     WHERE p.workspace_id = ${ctx.workspaceId}::uuid AND p.picked AND p.amazon_account_id IS NULL
       AND s.workspace_id = p.workspace_id AND s.company_id = p.company_id
       AND s.selling_partner_id = p.seller_id AND s.uk_confirmed_at IS NOT NULL`.execute(trx);
}

/**
 * AMZ-7: this seller account is connected to OmniBridge already. It carries nothing about where:
 * the caller may be another workspace.
 */
export class SellerAlreadyConnected extends Error {
  constructor() {
    super('This Amazon seller account is already connected');
    this.name = 'SellerAlreadyConnected';
  }
}

export interface AmazonAccount {
  channelAccountId: string;
  companyId: string;
  /** Null once the account's data is deleted, or the first call showed it was not this seller's. */
  sellingPartnerId: string | null;
  authorisedAt: Date;
  /** When the first call proved the present token; null until then, and nothing syncs. */
  checkedAt: Date | null;
  ukConfirmedAt: Date | null;
  /** AMZ-8: until when the refresh token before this one is kept, inactive. */
  previousTokenUntil: Date | null;
  deletion: { cause: 'revoked' | 'disconnected'; startedAt: Date; deletedAt: Date | null } | null;
}

/** What the hourly watch reads of each Amazon account of a workspace (AMZ-11 to AMZ-13). */
export interface AmazonWatchedAccount {
  channelAccountId: string;
  companyId: string;
  displayName: string;
  authorisedAt: Date;
  /** Null until the first call proved the present token: nothing is read before that (AMZ-6). */
  checkedAt: Date | null;
  /** AMZ-12: when the account was marked Needs re-authorisation; null while it works. */
  needsReauthAt: Date | null;
  lastSuccessAt: Date | null;
  deletion: AmazonAccount['deletion'];
  /** The last warning day sent of the running clock (1, 5 or 9), if any. */
  deletionWarned: number | null;
  /** CS-5: an admin turned review requests on. */
  reviewRequests: boolean;
}

/** app.amazon_accounts (T-1801): what Amazon needs beyond a channel account (ADR-104 2 and 6). */
export class AmazonAccountRepository {
  readonly #db: Kysely<MainDb>;
  readonly #environment: ProviderMode;

  constructor(db: Kysely<MainDb>, options: { environment?: ProviderMode } = {}) {
    this.#db = db;
    this.#environment = options.environment ?? 'mock';
  }

  /** AMZ-2: sellers authorised across every workspace, as a number only. */
  async authorisationsUsed(ctx: TenantContext): Promise<number> {
    const { rows } = await withTenantTransaction(this.#db, ctx, (trx) =>
      sql<{ used: string }>`SELECT app.amazon_authorisations() AS used`.execute(trx),
    );
    return Number(rows[0]?.used ?? 0);
  }

  /** The account under the caller's company scope; undefined when it was never authorised. */
  async get(
    ctx: TenantContext,
    channelAccountId: string,
    now: Date,
  ): Promise<AmazonAccount | undefined> {
    const { rows } = await withTenantTransaction(this.#db, ctx, (trx) =>
      sql<{
        company_id: string;
        selling_partner_id: string | null;
        authorised_at: Date;
        checked_at: Date | null;
        uk_confirmed_at: Date | null;
        previous_until: Date | null;
        deletion_cause: 'revoked' | 'disconnected' | null;
        deletion_started_at: Date | null;
        deleted_at: Date | null;
      }>`
        SELECT a.company_id, a.selling_partner_id, a.authorised_at, a.checked_at,
               a.uk_confirmed_at, a.deletion_cause, a.deletion_started_at, a.deleted_at,
               (SELECT max(c.delete_after) FROM app.credentials c
                 WHERE c.workspace_id = a.workspace_id
                   AND c.channel_account_id = a.channel_account_id
                   AND c.kind = 'amazon.refresh_token' AND NOT c.is_active
                   AND c.environment = ${this.#environment}
                   AND c.delete_after > ${now}) AS previous_until
          FROM app.amazon_accounts a
         WHERE a.workspace_id = ${ctx.workspaceId}::uuid
           AND a.channel_account_id = ${channelAccountId}::uuid`.execute(trx),
    );
    const r = rows[0];
    if (r === undefined) return undefined;
    return {
      channelAccountId,
      companyId: r.company_id,
      sellingPartnerId: r.selling_partner_id,
      authorisedAt: r.authorised_at,
      checkedAt: r.checked_at,
      ukConfirmedAt: r.uk_confirmed_at,
      previousTokenUntil: r.previous_until,
      deletion:
        r.deletion_cause === null || r.deletion_started_at === null
          ? null
          : { cause: r.deletion_cause, startedAt: r.deletion_started_at, deletedAt: r.deleted_at },
    };
  }

  /**
   * The seller authorised: a new account's first time, or the same seller again (AMZ-8), which also
   * stops a running deletion (AMZ-13). Nothing syncs until the first call has proved the new token
   * (`checked_at`). Answers `mismatch` and changes nothing when another seller signed in. Throws
   * SellerAlreadyConnected when the seller has an account already, here or elsewhere (AMZ-7); the
   * caller's transaction is over then, so nothing it wrote stays.
   */
  async authorise(
    ctx: TenantContext,
    input: { channelAccountId: string; companyId: string; sellingPartnerId: string },
    at: Date,
  ): Promise<'authorised' | 'mismatch'> {
    try {
      const { rows } = await withTenantTransaction(this.#db, ctx, (trx) =>
        sql<object>`
          INSERT INTO app.amazon_accounts AS a
            (workspace_id, channel_account_id, company_id, selling_partner_id, authorised_at,
             created_at)
          VALUES (${ctx.workspaceId}::uuid, ${input.channelAccountId}::uuid,
                  ${input.companyId}::uuid, ${input.sellingPartnerId}, ${at}, ${at})
          ON CONFLICT (workspace_id, channel_account_id) DO UPDATE
             SET selling_partner_id = EXCLUDED.selling_partner_id,
                 authorised_at = EXCLUDED.authorised_at, checked_at = NULL,
                 deletion_cause = NULL, deletion_started_at = NULL, deletion_warned = NULL
           WHERE a.deleted_at IS NULL
             AND coalesce(a.selling_partner_id, EXCLUDED.selling_partner_id)
                 = EXCLUDED.selling_partner_id
          RETURNING 1`.execute(trx),
      );
      return rows.length === 0 ? 'mismatch' : 'authorised';
    } catch (err) {
      if (pgCode(err) === '23505') throw new SellerAlreadyConnected();
      throw err;
    }
  }

  /**
   * AMZ-6 (6): the first call proved the token: the UK marketplace is there, the seller is right.
   * Only the authorisation that call checked is confirmed: false when the seller authorised again
   * meanwhile (that one has its own first call), or the account's data is gone.
   */
  async confirm(
    ctx: TenantContext,
    channelAccountId: string,
    at: Date,
    authorisedAt: Date,
  ): Promise<boolean> {
    return withTenantTransaction(this.#db, ctx, async (trx) => {
      const { rows } = await sql<object>`UPDATE app.amazon_accounts
             SET checked_at = ${at}, uk_confirmed_at = coalesce(uk_confirmed_at, ${at})
           WHERE workspace_id = ${ctx.workspaceId}::uuid
             AND channel_account_id = ${channelAccountId}::uuid
             AND authorised_at = ${authorisedAt}
             AND checked_at IS NULL
             AND deleted_at IS NULL
             AND selling_partner_id IS NOT NULL
         RETURNING 1`.execute(trx);
      if (rows.length === 0) return false;
      await linkAdsProfiles(trx, ctx);
      return true;
    });
  }

  /**
   * AMZ-7: the token is not the seller's whose ID came back with it. An account that was never
   * confirmed gives the ID up, so a made-up return cannot keep the real seller out. Like
   * `confirm`, only for the authorisation that was checked: false when a newer one came meanwhile.
   */
  async refuseSeller(
    ctx: TenantContext,
    channelAccountId: string,
    authorisedAt: Date,
  ): Promise<boolean> {
    const { rows } = await withTenantTransaction(this.#db, ctx, (trx) =>
      sql<object>`UPDATE app.amazon_accounts
             SET checked_at = NULL,
                 selling_partner_id =
                   CASE WHEN uk_confirmed_at IS NULL THEN NULL ELSE selling_partner_id END
           WHERE workspace_id = ${ctx.workspaceId}::uuid
             AND channel_account_id = ${channelAccountId}::uuid
             AND authorised_at = ${authorisedAt}
         RETURNING 1`.execute(trx),
    );
    return rows.length > 0;
  }

  /**
   * AMZ-7: the first call did not confirm this authorisation. An account that no call has ever
   * confirmed gives its seller ID up, and with it its place among the 25 (AMZ-2). False, and
   * nothing changes, for an account confirmed before or when a newer authorisation came meanwhile.
   */
  async releaseUnconfirmed(
    ctx: TenantContext,
    channelAccountId: string,
    authorisedAt: Date,
  ): Promise<boolean> {
    const { rows } = await withTenantTransaction(this.#db, ctx, (trx) =>
      sql<object>`UPDATE app.amazon_accounts SET selling_partner_id = NULL
           WHERE workspace_id = ${ctx.workspaceId}::uuid
             AND channel_account_id = ${channelAccountId}::uuid
             AND authorised_at = ${authorisedAt}
             AND checked_at IS NULL AND uk_confirmed_at IS NULL
         RETURNING 1`.execute(trx),
    );
    return rows.length > 0;
  }

  /**
   * AMZ-13 (ADR-104 6): starts the account's 10-day clock, revoked or disconnected. A running or
   * finished clock is kept as it is, so day 10 never moves later. An account that no call has ever
   * confirmed gives its seller ID up at once, and its place among the 25 (AMZ-7, AMZ-2); a confirmed
   * one keeps it, so its seller can come back. False when nothing started.
   */
  async startDeletion(
    ctx: TenantContext,
    channelAccountId: string,
    cause: 'revoked' | 'disconnected',
    at: Date,
  ): Promise<boolean> {
    const { rows } = await withTenantTransaction(this.#db, ctx, (trx) =>
      sql<object>`UPDATE app.amazon_accounts
             SET deletion_cause = ${cause}, deletion_started_at = ${at}, deletion_warned = NULL,
                 selling_partner_id =
                   CASE WHEN uk_confirmed_at IS NULL THEN NULL ELSE selling_partner_id END
           WHERE workspace_id = ${ctx.workspaceId}::uuid
             AND channel_account_id = ${channelAccountId}::uuid
             AND deletion_started_at IS NULL
         RETURNING 1`.execute(trx),
    );
    return rows.length > 0;
  }

  /**
   * Every Amazon account of the workspace whose data is still held, for the hourly watch. Of an
   * archived workspace (PLAT-2) only those with a clock: the others are not read any more.
   */
  async watched(ctx: TenantContext): Promise<AmazonWatchedAccount[]> {
    const { rows } = await withTenantTransaction(this.#db, ctx, (trx) =>
      sql<{
        channel_account_id: string;
        company_id: string;
        display_name: string;
        authorised_at: Date;
        checked_at: Date | null;
        needs_reauth_at: Date | null;
        last_success_at: Date | null;
        deletion_cause: 'revoked' | 'disconnected' | null;
        deletion_started_at: Date | null;
        deletion_warned: string | null;
        review_requests: boolean;
      }>`
        SELECT a.channel_account_id, a.company_id, c.display_name, a.authorised_at,
               a.checked_at, c.needs_reauth_at, c.last_success_at, a.deletion_cause, a.deletion_started_at,
               a.deletion_warned, coalesce(r.enabled, false) AS review_requests
          FROM app.amazon_accounts a
          JOIN app.channel_accounts c
            ON c.workspace_id = a.workspace_id AND c.id = a.channel_account_id
          LEFT JOIN app.amazon_review_settings r
            ON r.workspace_id = a.workspace_id AND r.channel_account_id = a.channel_account_id
         WHERE a.workspace_id = ${ctx.workspaceId}::uuid
           AND a.deleted_at IS NULL
           AND (a.deletion_started_at IS NOT NULL OR EXISTS (
                 SELECT 1 FROM app.workspaces w
                  WHERE w.id = a.workspace_id AND w.status <> 'archived'))
         ORDER BY a.channel_account_id`.execute(trx),
    );
    return rows.map((r) => ({
      channelAccountId: r.channel_account_id,
      companyId: r.company_id,
      displayName: r.display_name,
      authorisedAt: r.authorised_at,
      checkedAt: r.checked_at,
      needsReauthAt: r.needs_reauth_at,
      lastSuccessAt: r.last_success_at,
      deletion:
        r.deletion_cause === null || r.deletion_started_at === null
          ? null
          : { cause: r.deletion_cause, startedAt: r.deletion_started_at, deletedAt: null },
      deletionWarned: r.deletion_warned === null ? null : Number(r.deletion_warned),
      reviewRequests: r.review_requests,
    }));
  }

  /**
   * AT-11: the warning of this day of the clock that started at `startedAt` is being sent. False
   * when it was sent already, or the clock was stopped or restarted meanwhile.
   */
  async markWarned(
    ctx: TenantContext,
    channelAccountId: string,
    startedAt: Date,
    day: 1 | 5 | 9,
  ): Promise<boolean> {
    const { rows } = await withTenantTransaction(this.#db, ctx, (trx) =>
      sql<object>`UPDATE app.amazon_accounts SET deletion_warned = ${day}
           WHERE workspace_id = ${ctx.workspaceId}::uuid
             AND channel_account_id = ${channelAccountId}::uuid
             AND deletion_started_at = ${startedAt}
             AND deleted_at IS NULL
             AND coalesce(deletion_warned, 0) < ${day}
         RETURNING 1`.execute(trx),
    );
    return rows.length > 0;
  }

  /**
   * AMZ-13 day 10: the account's data is deleted (the caller queues the deletion run in the same
   * transaction). The seller ID goes too, so the seller may connect again as a new account; the
   * row stays, IDs and dates only, for the certificate (DEL-3). False when the clock was stopped
   * or restarted meanwhile, or it was done already.
   */
  async markDeleted(
    ctx: TenantContext,
    channelAccountId: string,
    startedAt: Date,
    at: Date,
  ): Promise<boolean> {
    return withTenantTransaction(this.#db, ctx, async (trx) => {
      const { rows } = await sql<{ seller: string | null; company_id: string }>`
        SELECT selling_partner_id AS seller, company_id FROM app.amazon_accounts
         WHERE workspace_id = ${ctx.workspaceId}::uuid
           AND channel_account_id = ${channelAccountId}::uuid
           AND deletion_started_at = ${startedAt} AND deleted_at IS NULL
           FOR UPDATE`.execute(trx);
      const [account] = rows;
      if (account === undefined) return false;
      // AD-6: its payouts stay, and with the seller ID gone only this says whose adverts they paid.
      await sql`
        INSERT INTO app.ads_profile_sellers (workspace_id, profile_id, amazon_account_id, company_id)
        SELECT p.workspace_id, p.id, ${channelAccountId}::uuid, p.company_id FROM app.ads_profiles p
         WHERE p.workspace_id = ${ctx.workspaceId}::uuid AND p.company_id = ${account.company_id}::uuid
           AND (p.amazon_account_id = ${channelAccountId}::uuid OR p.seller_id = ${account.seller})
        ON CONFLICT DO NOTHING`.execute(trx);
      await sql`
        UPDATE app.amazon_accounts
           SET deleted_at = ${at}, selling_partner_id = NULL, checked_at = NULL
         WHERE workspace_id = ${ctx.workspaceId}::uuid
           AND channel_account_id = ${channelAccountId}::uuid`.execute(trx);
      return true;
    });
  }

  /** AMZ-13, day 10: the data of an account that `markDeleted` marked. Answers the rows per store. */
  purge(ctx: TenantContext, channelAccountId: string, at: Date): Promise<Record<string, number>> {
    return purgeAccountData(this.#db, ctx, 'amazon_account_purge', channelAccountId, at);
  }
}

/**
 * AMZ-2 for the platform console and the platform watch: sellers authorised across every
 * workspace, as a number only (no ID, no workspace), so no tenant context is involved.
 */
export class AmazonAppCount {
  readonly #db: Kysely<MainDb>;

  constructor(db: Kysely<MainDb>) {
    this.#db = db;
  }

  async authorisationsUsed(): Promise<number> {
    const { rows } = await sql<{ used: string }>`
      SELECT app.amazon_authorisations() AS used`.execute(this.#db);
    return Number(rows[0]?.used ?? 0);
  }
}
