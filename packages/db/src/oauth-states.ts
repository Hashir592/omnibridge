import { createHash, randomBytes } from 'node:crypto';
import type { OAuthProvider, TenantContext } from '@omnibridge/core';
import { sql, type Kysely, type Transaction } from 'kysely';
import type { MainDb } from './schema.ts';
import { withTenantTransaction } from './tenant.ts';

/** How long a consent round trip may take. */
export const OAUTH_STATE_TTL_MS = 10 * 60_000;

const STATE =
  /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.([A-Za-z0-9_-]{43})$/;

const hash = (state: string) => createHash('sha256').update(state).digest();
const newState = (ctx: TenantContext) =>
  `${ctx.workspaceId}.${randomBytes(32).toString('base64url')}`;
const expiry = (now: Date) => new Date(now.getTime() + OAUTH_STATE_TTL_MS);
/** AMZ-2: places taken in all workspaces. Locks to the end of `trx`: count, then store, alone. */
async function placesTaken(trx: Transaction<MainDb>, now: Date): Promise<number> {
  const { rows } = await sql<{ taken: string }>`
    SELECT app.amazon_places_taken(${now}) AS taken`.execute(trx);
  return Number(rows[0]?.taken ?? 0);
}
const dayAgo = (now: Date) => new Date(now.getTime() - 86_400_000);

/**
 * The workspace a state belongs to, or undefined for anything not shaped like one of ours. The
 * public OAuth return opens that workspace's transaction with it; the state itself is the secret.
 */
export function oauthStateWorkspace(state: string): string | undefined {
  return STATE.exec(state)?.[1];
}

export interface TakenOAuthState {
  channelAccountId: string;
  userId: string;
  provider: OAuthProvider;
}

/** The providers that make an account only when the seller comes back (AMZ-6 (1), ADS-2). */
export type NewAccountProvider = 'amazon' | 'amazon_ads';

interface NewAccountInput {
  companyId: string;
  displayName: string;
  userId: string;
}

/** AMZ-6 (1): a state that starts a new account, which is made when Amazon sends the seller back. */
export interface TakenNewAccountState {
  companyId: string;
  displayName: string;
  userId: string;
}

/**
 * Single-use OAuth states (INT-2, app.oauth_states; AMZ-6 new Amazon accounts in
 * app.amazon_connect_states): `<workspace id>.<32 random bytes>`, stored as a SHA-256 hash, valid
 * for 10 minutes.
 */
export class OAuthStateRepository {
  readonly #db: Kysely<MainDb>;

  constructor(db: Kysely<MainDb>) {
    this.#db = db;
  }

  create(
    ctx: TenantContext,
    input: { channelAccountId: string; userId: string; provider: OAuthProvider },
    now: Date,
  ): Promise<string> {
    return withTenantTransaction(this.#db, ctx, (trx) => this.#insert(trx, ctx, input, now));
  }

  /**
   * AMZ-2: for an Amazon account that exists. One that holds no seller ID (it gave it up) needs a
   * place again: undefined, and nothing is stored, when none of the `limit` is left.
   */
  createForAmazon(
    ctx: TenantContext,
    input: { channelAccountId: string; userId: string },
    now: Date,
    limit: number,
  ): Promise<string | undefined> {
    return withTenantTransaction(this.#db, ctx, async (trx) => {
      const taken = await placesTaken(trx, now);
      const { rows } = await sql`
        SELECT 1 FROM app.amazon_accounts
         WHERE workspace_id = ${ctx.workspaceId} AND channel_account_id = ${input.channelAccountId}
           AND selling_partner_id IS NOT NULL`.execute(trx);
      if (rows.length === 0 && taken >= limit) return undefined;
      return this.#insert(trx, ctx, { ...input, provider: 'amazon' }, now);
    });
  }

  async #insert(
    trx: Transaction<MainDb>,
    ctx: TenantContext,
    input: { channelAccountId: string; userId: string; provider: OAuthProvider },
    now: Date,
  ): Promise<string> {
    const state = newState(ctx);
    // Old rows go as new ones arrive: a day past expiry, nothing in them is needed.
    await trx
      .deleteFrom('app.oauth_states')
      .where('workspace_id', '=', ctx.workspaceId)
      .where('expires_at', '<', dayAgo(now))
      .execute();
    await trx
      .insertInto('app.oauth_states')
      .values({
        workspace_id: ctx.workspaceId,
        state_hash: hash(state),
        channel_account_id: input.channelAccountId,
        user_id: input.userId,
        provider: input.provider,
        created_at: now,
        expires_at: expiry(now),
      })
      .execute();
    return state;
  }

  /**
   * AMZ-6 (1): for an Amazon account that does not exist yet (app.amazon_connect_states). It takes
   * one of Amazon's `limit` places until it is used or expires (AMZ-2); undefined, and nothing is
   * stored, when none is left. Starting again replaces the user's own unfinished start, so nobody
   * takes more than one place at a time.
   */
  createForNew(
    ctx: TenantContext,
    input: NewAccountInput,
    now: Date,
    limit: number,
  ): Promise<string | undefined> {
    return withTenantTransaction(this.#db, ctx, async (trx) => {
      await this.#clearNew(trx, ctx, input.userId, 'amazon', now);
      if ((await placesTaken(trx, now)) >= limit) return undefined;
      return this.#insertNew(trx, ctx, input, 'amazon', now);
    });
  }

  /** ADS-2: the same for an Ads account, which takes none of Amazon's places. */
  createForNewAds(ctx: TenantContext, input: NewAccountInput, now: Date): Promise<string> {
    return withTenantTransaction(this.#db, ctx, async (trx) => {
      await this.#clearNew(trx, ctx, input.userId, 'amazon_ads', now);
      return this.#insertNew(trx, ctx, input, 'amazon_ads', now);
    });
  }

  async #clearNew(
    trx: Transaction<MainDb>,
    ctx: TenantContext,
    userId: string,
    provider: NewAccountProvider,
    now: Date,
  ): Promise<void> {
    await trx
      .deleteFrom('app.amazon_connect_states')
      .where('workspace_id', '=', ctx.workspaceId)
      .where((eb) =>
        eb.or([
          eb('expires_at', '<', dayAgo(now)),
          eb.and([
            eb('user_id', '=', userId),
            eb('used_at', 'is', null),
            eb('provider', '=', provider),
          ]),
        ]),
      )
      .execute();
  }

  async #insertNew(
    trx: Transaction<MainDb>,
    ctx: TenantContext,
    input: NewAccountInput,
    provider: NewAccountProvider,
    now: Date,
  ): Promise<string> {
    const state = newState(ctx);
    await trx
      .insertInto('app.amazon_connect_states')
      .values({
        workspace_id: ctx.workspaceId,
        state_hash: hash(state),
        company_id: input.companyId,
        display_name: input.displayName,
        user_id: input.userId,
        provider,
        created_at: now,
        expires_at: expiry(now),
      })
      .execute();
    return state;
  }

  /** Takes a live state once; undefined when it is unknown, used, expired or of another workspace. */
  async take(
    ctx: TenantContext,
    state: string,
    provider: OAuthProvider,
    now: Date,
  ): Promise<TakenOAuthState | undefined> {
    if (oauthStateWorkspace(state) !== ctx.workspaceId) return undefined;
    const row = await withTenantTransaction(this.#db, ctx, (trx) =>
      trx
        .updateTable('app.oauth_states')
        .set({ used_at: now })
        .where('workspace_id', '=', ctx.workspaceId)
        .where('state_hash', '=', hash(state))
        .where('provider', '=', provider)
        .where('used_at', 'is', null)
        .where('expires_at', '>', now)
        .returning(['channel_account_id', 'user_id'])
        .executeTakeFirst(),
    );
    return row === undefined
      ? undefined
      : { channelAccountId: row.channel_account_id, userId: row.user_id, provider };
  }

  /** Takes a state that starts a new account of this provider, under the same rules. */
  async takeNew(
    ctx: TenantContext,
    state: string,
    now: Date,
    provider: NewAccountProvider = 'amazon',
  ): Promise<TakenNewAccountState | undefined> {
    if (oauthStateWorkspace(state) !== ctx.workspaceId) return undefined;
    const row = await withTenantTransaction(this.#db, ctx, (trx) =>
      trx
        .updateTable('app.amazon_connect_states')
        .set({ used_at: now })
        .where('workspace_id', '=', ctx.workspaceId)
        .where('state_hash', '=', hash(state))
        .where('provider', '=', provider)
        .where('used_at', 'is', null)
        .where('expires_at', '>', now)
        .returning(['company_id', 'display_name', 'user_id'])
        .executeTakeFirst(),
    );
    return row === undefined
      ? undefined
      : { companyId: row.company_id, displayName: row.display_name, userId: row.user_id };
  }
}
