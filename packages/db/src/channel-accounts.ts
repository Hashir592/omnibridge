import { randomUUID } from 'node:crypto';
import type { TenantContext } from '@omnibridge/core';
import { sql, type Kysely } from 'kysely';
import { purgeAccountData } from './account-purge.ts';
import { mapTenancyErrors } from './errors.ts';
import type { ChannelProvider, MainDb } from './schema.ts';
import { withTenantTransaction } from './tenant.ts';

export interface NewChannelAccount {
  /** Chosen by the caller only for seed data with fixed ids. */
  id?: string;
  companyId: string;
  provider: ChannelProvider;
  displayName: string;
  /**
   * FA-16: hold stock writes until the first reconciliation shows no drift. The Connect route
   * (T-1101) sets it for a newly connected account; seed and existing accounts push at once.
   */
  holdStockPush?: boolean;
}

export interface ChannelAccount {
  id: string;
  companyId: string;
  provider: ChannelProvider;
  displayName: string;
  /** Once true, the company is fixed (TEN-3). */
  hasOrders: boolean;
  archived: boolean;
  createdAt: Date;
}

/**
 * app.channel_accounts (TEN-3, TEN-10). Each account belongs to one company. Connection details
 * and credentials arrive in M07.
 */
export class ChannelAccountRepository {
  readonly #db: Kysely<MainDb>;

  constructor(db: Kysely<MainDb>) {
    this.#db = db;
  }

  /** Throws WorkspaceLimitReached when max_channel_accounts is set and reached (TEN-10). */
  async create(ctx: TenantContext, input: NewChannelAccount): Promise<string> {
    const id = input.id ?? randomUUID();
    await this.#write(ctx, (db) =>
      db
        .insertInto('app.channel_accounts')
        .values({
          id,
          workspace_id: ctx.workspaceId,
          company_id: input.companyId,
          provider: input.provider,
          display_name: input.displayName,
          // FA-16: a newly connected account holds its stock writes until a clean reconciliation.
          ...(input.holdStockPush === true ? { stock_push_held_since: new Date() } : {}),
        })
        .execute(),
    );
    return id;
  }

  async list(ctx: TenantContext): Promise<ChannelAccount[]> {
    const rows = await withTenantTransaction(this.#db, ctx, (trx) =>
      trx
        .selectFrom('app.channel_accounts')
        .selectAll()
        .where('workspace_id', '=', ctx.workspaceId)
        .orderBy('created_at')
        .orderBy('id')
        .execute(),
    );
    return rows.map((row) => ({
      id: row.id,
      companyId: row.company_id,
      provider: row.provider,
      displayName: row.display_name,
      hasOrders: row.orders_seen_at !== null,
      archived: row.archived_at !== null,
      createdAt: row.created_at,
    }));
  }

  /** Throws ChannelAccountCompanyLocked once the account has orders (TEN-3). */
  async moveToCompany(ctx: TenantContext, id: string, companyId: string): Promise<void> {
    await this.#write(ctx, (db) =>
      db
        .updateTable('app.channel_accounts')
        .set({ company_id: companyId })
        .where('workspace_id', '=', ctx.workspaceId)
        .where('id', '=', id)
        .execute(),
    );
  }

  /** Records that the account has orders (M10 calls this with its first order). */
  async markOrdersSeen(ctx: TenantContext, id: string): Promise<void> {
    await this.#write(ctx, (db) =>
      db
        .updateTable('app.channel_accounts')
        .set({ orders_seen_at: new Date() })
        .where('workspace_id', '=', ctx.workspaceId)
        .where('id', '=', id)
        .where('orders_seen_at', 'is', null)
        .execute(),
    );
  }

  /**
   * Archiving is how an account with orders leaves its company (TEN-3), and what Disconnect does.
   * True when this call archived it; false when it was archived already.
   */
  async archive(ctx: TenantContext, id: string): Promise<boolean> {
    const result = await mapTenancyErrors(() =>
      withTenantTransaction(this.#db, ctx, (db) =>
        db
          .updateTable('app.channel_accounts')
          .set({ archived_at: new Date() })
          .where('workspace_id', '=', ctx.workspaceId)
          .where('id', '=', id)
          .where('archived_at', 'is', null)
          .executeTakeFirst(),
      ),
    );
    return result.numUpdatedRows > 0n;
  }

  /**
   * Reconnecting (AMZ-13) brings a disconnected account back. Throws WorkspaceLimitReached when its
   * place has been taken meanwhile (TEN-10). Nothing changes for an account in use.
   */
  async restore(ctx: TenantContext, id: string): Promise<void> {
    await this.#write(ctx, (db) =>
      db
        .updateTable('app.channel_accounts')
        .set({ archived_at: null })
        .where('workspace_id', '=', ctx.workspaceId)
        .where('id', '=', id)
        .where('archived_at', 'is not', null)
        .execute(),
    );
  }

  /**
   * EBAY-11: the workspace's eBay accounts that were there when the termination started, archived
   * ones too. One connected later, with OmniBridge's new eBay keys, is no part of it.
   */
  async listTerminated(ctx: TenantContext): Promise<ChannelAccount[]> {
    const startedAt = await withTenantTransaction(this.#db, ctx, async (trx) => {
      const { rows } = await sql<{ at: Date | null }>`
        SELECT app.ebay_termination_started() AS at`.execute(trx);
      return rows[0]?.at ?? null;
    });
    if (startedAt === null) throw new Error('No eBay termination was started');
    return (await this.list(ctx)).filter((a) => a.provider === 'ebay' && a.createdAt <= startedAt);
  }

  /** EBAY-11: the data of an archived eBay account, once a termination is started. Rows per store. */
  purgeEbay(
    ctx: TenantContext,
    channelAccountId: string,
    at: Date,
  ): Promise<Record<string, number>> {
    return purgeAccountData(this.#db, ctx, 'ebay_account_purge', channelAccountId, at);
  }

  async #write(ctx: TenantContext, fn: (db: Kysely<MainDb>) => Promise<unknown>): Promise<void> {
    await mapTenancyErrors(() => withTenantTransaction(this.#db, ctx, fn));
  }
}
