import type { ProviderMode, TenantContext } from '@omnibridge/core';
import { sql, type Kysely, type Transaction } from 'kysely';
import { mapTenancyErrors, pgCode } from './errors.ts';
import type { MainDb } from './schema.ts';
import { withTenantTransaction } from './tenant.ts';

/**
 * Why a sign-in was refused (ADR-123): the shop is another account of this workspace, it is connected
 * in another workspace (said neutrally, as AMZ-7 does), or it is not this account's shop.
 */
export type EbayShopRefusal = 'already_connected' | 'connected_elsewhere' | 'other_shop';

export type EbayShopOutcome =
  | { outcome: 'confirmed' }
  /** A newer sign-in, a disconnect or a deletion came first: this answer settles nothing. */
  | { outcome: 'superseded' }
  | { outcome: EbayShopRefusal; accountId: string | null };

/**
 * The database refused the shop: another account got it at the same moment, or another workspace has
 * it. It carries nothing about where. Its transaction is over; `refusal` is asked in a new one.
 */
export class EbayShopTaken extends Error {
  constructor() {
    super('This eBay shop is already connected');
    this.name = 'EbayShopTaken';
  }
}

/**
 * One eBay shop is one account (T-2107, ADR-123): which shop each eBay account is, by eBay's own fixed
 * user ID, and which stored sign-in proved it. A sign-in no answer of eBay has proved yet is not used
 * for anything but that question. Every write takes the account's row first, then its sign-in, so web
 * and worker never wait for each other in a circle.
 */
export class EbayShopRepository {
  readonly #db: Kysely<MainDb>;
  readonly #environment: ProviderMode;

  constructor(db: Kysely<MainDb>, options: { environment: ProviderMode }) {
    this.#db = db;
    this.#environment = options.environment;
  }

  /**
   * The seller came back from eBay's page: the account is there to be signed in to, a disconnected one
   * too (it takes its place again). False when its data was deleted, or the eBay termination covers
   * it. Throws WorkspaceLimitReached when its place was taken meanwhile (TEN-10).
   */
  reopen(ctx: TenantContext, channelAccountId: string): Promise<boolean> {
    return mapTenancyErrors(() =>
      withTenantTransaction(this.#db, ctx, async (trx) => {
        const account = await this.#lock(trx, ctx, channelAccountId);
        if (account === undefined || account.gone) return false;
        await sql`
          UPDATE app.channel_accounts SET archived_at = NULL
           WHERE workspace_id = ${ctx.workspaceId}::uuid AND id = ${channelAccountId}::uuid
             AND archived_at IS NOT NULL`.execute(trx);
        return true;
      }),
    );
  }

  /** Whether eBay has named the shop of the account's present sign-in. */
  proven(ctx: TenantContext, channelAccountId: string): Promise<boolean> {
    return withTenantTransaction(this.#db, ctx, async (trx) => {
      const { rows } = await sql`
        SELECT 1 FROM app.ebay_accounts e
         WHERE e.workspace_id = ${ctx.workspaceId}::uuid
           AND e.channel_account_id = ${channelAccountId}::uuid
           AND e.checked_credential_id = ${this.#current(ctx, channelAccountId)}`.execute(trx);
      return rows.length > 0;
    });
  }

  /**
   * eBay named the shop of the sign-in `credentialId`. Confirmed, the account is that shop from now
   * on; otherwise nothing is stored. Throws EbayShopTaken when the database refuses it.
   */
  confirm(
    ctx: TenantContext,
    input: { channelAccountId: string; shopId: string; credentialId: string },
  ): Promise<EbayShopOutcome> {
    return withTenantTransaction(this.#db, ctx, async (trx) => {
      const account = await this.#open(trx, ctx, input);
      if (account === undefined) return { outcome: 'superseded' };
      const refused = await this.#refusal(trx, ctx, input);
      if (refused !== undefined) return refused;
      try {
        await sql`
          INSERT INTO app.ebay_accounts
            (workspace_id, channel_account_id, company_id, ebay_user_id, checked_credential_id,
             connected)
          VALUES (${ctx.workspaceId}::uuid, ${input.channelAccountId}::uuid,
                  ${account.companyId}::uuid, ${input.shopId}, ${input.credentialId}::uuid, true)
          ON CONFLICT (workspace_id, channel_account_id) DO UPDATE
             SET ebay_user_id = excluded.ebay_user_id,
                 checked_credential_id = excluded.checked_credential_id,
                 connected = true, refused = NULL, refused_account_id = NULL`.execute(trx);
      } catch (err) {
        if (pgCode(err) === '23505') throw new EbayShopTaken();
        throw err;
      }
      return { outcome: 'confirmed' };
    });
  }

  /** After EbayShopTaken: another account of this workspace has it, or one of another workspace. */
  async refusal(
    ctx: TenantContext,
    input: { channelAccountId: string; shopId: string },
  ): Promise<{ outcome: EbayShopRefusal; accountId: string | null }> {
    const known = await withTenantTransaction(this.#db, ctx, (trx) =>
      this.#refusal(trx, ctx, input),
    );
    return known ?? { outcome: 'connected_elsewhere', accountId: null };
  }

  /**
   * Refuses the sign-in `credentialId`: the account says why, and holds no shop for other workspaces
   * until it is signed in to again. The shop it was proven to be stays. False when that sign-in is no
   * longer the present one, and nothing changes. The caller deletes the sign-in in this transaction.
   */
  refuse(
    ctx: TenantContext,
    input: {
      channelAccountId: string;
      credentialId: string;
      reason: EbayShopRefusal;
      accountId: string | null;
    },
  ): Promise<boolean> {
    return withTenantTransaction(this.#db, ctx, async (trx) => {
      const account = await this.#open(trx, ctx, input);
      if (account === undefined) return false;
      await sql`
        INSERT INTO app.ebay_accounts
          (workspace_id, channel_account_id, company_id, refused, refused_account_id)
        VALUES (${ctx.workspaceId}::uuid, ${input.channelAccountId}::uuid,
                ${account.companyId}::uuid, ${input.reason}, ${input.accountId}::uuid)
        ON CONFLICT (workspace_id, channel_account_id) DO UPDATE
           SET refused = excluded.refused, refused_account_id = excluded.refused_account_id,
               checked_credential_id = NULL, connected = false`.execute(trx);
      return true;
    });
  }

  /** The account, locked, when it is in use and `credentialId` is its present sign-in. */
  async #open(
    trx: Transaction<MainDb>,
    ctx: TenantContext,
    input: { channelAccountId: string; credentialId: string },
  ): Promise<{ companyId: string } | undefined> {
    const account = await this.#lock(trx, ctx, input.channelAccountId);
    if (account === undefined || account.gone || account.archived) return undefined;
    const { rows } = await sql<{ id: string | null }>`
      SELECT ${this.#current(ctx, input.channelAccountId)} AS id`.execute(trx);
    return rows[0]?.id === input.credentialId ? { companyId: account.companyId } : undefined;
  }

  async #lock(
    trx: Transaction<MainDb>,
    ctx: TenantContext,
    channelAccountId: string,
  ): Promise<{ companyId: string; archived: boolean; gone: boolean } | undefined> {
    const { rows } = await sql<{ company_id: string; archived: boolean }>`
      SELECT company_id, archived_at IS NOT NULL AS archived FROM app.channel_accounts
       WHERE workspace_id = ${ctx.workspaceId}::uuid AND id = ${channelAccountId}::uuid
         AND provider = 'ebay'
         FOR NO KEY UPDATE`.execute(trx);
    const row = rows[0];
    if (row === undefined) return undefined;
    // Asked after the lock, so that a deletion that has just finished is seen.
    return {
      companyId: row.company_id,
      archived: row.archived,
      gone: await accountDataDeleted(trx, ctx, channelAccountId),
    };
  }

  async #refusal(
    trx: Transaction<MainDb>,
    ctx: TenantContext,
    input: { channelAccountId: string; shopId: string },
  ): Promise<{ outcome: EbayShopRefusal; accountId: string | null } | undefined> {
    const { rows } = await sql<{ id: string; shop: string }>`
      SELECT channel_account_id AS id, ebay_user_id AS shop FROM app.ebay_accounts
       WHERE workspace_id = ${ctx.workspaceId}::uuid AND ebay_user_id IS NOT NULL
         AND (channel_account_id = ${input.channelAccountId}::uuid
              OR ebay_user_id = ${input.shopId})`.execute(trx);
    const own = rows.find((r) => r.id === input.channelAccountId);
    if (own !== undefined) {
      return own.shop === input.shopId ? undefined : { outcome: 'other_shop', accountId: null };
    }
    const other = rows[0];
    return other === undefined ? undefined : { outcome: 'already_connected', accountId: other.id };
  }

  /** The ID of the account's present sign-in in this environment. */
  #current(ctx: TenantContext, channelAccountId: string) {
    return sql`(SELECT c.id FROM app.credentials c
                 WHERE c.workspace_id = ${ctx.workspaceId}::uuid
                   AND c.channel_account_id = ${channelAccountId}::uuid
                   AND c.kind = 'ebay.refresh_token' AND c.slot = 'current' AND c.is_active
                   AND c.environment = ${this.#environment})`;
  }
}

/**
 * PRD 7.3, EBAY-11: the account's data is deleted, or the eBay termination covers it and it is about
 * to be: such an account is never connected again, only a new one.
 */
export async function accountDataDeleted(
  trx: Kysely<MainDb>,
  ctx: Pick<TenantContext, 'workspaceId'>,
  channelAccountId: string,
): Promise<boolean> {
  const { rows } = await sql`
    SELECT 1 FROM app.account_deletions
     WHERE workspace_id = ${ctx.workspaceId}::uuid AND channel_account_id = ${channelAccountId}::uuid
    UNION ALL
    SELECT 1 FROM app.channel_accounts
     WHERE workspace_id = ${ctx.workspaceId}::uuid AND id = ${channelAccountId}::uuid
       AND provider = 'ebay' AND created_at <= app.ebay_termination_started()`.execute(trx);
  return rows.length > 0;
}
