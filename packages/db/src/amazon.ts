import type { ProviderMode, TenantContext } from '@omnibridge/core';
import { sql, type Kysely } from 'kysely';
import { pgCode } from './errors.ts';
import type { MainDb } from './schema.ts';
import { withTenantTransaction } from './tenant.ts';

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
                 deletion_cause = NULL, deletion_started_at = NULL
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
    const { rows } = await withTenantTransaction(this.#db, ctx, (trx) =>
      sql<object>`UPDATE app.amazon_accounts
             SET checked_at = ${at}, uk_confirmed_at = coalesce(uk_confirmed_at, ${at})
           WHERE workspace_id = ${ctx.workspaceId}::uuid
             AND channel_account_id = ${channelAccountId}::uuid
             AND authorised_at = ${authorisedAt}
             AND checked_at IS NULL
             AND deleted_at IS NULL
             AND selling_partner_id IS NOT NULL
         RETURNING 1`.execute(trx),
    );
    return rows.length > 0;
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
}
