import {
  ApiError,
  NotAMember,
  OAUTH_PROVIDERS,
  type MemberAccess,
  type Notifier,
  type OAuthProvider,
  type TenantContext,
  type TenantRunner,
} from '@omnibridge/core';
import type { connectionRoutes, OAuthReturnError } from '@omnibridge/contract';
import type {
  AccountCredentials,
  AuditLog,
  BulkAction,
  BulkConfirmationRepository,
  BulkParams,
  Connection,
  ConnectionDetail,
  ConnectionRepository,
  EbayShopRepository,
  OAuthStateRepository,
} from '@omnibridge/db';
import type { OutboundQueue } from '@omnibridge/queue';
import type { FastifyRequest } from 'fastify';
import type { z } from 'zod';
import { oauthStateWorkspace, WorkspaceLimitReached } from '@omnibridge/db';
import type { Logger } from '@omnibridge/logger';
import { reauthoriseAds, type AdsConnectOptions } from './ads-connect.ts';
import { amazonCallback, reauthoriseAmazon, type AmazonConnectOptions } from './amazon.ts';
import type { Handlers } from './contract.ts';
import { browserState, consentPage } from './oauth-browser.ts';
import type { OAuthFlows } from './oauth-exchange.ts';

/**
 * A bulk write a module offers (SAFE-1): the tab it belongs to, its params (IDs, numbers, flags)
 * and what it queues on confirm. M09 registers stock_push, M12 tracking_resend, M19 ads_change.
 */
export interface BulkActionHandler {
  readonly tab: string;
  readonly params: z.ZodType<BulkParams>;
  /** Queues the writes, through the outbound path, in the confirm's transaction; answers how many. */
  run(
    ctx: TenantContext,
    input: { accounts: readonly Connection[]; params: BulkParams; userId: string },
  ): Promise<number>;
}

/**
 * Connections (T-0701: INT-4), the OAuth connect flow (INT-2, INT-3), the kill switch (SAFE-2)
 * and bulk confirmation (SAFE-1, T-0702).
 */
export interface ConnectionOptions {
  connections: Pick<
    ConnectionRepository,
    'list' | 'states' | 'get' | 'recordSuccess' | 'dataDeleted' | 'setPaused' | 'maintenance'
  >;
  /** Sends a resumed account's waiting writes (SAFE-2). */
  outbound?: Pick<OutboundQueue, 'resumeAccount'>;
  /** Audit rows of the kill switch (AUD-1). */
  audit?: Pick<AuditLog, 'record'>;
  bulk?: {
    confirmations: Pick<BulkConfirmationRepository, 'issue' | 'take'>;
    actions: Readonly<Partial<Record<BulkAction, BulkActionHandler>>>;
  };
  oauth: {
    flows: OAuthFlows;
    states: Pick<
      OAuthStateRepository,
      'create' | 'createForAmazon' | 'take' | 'createForNew' | 'createForNewAds' | 'takeNew'
    >;
    credentials: Pick<AccountCredentials, 'replace'>;
    /** The public tenancy for the OAuth return, which has no session (SameSite=Strict). */
    tenancy: TenantRunner;
    audit: Pick<AuditLog, 'record'>;
    notifier: Pick<Notifier, 'resolve' | 'resolvePlatform'>;
    /** https://app.example: the provider sends the browser back under it. */
    appOrigin: string;
    ebay: {
      shops: Pick<EbayShopRepository, 'reopen'>;
      /**
       * ADR-123: queues ebay.first_call: the worker asks eBay which shop signed in, and only then
       * starts the first listing scan (CAT-5) and order poll.
       */
      firstCall: (ctx: TenantContext, channelAccountId: string, at: Date) => Promise<void>;
    };
  };
  /** Connecting Amazon sellers (T-1801); without it those routes are off. */
  amazon?: AmazonConnectOptions;
  /** Connecting Amazon Ads (T-1901); without it those routes are off. */
  ads?: AdsConnectOptions;
  logger: Logger;
  now?: () => Date;
}

const notFound = () => Promise.reject(new ApiError({ status: 404, code: 'not_found' }));
const iso = (d: Date | null) => (d === null ? null : d.toISOString());

/** One account as the Connections page shows it (INT-4); the website setup answers it too. */
export function connectionBody(c: Connection) {
  return {
    id: c.id,
    provider: c.provider,
    display_name: c.displayName,
    company_id: c.companyId,
    status: c.status,
    last_success_at: iso(c.lastSuccessAt),
    last_token_refresh_at: iso(c.lastTokenRefreshAt),
    consecutive_auth_failures: c.authFailures,
    usage_today: c.usageToday.map((u) => ({ api: u.api, calls: u.calls, cap: u.cap })),
    kill_switch: { paused: c.pausedAt !== null, paused_at: iso(c.pausedAt) },
    ebay_sign_in:
      c.ebaySignIn === null
        ? null
        : { state: c.ebaySignIn.state, account_id: c.ebaySignIn.accountId },
  };
}

function detail(c: ConnectionDetail) {
  return {
    ...connectionBody(c),
    needs_reauth_at: iso(c.needsReauthAt),
    last_error:
      c.lastError === null ? null : { code: c.lastError.code, at: c.lastError.at.toISOString() },
    streams: c.streams.map((s) => ({
      stream: s.stream,
      cursor_at: iso(s.cursorAt),
      last_success_at: iso(s.lastSuccessAt),
    })),
    credentials: c.credentials.map((k) => ({
      kind: k.kind,
      slot: k.slot,
      expires_at: iso(k.expiresAt),
    })),
  };
}

/** Ends the return inside its transaction, so that nothing of the sign-in is stored. */
class AccountGone extends Error {
  constructor() {
    super('The data of this account has been deleted');
    this.name = 'AccountGone';
  }
}

/** One round trip per provider and browser; Amazon's own sign-in has its own (amazon.ts). */
const browser = (provider: OAuthProvider) => browserState(`__Host-ob_oauth_${provider}`);

const isOAuth = (provider: string): provider is OAuthProvider =>
  (OAUTH_PROVIDERS as readonly string[]).includes(provider);

export function connectionHandlers(options?: ConnectionOptions): Handlers<typeof connectionRoutes> {
  if (options === undefined) {
    return {
      listConnections: notFound,
      listAccountStates: notFound,
      getConnection: notFound,
      setKillSwitch: notFound,
      startAuthorisation: notFound,
      oauthCallback: () =>
        Promise.reject(new ApiError({ status: 503, code: 'service_unavailable' })),
      ebayConnectCallback: () =>
        Promise.reject(new ApiError({ status: 503, code: 'service_unavailable' })),
      ebayConnectDeclined: () =>
        Promise.reject(new ApiError({ status: 503, code: 'service_unavailable' })),
      previewBulkWrite: notFound,
      confirmBulkWrite: notFound,
    };
  }
  const o = options;
  const now = o.now ?? (() => new Date());
  // EBAY-3: eBay returns to the RuName's accept URL; the others to the API's own return path.
  const callback = (provider: OAuthProvider) =>
    provider === 'ebay'
      ? `${o.oauth.appOrigin}/connect/ebay/callback`
      : provider === 'amazon'
        ? amazonCallback(o.oauth.appOrigin)
        : `${o.oauth.appOrigin}/api/oauth/${provider}/callback`;
  const back = (query: string, setCookie?: string) => ({
    status: 303 as const,
    body: null,
    headers: {
      location: `${o.oauth.appOrigin}/connections?${query}`,
      ...(setCookie === undefined ? {} : { 'set-cookie': setCookie }),
    },
  });
  const fail = (code: OAuthReturnError) => back(`error=${code}`);

  /** The OAuth return, shared by /api/oauth/:provider/callback and eBay's RuName URLs (EBAY-3). */
  const finish = async (
    provider: OAuthProvider,
    query: { state: string; code?: string | undefined; error?: string | undefined },
    headers: FastifyRequest['headers'],
  ) => {
    const mine = browser(provider);
    /** The round trip is over: the browser forgets the state. */
    const ended = (code: OAuthReturnError) => back(`error=${code}`, mine.clear);
    const workspaceId = oauthStateWorkspace(query.state);
    // The state must be the one this browser was given; any other return uses nothing up.
    if (workspaceId === undefined || !mine.holds(headers, query.state)) {
      return fail('state_invalid');
    }
    // Single use: the state is taken first, whatever happens next.
    const taken = await o.oauth.tenancy.runWorkspace({ workspaceId }, (ctx) =>
      o.oauth.states.take(ctx, query.state, provider, now()),
    );
    if (taken === undefined) return ended('state_invalid');
    const code = query.code;
    if (query.error !== undefined || code === undefined) return ended('access_denied');
    let grant;
    try {
      // The one web provider call (INT-2), with no transaction open (invariant 3).
      grant = await o.oauth.flows.exchange(provider, code, callback(provider));
    } catch (err) {
      o.logger.warn(
        {
          event: 'oauth.exchange_failed',
          workspaceId,
          channelAccountId: taken.channelAccountId,
          provider,
          err,
        },
        'OAuth code exchange failed',
      );
      return ended('exchange_failed');
    }
    try {
      await o.oauth.tenancy.runMember(
        { workspaceId, userId: taken.userId },
        async (ctx, access) => {
          // Only an admin who is still one may connect an account (Connections is admin-only).
          if (access.role !== 'admin') throw new ApiError({ status: 403, code: 'forbidden' });
          // EBAY-11, AMZ-13's rule for eBay: a disconnected account comes back; one whose data was
          // deleted while the seller was on eBay's page does not.
          if (
            provider === 'ebay' &&
            !(await o.oauth.ebay.shops.reopen(ctx, taken.channelAccountId))
          ) {
            throw new AccountGone();
          }
          await o.oauth.credentials.replace(
            ctx,
            taken.channelAccountId,
            provider,
            grant.refreshToken,
            grant.refreshTokenExpiresAt ?? undefined,
          );
          const { reauthCleared } = await o.connections.recordSuccess(
            ctx,
            taken.channelAccountId,
            now(),
            { tokenRefreshed: true },
          );
          if (reauthCleared) {
            await o.oauth.notifier.resolve(ctx, 'channel.auth_lost', {
              kind: 'channel_account',
              id: taken.channelAccountId,
            });
          }
          // EBAY-5: a new refresh token ends the 30-day warning.
          await o.oauth.notifier.resolve(ctx, 'channel.auth_expiring', {
            kind: 'channel_account',
            id: taken.channelAccountId,
          });
          if (provider === 'ebay') {
            await o.oauth.ebay.firstCall(ctx, taken.channelAccountId, now());
          }
          await o.oauth.audit.record(ctx, {
            action: 'connection.reauthorised',
            actor: { kind: 'user', userId: taken.userId },
            entityId: taken.channelAccountId,
            after: {
              provider,
              expires_at: grant.refreshTokenExpiresAt?.toISOString() ?? null,
            },
          });
        },
      );
    } catch (err) {
      // No longer an admin, or no longer a member at all: the token is not stored.
      if (err instanceof ApiError || err instanceof NotAMember) return ended('forbidden');
      if (err instanceof AccountGone) return ended('state_invalid');
      if (err instanceof WorkspaceLimitReached) return ended('account_limit');
      throw err;
    }
    return back(`connected=${encodeURIComponent(taken.channelAccountId)}`, mine.clear);
  };

  return {
    listConnections: async ({ tenant }) => {
      const items = await o.connections.list(tenant, now());
      const maintenance = await o.connections.maintenance(tenant);
      return {
        status: 200,
        body: {
          items: items.map(connectionBody),
          maintenance: { on: maintenance.on, since: iso(maintenance.since) },
        },
      };
    },

    listAccountStates: async ({ tenant }) => ({
      status: 200,
      body: {
        items: (await o.connections.states(tenant)).map((a) => ({
          id: a.id,
          provider: a.provider,
          display_name: a.displayName,
          company_id: a.companyId,
          paused_at: a.pausedAt?.toISOString() ?? null,
          needs_reauth_at: a.needsReauthAt?.toISOString() ?? null,
          orders_read_at: a.ordersReadAt?.toISOString() ?? null,
        })),
      },
    }),

    getConnection: async ({ tenant, params }) => {
      const found = await o.connections.get(tenant, params.accountId, now());
      if (found === undefined) throw new ApiError({ status: 404, code: 'not_found' });
      return { status: 200, body: detail(found) };
    },

    setKillSwitch: async ({ tenant, session, params, body: input, request }) => {
      const found = await o.connections.get(tenant, params.accountId, now());
      if (found === undefined) throw new ApiError({ status: 404, code: 'not_found' });
      // One transaction: the switch, its audit row and, on resume, the waiting writes' jobs.
      if (await o.connections.setPaused(tenant, found.id, input.paused, now())) {
        await o.audit?.record(tenant, {
          action: 'kill_switch.changed',
          actor: { kind: 'user', userId: session.userId },
          entityId: found.id,
          before: { paused: !input.paused },
          after: { paused: input.paused },
          ip: request.ip,
        });
        if (!input.paused) await o.outbound?.resumeAccount(tenant, found.id);
      }
      const after = await o.connections.get(tenant, found.id, now());
      if (after === undefined) throw new ApiError({ status: 404, code: 'not_found' });
      return { status: 200, body: connectionBody(after) };
    },

    startAuthorisation: async ({ tenant, session, params }) => {
      const found = await o.connections.get(tenant, params.accountId, now());
      if (found === undefined) throw new ApiError({ status: 404, code: 'not_found' });
      if (!isOAuth(found.provider)) {
        throw new ApiError({
          status: 409,
          code: 'conflict',
          detail: 'This account connects with an API key, not a provider sign-in',
        });
      }
      if (found.provider === 'amazon' && o.amazon !== undefined) {
        const { amazon } = o;
        return reauthoriseAmazon({ ...o, amazon }, tenant, {
          accountId: found.id,
          userId: session.userId,
        });
      }
      if (found.provider === 'amazon_ads' && o.ads !== undefined) {
        const { ads } = o;
        return reauthoriseAds({ ...o, ads }, tenant, {
          accountId: found.id,
          userId: session.userId,
        });
      }
      if (await o.connections.dataDeleted(tenant, found.id)) {
        throw new ApiError({
          status: 409,
          code: 'conflict',
          detail:
            'The data of this account has been deleted: connect the seller again as a new account',
        });
      }
      const state = await o.oauth.states.create(
        tenant,
        { channelAccountId: found.id, userId: session.userId, provider: found.provider },
        now(),
      );
      const url = await consentPage(o.oauth.flows, found.provider, state, callback(found.provider));
      return {
        status: 200,
        body: { redirect_url: url },
        headers: { 'set-cookie': browser(found.provider).set(state) },
      };
    },

    oauthCallback: ({ params, query, request }) =>
      // AMZ-5: Amazon returns to /connect/amazon/callback, where the browser is checked too.
      params.provider === 'amazon'
        ? Promise.resolve(fail('state_invalid'))
        : finish(
            params.provider,
            {
              state: query.state,
              code: query.code ?? query.spapi_oauth_code,
              error: query.error,
            },
            request.headers,
          ),

    ebayConnectCallback: ({ query, request }) =>
      finish('ebay', { state: query.state, code: query.code }, request.headers),

    ebayConnectDeclined: async ({ query, request }) => {
      const mine = browser('ebay');
      // The seller said no on eBay's page: the state is used up, and nothing is stored.
      const workspaceId = query.state === undefined ? undefined : oauthStateWorkspace(query.state);
      if (
        query.state !== undefined &&
        workspaceId !== undefined &&
        mine.holds(request.headers, query.state)
      ) {
        const state = query.state;
        await o.oauth.tenancy.runWorkspace({ workspaceId }, (ctx) =>
          o.oauth.states.take(ctx, state, 'ebay', now()),
        );
        return back('error=access_denied', mine.clear);
      }
      return fail('access_denied');
    },

    previewBulkWrite: async ({ tenant, session, access, body: input }) => {
      const { bulk, handler } = bulkAction(input.action, access);
      const parsed = handler.params.safeParse(input.params ?? {});
      if (!parsed.success) {
        throw new ApiError({ status: 400, code: 'validation_failed', detail: 'Bad params' });
      }
      const ids = [...new Set(input.channel_account_ids)].sort();
      if (ids.length < 2) throw new ApiError({ status: 400, code: 'validation_failed' });
      // Every account must be one this user may see (RLS: their permitted companies).
      const accounts = await visible(tenant, ids);
      if (accounts === undefined) throw new ApiError({ status: 404, code: 'not_found' });
      const { token, expiresAt } = await bulk.confirmations.issue(
        tenant,
        { userId: session.userId, action: input.action, accountIds: ids, params: parsed.data },
        now(),
      );
      return {
        status: 200,
        body: {
          token,
          expires_at: expiresAt.toISOString(),
          action: input.action,
          accounts: accounts.map((a) => ({
            id: a.id,
            provider: a.provider,
            display_name: a.displayName,
            company_id: a.companyId,
            paused: a.pausedAt !== null,
          })),
        },
      };
    },

    confirmBulkWrite: async ({ tenant, session, access, body: input }) => {
      if (o.bulk === undefined) throw new ApiError({ status: 404, code: 'not_found' });
      const taken = await o.bulk.confirmations.take(tenant, input.token, session.userId, now());
      if (taken.outcome === 'not_found') throw new ApiError({ status: 404, code: 'not_found' });
      if (taken.outcome === 'conflict') {
        throw new ApiError({
          status: 409,
          code: 'conflict',
          detail: 'This confirmation has expired, was used, or is not yours: preview again',
        });
      }
      const { handler } = bulkAction(taken.action, access);
      // Exactly the previewed accounts, all still in this user's scope; otherwise nothing runs.
      const accounts = await visible(tenant, taken.accountIds);
      if (accounts === undefined) {
        throw new ApiError({ status: 409, code: 'conflict', detail: 'An account left your scope' });
      }
      const queued = await handler.run(tenant, {
        accounts,
        params: taken.params,
        userId: session.userId,
      });
      return {
        status: 202,
        body: { action: taken.action, account_count: accounts.length, queued },
      };
    },
  };

  /** The action's handler, for a user who may use its tab; 409 when no module offers it yet. */
  function bulkAction(action: BulkAction, access: MemberAccess) {
    const handler = o.bulk?.actions[action];
    if (o.bulk === undefined || handler === undefined) {
      throw new ApiError({
        status: 409,
        code: 'conflict',
        detail: 'This bulk action is not available yet',
      });
    }
    const ticked = access.tabs === 'all' || access.tabs.includes(handler.tab);
    if (access.role !== 'admin' && !ticked) throw new ApiError({ status: 403, code: 'forbidden' });
    return { bulk: o.bulk, handler };
  }

  /** The accounts by id, or undefined when any of them is not visible in this context. */
  async function visible(
    ctx: TenantContext,
    ids: readonly string[],
  ): Promise<Connection[] | undefined> {
    const all = await o.connections.list(ctx, now());
    const byId = new Map(all.map((c) => [c.id, c]));
    const found = ids.map((id) => byId.get(id));
    return found.every((c) => c !== undefined) ? found : undefined;
  }
}
