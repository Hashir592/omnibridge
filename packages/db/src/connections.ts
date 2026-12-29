import { providerDay, type ProviderMode, type TenantContext } from '@omnibridge/core';
import { sql, type Kysely } from 'kysely';
import { accountDataDeleted, type EbayShopRefusal } from './ebay-shops.ts';
import type { ChannelProvider, MainDb } from './schema.ts';
import { withTenantTransaction } from './tenant.ts';

/** INT-4. */
export type ConnectionStatus = 'active' | 'needs_reauth' | 'paused' | 'error' | 'disconnected';

/** AMZ-12: this many auth failures within the window mark the account Needs re-authorisation. */
export const AUTH_FAILURE_LIMIT = 3;
export const AUTH_FAILURE_WINDOW_MS = 60 * 60_000;

export interface ApiUsageToday {
  api: string;
  calls: number;
  cap: number | null;
}

/**
 * ADR-123: how an eBay account's last sign-in stands, null when there is nothing to say. `checking`:
 * eBay has not named its shop yet, and nothing of the account is read or written. `accountId`: the
 * account of this workspace the shop already is, when the reader may see that account.
 */
export interface EbaySignIn {
  state: 'checking' | EbayShopRefusal;
  accountId: string | null;
}

export interface Connection {
  id: string;
  provider: ChannelProvider;
  displayName: string;
  companyId: string;
  status: ConnectionStatus;
  lastSuccessAt: Date | null;
  lastTokenRefreshAt: Date | null;
  authFailures: number;
  needsReauthAt: Date | null;
  lastError: { code: string; at: Date } | null;
  pausedAt: Date | null;
  usageToday: ApiUsageToday[];
  ebaySignIn: EbaySignIn | null;
}

export interface ConnectionDetail extends Connection {
  streams: { stream: string; cursorAt: Date | null; lastSuccessAt: Date | null }[];
  credentials: { kind: string; slot: 'current' | 'next'; expiresAt: Date | null }[];
}

/** SAFE-2, EBAY-10: how an account stands, for everybody who works with its orders. */
export interface AccountState {
  id: string;
  provider: ChannelProvider;
  displayName: string;
  companyId: string;
  pausedAt: Date | null;
  needsReauthAt: Date | null;
  /** When its orders were last read without an error; null for an account that has none. */
  ordersReadAt: Date | null;
}

interface Row {
  id: string;
  provider: ChannelProvider;
  display_name: string;
  company_id: string;
  archived_at: Date | null;
  last_success_at: Date | null;
  last_token_refresh_at: Date | null;
  auth_failures: string;
  needs_reauth_at: Date | null;
  last_error_code: string | null;
  last_error_at: Date | null;
  paused_at: Date | null;
  connected: boolean;
  proven: boolean;
  refused: EbayShopRefusal | null;
  refused_account_id: string | null;
}

/**
 * Worked out in this order (contract ConnectionStatus): disconnected (archived, or no active token
 * in this environment), needs_reauth, paused (SAFE-2), error (the last call failed after the last
 * success), active.
 */
export function connectionStatus(row: {
  archived: boolean;
  connected: boolean;
  needsReauthAt: Date | null;
  pausedAt: Date | null;
  lastErrorAt: Date | null;
  lastSuccessAt: Date | null;
}): ConnectionStatus {
  if (row.archived || !row.connected) return 'disconnected';
  if (row.needsReauthAt !== null) return 'needs_reauth';
  if (row.pausedAt !== null) return 'paused';
  if (
    row.lastErrorAt !== null &&
    (row.lastSuccessAt === null || row.lastErrorAt > row.lastSuccessAt)
  ) {
    return 'error';
  }
  return 'active';
}

function ebaySignIn(row: Row): EbaySignIn | null {
  if (row.provider !== 'ebay' || row.archived_at !== null) return null;
  if (row.connected) return row.proven ? null : { state: 'checking', accountId: null };
  return row.refused === null ? null : { state: row.refused, accountId: row.refused_account_id };
}

/**
 * Channel and carrier accounts as the Connections page shows them (INT-4), and the health the
 * provider calls record: successes, auth failures (AMZ-12, EBAY-5), errors and API usage (RL-5).
 * Every call runs in the caller's tenant context; RLS keeps it to that workspace and its companies.
 */
export class ConnectionRepository {
  readonly #db: Kysely<MainDb>;
  readonly #environment: ProviderMode;

  constructor(db: Kysely<MainDb>, options: { environment: ProviderMode }) {
    this.#db = db;
    this.#environment = options.environment;
  }

  async list(ctx: TenantContext, now: Date): Promise<Connection[]> {
    return withTenantTransaction(this.#db, ctx, async (trx) => {
      const rows = await this.#rows(trx, ctx);
      const usage = await this.#usage(trx, ctx, rows, now);
      return rows.map((row) => this.#view(row, usage.get(row.id) ?? []));
    });
  }

  /**
   * SAFE-2, EBAY-10: every connected account of the caller's companies: paused since when, has to
   * sign in again since when, and when its orders were last read. No error, usage or credential.
   */
  async states(ctx: TenantContext): Promise<AccountState[]> {
    return withTenantTransaction(this.#db, ctx, async (trx) => {
      const { rows } = await sql<{
        id: string;
        provider: ChannelProvider;
        display_name: string;
        company_id: string;
        paused_at: Date | null;
        needs_reauth_at: Date | null;
        orders_read_at: Date | null;
      }>`
        SELECT a.id, a.provider, a.display_name, a.company_id, a.paused_at, a.needs_reauth_at,
               s.last_success_at AS orders_read_at
          FROM app.channel_accounts a
          LEFT JOIN app.sync_cursors s
            ON s.workspace_id = a.workspace_id AND s.channel_account_id = a.id
           AND s.stream = a.provider || '.orders'
         WHERE a.workspace_id = ${ctx.workspaceId}::uuid AND a.archived_at IS NULL
           AND EXISTS (SELECT 1 FROM app.credentials c
                        WHERE c.workspace_id = a.workspace_id AND c.channel_account_id = a.id
                          AND c.slot = 'current' AND c.is_active
                          AND c.environment = ${this.#environment})
         ORDER BY a.created_at, a.id`.execute(trx);
      return rows.map((r) => ({
        id: r.id,
        provider: r.provider,
        displayName: r.display_name,
        companyId: r.company_id,
        pausedAt: r.paused_at,
        needsReauthAt: r.needs_reauth_at,
        ordersReadAt: r.orders_read_at,
      }));
    });
  }

  async get(ctx: TenantContext, id: string, now: Date): Promise<ConnectionDetail | undefined> {
    return withTenantTransaction(this.#db, ctx, async (trx) => {
      const rows = await this.#rows(trx, ctx, id);
      const row = rows[0];
      if (row === undefined) return undefined;
      const usage = await this.#usage(trx, ctx, rows, now);
      const streams = await trx
        .selectFrom('app.sync_cursors')
        .select(['stream', 'cursor_at', 'last_success_at'])
        .where('workspace_id', '=', ctx.workspaceId)
        .where('channel_account_id', '=', id)
        .orderBy('stream')
        .execute();
      const credentials = await trx
        .selectFrom('app.credentials')
        .select(['kind', 'slot', 'expires_at'])
        .where('workspace_id', '=', ctx.workspaceId)
        .where('channel_account_id', '=', id)
        .where('is_active', '=', true)
        .where('environment', '=', this.#environment)
        .orderBy('kind')
        .orderBy('slot')
        .execute();
      return {
        ...this.#view(row, usage.get(id) ?? []),
        streams: streams.map((s) => ({
          stream: s.stream,
          cursorAt: s.cursor_at,
          lastSuccessAt: s.last_success_at,
        })),
        credentials: credentials.map((c) => ({
          kind: c.kind,
          slot: c.slot,
          expiresAt: c.expires_at,
        })),
      };
    });
  }

  /**
   * A call worked. Clears the auth failures and Needs re-authorisation; true when the account was
   * marked Needs re-authorisation, so the caller resolves the notice.
   */
  async recordSuccess(
    ctx: TenantContext,
    id: string,
    at: Date,
    options: { tokenRefreshed?: boolean } = {},
  ): Promise<{ reauthCleared: boolean }> {
    return withTenantTransaction(this.#db, ctx, async (trx) => {
      const before = await trx
        .selectFrom('app.channel_accounts')
        .select('needs_reauth_at')
        .where('workspace_id', '=', ctx.workspaceId)
        .where('id', '=', id)
        .forUpdate()
        .executeTakeFirst();
      if (before === undefined) return { reauthCleared: false };
      await trx
        .updateTable('app.channel_accounts')
        .set({
          last_success_at: at,
          auth_failures: 0,
          auth_failure_times: sql<Date[]>`'{}'::timestamptz[]`,
          needs_reauth_at: null,
          ...(options.tokenRefreshed === true ? { last_token_refresh_at: at } : {}),
        })
        .where('workspace_id', '=', ctx.workspaceId)
        .where('id', '=', id)
        .execute();
      return { reauthCleared: before.needs_reauth_at !== null };
    });
  }

  /**
   * An auth failure (AMZ-12, EBAY-5). Revoked (invalid_grant, a revocation) marks the account at
   * once; otherwise the third failure within any one hour does (the times of the last three are
   * kept). `marked` is true only for the call that marked it, so the caller raises one notice.
   */
  async recordAuthFailure(
    ctx: TenantContext,
    id: string,
    at: Date,
    options: { revoked: boolean },
  ): Promise<{ failures: number; marked: boolean }> {
    return withTenantTransaction(this.#db, ctx, async (trx) => {
      const row = await trx
        .updateTable('app.channel_accounts')
        .set({
          auth_failures: sql<number>`auth_failures + 1`,
          // The last three failure times, oldest first.
          auth_failure_times: sql<Date[]>`ARRAY(SELECT t FROM (
            SELECT t FROM unnest(auth_failure_times || ${at}::timestamptz) AS t
             ORDER BY t DESC LIMIT ${AUTH_FAILURE_LIMIT}) AS last ORDER BY t)`,
          last_error_code: 'provider.auth_failed',
          last_error_at: at,
        })
        .where('workspace_id', '=', ctx.workspaceId)
        .where('id', '=', id)
        .returning(['auth_failures', 'auth_failure_times'])
        .executeTakeFirst();
      if (row === undefined) return { failures: 0, marked: false };
      const failures = Number(row.auth_failures);
      const oldest = row.auth_failure_times[0];
      const withinHour =
        row.auth_failure_times.length >= AUTH_FAILURE_LIMIT &&
        oldest !== undefined &&
        at.getTime() - new Date(oldest).getTime() <= AUTH_FAILURE_WINDOW_MS;
      if (!options.revoked && !withinHour) return { failures, marked: false };
      const marked = await trx
        .updateTable('app.channel_accounts')
        .set({ needs_reauth_at: at })
        .where('workspace_id', '=', ctx.workspaceId)
        .where('id', '=', id)
        .where('needs_reauth_at', 'is', null)
        .returning('id')
        .executeTakeFirst();
      return { failures, marked: marked !== undefined };
    });
  }

  /**
   * The kill switch (SAFE-2): pauses or resumes every automated write to one account. True when
   * it changed, so the caller writes its audit row and, on resume, sends the waiting writes.
   */
  async setPaused(ctx: TenantContext, id: string, paused: boolean, at: Date): Promise<boolean> {
    const row = await withTenantTransaction(this.#db, ctx, (trx) =>
      trx
        .updateTable('app.channel_accounts')
        .set({ paused_at: paused ? at : null })
        .where('workspace_id', '=', ctx.workspaceId)
        .where('id', '=', id)
        .where('paused_at', paused ? 'is' : 'is not', null)
        .returning('id')
        .executeTakeFirst(),
    );
    return row !== undefined;
  }

  /** The global maintenance switch (SAFE-3), as every workspace reads it. */
  maintenance(ctx: TenantContext): Promise<{ on: boolean; since: Date | null }> {
    return withTenantTransaction(this.#db, ctx, async (trx) => {
      const { rows } = await sql<{ maintenance: boolean; since: Date | null }>`
        SELECT maintenance, since FROM app.maintenance_state()`.execute(trx);
      return { on: rows[0]?.maintenance === true, since: rows[0]?.since ?? null };
    });
  }

  /** Any other failed call: a stable code only, never a provider message or a value. */
  async recordError(ctx: TenantContext, id: string, code: string, at: Date): Promise<void> {
    await withTenantTransaction(this.#db, ctx, (trx) =>
      trx
        .updateTable('app.channel_accounts')
        .set({ last_error_code: code, last_error_at: at })
        .where('workspace_id', '=', ctx.workspaceId)
        .where('id', '=', id)
        .execute(),
    );
  }

  /**
   * Adds calls to today's usage row of one API (RL-5), in the provider's own day. eBay's calls are
   * counted by the eBay governor's reservation instead (T-0702), never here as well.
   */
  async recordCalls(
    ctx: TenantContext,
    input: { channelAccountId: string; provider: ChannelProvider; api: string; calls: number },
    at: Date,
  ): Promise<void> {
    if (input.calls <= 0) return;
    await withTenantTransaction(this.#db, ctx, (trx) =>
      trx
        .insertInto('app.api_usage_daily')
        .values({
          workspace_id: ctx.workspaceId,
          channel_account_id: input.channelAccountId,
          provider: input.provider,
          api: input.api,
          day: providerDay(input.provider, at),
          calls: input.calls,
          updated_at: at,
        })
        .onConflict((oc) =>
          oc
            .columns(['workspace_id', 'channel_account_id', 'provider', 'api', 'day'])
            .doUpdateSet((eb) => ({
              calls: sql<number>`${eb.ref('app.api_usage_daily.calls')} + ${input.calls}`,
              updated_at: at,
            })),
        )
        .execute(),
    );
  }

  /**
   * EBAY-5: when each active account's current refresh token expires, where the provider said.
   * An archived account, or a token with no stated end, is left out.
   */
  async refreshExpiries(
    ctx: TenantContext,
  ): Promise<{ id: string; provider: ChannelProvider; companyId: string; expiresAt: Date }[]> {
    return withTenantTransaction(this.#db, ctx, async (trx) => {
      const rows = await trx
        .selectFrom('app.channel_accounts as a')
        .innerJoin('app.credentials as c', (j) =>
          j
            .onRef('c.workspace_id', '=', 'a.workspace_id')
            .onRef('c.channel_account_id', '=', 'a.id'),
        )
        .select(['a.id', 'a.provider', 'a.company_id', 'c.expires_at'])
        .where('a.workspace_id', '=', ctx.workspaceId)
        .where('a.archived_at', 'is', null)
        .where('c.slot', '=', 'current')
        .where('c.is_active', '=', true)
        .where('c.environment', '=', this.#environment)
        .where('c.expires_at', 'is not', null)
        .orderBy('a.created_at')
        .orderBy('a.id')
        .execute();
      return rows.flatMap((r) =>
        r.expires_at === null
          ? []
          : [{ id: r.id, provider: r.provider, companyId: r.company_id, expiresAt: r.expires_at }],
      );
    });
  }

  /** Its data was deleted (PRD 7.3): the account is never connected again, only a new one. */
  dataDeleted(ctx: TenantContext, id: string): Promise<boolean> {
    return withTenantTransaction(this.#db, ctx, (trx) => accountDataDeleted(trx, ctx, id));
  }

  async #rows(trx: Kysely<MainDb>, ctx: TenantContext, id?: string): Promise<Row[]> {
    let query = trx
      .selectFrom('app.channel_accounts as a')
      .leftJoin('app.ebay_accounts as e', (j) =>
        j.onRef('e.workspace_id', '=', 'a.workspace_id').onRef('e.channel_account_id', '=', 'a.id'),
      )
      // Under the reader's own company scope: an account they may not see is not named.
      .leftJoin('app.channel_accounts as r', (j) =>
        j.onRef('r.workspace_id', '=', 'e.workspace_id').onRef('r.id', '=', 'e.refused_account_id'),
      )
      .select([
        'a.id',
        'a.provider',
        'a.display_name',
        'a.company_id',
        'a.archived_at',
        'a.last_success_at',
        'a.last_token_refresh_at',
        'a.auth_failures',
        'a.needs_reauth_at',
        'a.last_error_code',
        'a.last_error_at',
        'a.paused_at',
        'e.refused',
        'r.id as refused_account_id',
      ])
      .select((eb) =>
        eb
          .exists(
            eb
              .selectFrom('app.credentials as p')
              .select('p.id')
              .whereRef('p.workspace_id', '=', 'a.workspace_id')
              .whereRef('p.channel_account_id', '=', 'a.id')
              .whereRef('p.id', '=', 'e.checked_credential_id')
              .where('p.slot', '=', 'current')
              .where('p.is_active', '=', true)
              .where('p.environment', '=', this.#environment),
          )
          .as('proven'),
      )
      .select((eb) =>
        eb
          .exists(
            eb
              .selectFrom('app.credentials as c')
              .select('c.id')
              .whereRef('c.workspace_id', '=', 'a.workspace_id')
              .whereRef('c.channel_account_id', '=', 'a.id')
              .where('c.slot', '=', 'current')
              .where('c.is_active', '=', true)
              .where('c.environment', '=', this.#environment),
          )
          .as('connected'),
      )
      .where('a.workspace_id', '=', ctx.workspaceId);
    if (id !== undefined) query = query.where('a.id', '=', id);
    const rows = await query.orderBy('a.created_at').orderBy('a.id').execute();
    return rows.map((r) => ({
      ...r,
      connected: r.connected === true,
      proven: r.proven === true,
    }));
  }

  async #usage(
    trx: Kysely<MainDb>,
    ctx: TenantContext,
    rows: readonly Row[],
    now: Date,
  ): Promise<Map<string, ApiUsageToday[]>> {
    const out = new Map<string, ApiUsageToday[]>();
    if (rows.length === 0) return out;
    const days = [...new Set(rows.map((r) => providerDay(r.provider, now)))];
    const usage = await trx
      .selectFrom('app.api_usage_daily')
      .select(['channel_account_id', 'provider', 'api', 'calls', 'cap'])
      // pg reads a date as a Date; the provider's day is compared as YYYY-MM-DD text.
      .select(sql<string>`day::text`.as('day'))
      .where('workspace_id', '=', ctx.workspaceId)
      .where(
        'channel_account_id',
        'in',
        rows.map((r) => r.id),
      )
      .where('day', 'in', days)
      .orderBy('api')
      .execute();
    for (const u of usage) {
      // Each provider counts in its own day (eBay: US Pacific).
      if (u.day !== providerDay(u.provider, now)) continue;
      const list = out.get(u.channel_account_id) ?? [];
      list.push({ api: u.api, calls: Number(u.calls), cap: u.cap === null ? null : Number(u.cap) });
      out.set(u.channel_account_id, list);
    }
    return out;
  }

  #view(row: Row, usage: ApiUsageToday[]): Connection {
    return {
      id: row.id,
      provider: row.provider,
      displayName: row.display_name,
      companyId: row.company_id,
      status: connectionStatus({
        archived: row.archived_at !== null,
        connected: row.connected,
        needsReauthAt: row.needs_reauth_at,
        pausedAt: row.paused_at,
        lastErrorAt: row.last_error_at,
        lastSuccessAt: row.last_success_at,
      }),
      lastSuccessAt: row.last_success_at,
      lastTokenRefreshAt: row.last_token_refresh_at,
      authFailures: Number(row.auth_failures),
      needsReauthAt: row.needs_reauth_at,
      lastError:
        row.last_error_code === null || row.last_error_at === null
          ? null
          : { code: row.last_error_code, at: row.last_error_at },
      pausedAt: row.paused_at,
      usageToday: usage,
      ebaySignIn: ebaySignIn(row),
    };
  }
}
