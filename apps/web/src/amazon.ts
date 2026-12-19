import { timingSafeEqual } from 'node:crypto';
import {
  AMAZON_AUTH_LIMIT,
  AMAZON_AUTH_WARN_AT,
  amazonDeleteAt,
  amazonReauthoriseBy,
  amazonSecretExpiresAt,
  amazonSecretRemindersAt,
  ApiError,
  NotAMember,
  SELLING_PARTNER_ID,
  type TenantContext,
} from '@omnibridge/core';
import type { amazonRoutes, OAuthReturnError } from '@omnibridge/contract';
import {
  oauthStateWorkspace,
  SellerAlreadyConnected,
  WorkspaceLimitReached,
  type AmazonAccountRepository,
  type AmazonAppCount,
  type AppSecretStore,
  type ChannelAccountRepository,
  type OAuthStateRepository,
} from '@omnibridge/db';
import { readCookie } from './auth/cookies.ts';
import type { ConnectionOptions } from './connections.ts';
import type { Handlers } from './contract.ts';

/** What connecting an Amazon seller needs beyond the shared OAuth parts (T-1801). */
export interface AmazonConnectOptions {
  accounts: Pick<AmazonAccountRepository, 'get' | 'authorise' | 'authorisationsUsed'>;
  channelAccounts: Pick<ChannelAccountRepository, 'create' | 'restore'>;
  /**
   * AMZ-6 (6): queues the first call (marketplace participations) in the caller's transaction. The
   * worker makes it (invariant 15), and starts the first sync once it has proved the account.
   */
  firstCall(ctx: TenantContext, channelAccountId: string, at: Date): Promise<void>;
}

/** PLAT-2, AMZ-2, AMZ-10: what the console shows of the Amazon app. Counts and dates only. */
export interface AmazonAppOptions {
  count: Pick<AmazonAppCount, 'authorisationsUsed'>;
  secrets: Pick<AppSecretStore, 'list'>;
}

type AmazonOAuth = Omit<ConnectionOptions['oauth'], 'states'> & {
  states: Pick<OAuthStateRepository, 'create' | 'take' | 'createForNew' | 'takeNew'>;
};

/** The connection options with Amazon's part present. */
export type AmazonOptions = Pick<ConnectionOptions, 'connections' | 'logger' | 'now'> & {
  oauth: AmazonOAuth;
  amazon: AmazonConnectOptions;
};

const COOKIE = '__Host-ob_amazon';
const COOKIE_SECONDS = 600;
/** Lax, not Strict: it has to come back with the browser that Amazon sends here. */
const cookie = (value: string, seconds: number) =>
  `${COOKIE}=${value}; Path=/; Max-Age=${String(seconds)}; HttpOnly; Secure; SameSite=Lax`;

/** AMZ-5: the pages Amazon's login step may name. Anything else is not followed. */
const AMAZON_HOSTS: ReadonlySet<string> = new Set([
  'sellercentral.amazon.co.uk',
  'sellercentral-europe.amazon.com',
  'sellercentral.amazon.com',
  'amazon.co.uk',
  'amazon.com',
]);
const CONFIRM_PATH = '/apps/authorize/confirm/';

function amazonConfirmUrl(value: string): URL | undefined {
  const url = URL.parse(value);
  if (url === null || url.protocol !== 'https:' || url.port !== '') return undefined;
  if (url.username !== '' || url.password !== '') return undefined;
  return AMAZON_HOSTS.has(url.hostname) && url.pathname.startsWith(CONFIRM_PATH) ? url : undefined;
}

function sameState(a: string, b: string): boolean {
  const [x, y] = [Buffer.from(a), Buffer.from(b)];
  return x.length === y.length && timingSafeEqual(x, y);
}

const iso = (d: Date | null) => d?.toISOString() ?? null;
const notFound = () => new ApiError({ status: 404, code: 'not_found' });

/** AMZ-5: where Amazon sends the seller back. */
export const amazonCallback = (appOrigin: string) => `${appOrigin}/connect/amazon/callback`;

/**
 * Starts the consent round trip (AMZ-6 1 and 2): the page to send the browser to, and the cookie
 * that ties the return to this browser. Without it, a link made in one workspace could be opened by
 * a seller who never asked for it, and their account would end up in that workspace.
 */
async function begin(o: AmazonOptions, state: string) {
  const url = await o.oauth.flows.consent('amazon', state, amazonCallback(o.oauth.appOrigin));
  if (url === undefined) {
    throw new ApiError({
      status: 409,
      code: 'conflict',
      detail: 'Connecting this provider is not available here yet',
    });
  }
  return {
    status: 200 as const,
    body: { redirect_url: url },
    headers: { 'set-cookie': cookie(state, COOKIE_SECONDS) },
  };
}

/** Re-authorise, or reconnect after Disconnect: `startAuthorisation` on an Amazon account. */
export async function reauthoriseAmazon(
  o: AmazonOptions,
  tenant: TenantContext,
  input: { accountId: string; userId: string },
) {
  const now = (o.now ?? (() => new Date()))();
  const known = await o.amazon.accounts.get(tenant, input.accountId, now);
  if (known?.deletion?.deletedAt != null) {
    throw new ApiError({
      status: 409,
      code: 'conflict',
      detail:
        'The data of this account has been deleted: connect the seller again as a new account',
    });
  }
  const state = await o.oauth.states.create(
    tenant,
    { channelAccountId: input.accountId, userId: input.userId, provider: 'amazon' },
    now,
  );
  return begin(o, state);
}

/** M18 Amazon core (T-1801): connecting a seller, and one account's Amazon details. */
export function amazonHandlers(
  options?: AmazonOptions,
  app?: AmazonAppOptions,
): Handlers<typeof amazonRoutes> {
  const unavailable = () =>
    Promise.reject(new ApiError({ status: 503, code: 'service_unavailable' }));
  const getAmazonApp: Handlers<typeof amazonRoutes>['getAmazonApp'] = async ({ platform }) => {
    if (app === undefined) return unavailable();
    const used = await app.count.authorisationsUsed();
    const lwa = (await app.secrets.list(platform.userId)).find(
      (s) => s.name === 'amazon.lwa_client_secret',
    );
    const slot = (set: { setAt: Date } | null | undefined) =>
      set === null || set === undefined
        ? null
        : {
            set_at: set.setAt.toISOString(),
            expires_at: amazonSecretExpiresAt(set.setAt).toISOString(),
            reminders_at: amazonSecretRemindersAt(set.setAt).map((d) => d.toISOString()),
          };
    return {
      status: 200,
      body: {
        authorisations: { used, limit: AMAZON_AUTH_LIMIT, warn_at: AMAZON_AUTH_WARN_AT },
        lwa_secret: { current: slot(lwa?.current), next: slot(lwa?.next) },
      },
    };
  };
  if (options === undefined) {
    return {
      connectAmazon: () => Promise.reject(notFound()),
      getAmazonConnection: () => Promise.reject(notFound()),
      amazonConnectLogin: unavailable,
      amazonConnectCallback: unavailable,
      getAmazonApp,
    };
  }
  const o = options;
  const now = o.now ?? (() => new Date());
  const back = (query: string, setCookie?: string) => ({
    status: 303 as const,
    body: null,
    headers: {
      location: `${o.oauth.appOrigin}/connections?${query}`,
      ...(setCookie === undefined ? {} : { 'set-cookie': setCookie }),
    },
  });
  const fail = (code: OAuthReturnError) => back(`error=${code}`);
  /** The round trip is over: the browser forgets the state. */
  const ended = (query: string) => back(query, cookie('', 0));

  return {
    connectAmazon: async ({ body, tenant, session }) => {
      // A company of another workspace, or one this admin does not see, is not there.
      if (!tenant.companyIds.includes(body.company_id)) throw notFound();
      if ((await o.amazon.accounts.authorisationsUsed(tenant)) >= AMAZON_AUTH_LIMIT) {
        throw new ApiError({
          status: 409,
          code: 'amazon_auth_limit',
          detail: 'OmniBridge cannot connect more Amazon accounts right now',
        });
      }
      const state = await o.oauth.states.createForNew(
        tenant,
        {
          companyId: body.company_id,
          displayName: body.display_name,
          userId: session.userId,
        },
        now(),
      );
      return begin(o, state);
    },

    getAmazonConnection: async ({ params, tenant }) => {
      const a = await o.amazon.accounts.get(tenant, params.accountId, now());
      if (a === undefined) throw notFound();
      return {
        status: 200,
        body: {
          selling_partner_id: a.sellingPartnerId,
          authorised_at: a.authorisedAt.toISOString(),
          reauthorise_by: amazonReauthoriseBy(a.authorisedAt).toISOString(),
          previous_token_until: iso(a.previousTokenUntil),
          uk_confirmed_at: iso(a.ukConfirmedAt),
          deletion:
            a.deletion === null
              ? null
              : {
                  cause: a.deletion.cause,
                  started_at: a.deletion.startedAt.toISOString(),
                  delete_at: amazonDeleteAt(a.deletion.startedAt).toISOString(),
                  deleted_at: iso(a.deletion.deletedAt),
                },
        },
      };
    },

    amazonConnectLogin: ({ query, request }) => {
      const state = readCookie(request.headers, COOKIE);
      const to = amazonConfirmUrl(query.amazon_callback_uri);
      if (state === undefined || oauthStateWorkspace(state) === undefined || to === undefined) {
        return Promise.resolve(fail('start_in_app'));
      }
      to.searchParams.set('amazon_state', query.amazon_state);
      to.searchParams.set('state', state);
      to.searchParams.set('redirect_uri', amazonCallback(o.oauth.appOrigin));
      to.searchParams.set('version', AMAZON_DRAFT_VERSION);
      return Promise.resolve({ status: 303, body: null, headers: { location: to.href } });
    },

    amazonConnectCallback: async ({ query, request }) => {
      const mine = readCookie(request.headers, COOKIE);
      // AMZ-6 (4): the state must be there, be ours, and be the one this browser was given. Any
      // other return is turned away before it can use a state up or reach Amazon.
      if (query.state === undefined) {
        return fail(mine === undefined ? 'start_in_app' : 'state_invalid');
      }
      const workspaceId = oauthStateWorkspace(query.state);
      if (workspaceId === undefined || mine === undefined || !sameState(mine, query.state)) {
        return fail('state_invalid');
      }
      const state = query.state;
      // Single use: taken first, whatever happens next.
      const taken = await o.oauth.tenancy.runWorkspace({ workspaceId }, async (ctx) => ({
        fresh: await o.oauth.states.takeNew(ctx, state, now()),
        again: await o.oauth.states.take(ctx, state, 'amazon', now()),
      }));
      const userId = taken.fresh?.userId ?? taken.again?.userId;
      if (userId === undefined) return ended('error=state_invalid');
      const code = query.spapi_oauth_code;
      const sellingPartnerId = query.selling_partner_id;
      if (
        code === undefined ||
        sellingPartnerId === undefined ||
        !SELLING_PARTNER_ID.test(sellingPartnerId)
      ) {
        return ended('error=access_denied');
      }

      let grant;
      try {
        // The one web provider call (INT-2), with no transaction open (invariant 3).
        grant = await o.oauth.flows.exchange('amazon', code, amazonCallback(o.oauth.appOrigin));
      } catch (err) {
        o.logger.warn(
          {
            event: 'oauth.exchange_failed',
            workspaceId,
            channelAccountId: taken.again?.channelAccountId,
            provider: 'amazon',
            err,
          },
          'OAuth code exchange failed',
        );
        return ended('error=exchange_failed');
      }

      try {
        const accountId = await o.oauth.tenancy.runMember(
          { workspaceId, userId },
          async (ctx, access) => {
            // Only an admin who is still one may connect an account (Connections is admin-only).
            if (access.role !== 'admin') throw new ReturnRefused('forbidden');
            const id = await (taken.fresh === undefined
              ? sameAccount(ctx, taken.again?.channelAccountId ?? '', sellingPartnerId)
              : newAccount(ctx, taken.fresh, sellingPartnerId));
            await o.oauth.credentials.replace(
              ctx,
              id,
              'amazon',
              grant.refreshToken,
              grant.refreshTokenExpiresAt ?? undefined,
            );
            await o.connections.recordSuccess(ctx, id, now(), { tokenRefreshed: true });
            const record = { kind: 'channel_account' as const, id };
            for (const type of [
              'channel.auth_lost',
              'channel.auth_expiring',
              'channel.deletion_scheduled',
            ] as const) {
              await o.oauth.notifier.resolve(ctx, type, record);
            }
            // AMZ-12: the platform admins' notice clears with the workspace's.
            await o.oauth.notifier.resolvePlatform(ctx, 'platform.amazon_reauth_needed', record);
            await o.oauth.audit.record(ctx, {
              action: taken.fresh === undefined ? 'connection.reauthorised' : 'connection.added',
              actor: { kind: 'user', userId },
              entityId: id,
              after:
                taken.fresh === undefined
                  ? { provider: 'amazon', expires_at: null }
                  : {
                      provider: 'amazon',
                      company_id: taken.fresh.companyId,
                      display_name: taken.fresh.displayName,
                    },
            });
            await o.amazon.firstCall(ctx, id, now());
            return id;
          },
        );
        return ended(`connected=${encodeURIComponent(accountId)}`);
      } catch (err) {
        // The transaction is undone: no account, and the token is not stored.
        const refused = refusalOf(err);
        if (refused !== undefined) return ended(`error=${refused}`);
        throw err;
      }
    },

    getAmazonApp,
  };

  async function newAccount(
    ctx: TenantContext,
    wanted: { companyId: string; displayName: string },
    sellingPartnerId: string,
  ): Promise<string> {
    if (!ctx.companyIds.includes(wanted.companyId)) throw new ReturnRefused('forbidden');
    const id = await o.amazon.channelAccounts.create(ctx, {
      companyId: wanted.companyId,
      provider: 'amazon',
      displayName: wanted.displayName,
      // FA-16: a new account holds its stock writes until its first clean reconciliation.
      holdStockPush: true,
    });
    const account = { channelAccountId: id, companyId: wanted.companyId, sellingPartnerId };
    await o.amazon.accounts.authorise(ctx, account, now());
    return id;
  }

  async function sameAccount(
    ctx: TenantContext,
    id: string,
    sellingPartnerId: string,
  ): Promise<string> {
    const found = await o.connections.get(ctx, id, now());
    if (found === undefined) throw new ReturnRefused('forbidden');
    const account = { channelAccountId: id, companyId: found.companyId, sellingPartnerId };
    if ((await o.amazon.accounts.authorise(ctx, account, now())) === 'mismatch') {
      throw new ReturnRefused('account_mismatch');
    }
    // AMZ-13: reconnecting after Disconnect brings the account back.
    await o.amazon.channelAccounts.restore(ctx, id);
    return id;
  }
}

/** Ends the return inside its transaction, so that everything it wrote is undone. */
class ReturnRefused extends Error {
  readonly code: OAuthReturnError;

  constructor(code: OAuthReturnError) {
    super(`Amazon return refused: ${code}`);
    this.name = 'ReturnRefused';
    this.code = code;
  }
}

function refusalOf(err: unknown): OAuthReturnError | undefined {
  if (err instanceof ReturnRefused) return err.code;
  if (err instanceof SellerAlreadyConnected) return 'already_connected';
  if (err instanceof WorkspaceLimitReached) return 'account_limit';
  // No longer a member at all.
  if (err instanceof NotAMember) return 'forbidden';
  return undefined;
}

/** AMZ-2, AMZ-6 (2): sent while the app is in Draft; it goes once Amazon lists the app. */
export const AMAZON_DRAFT_VERSION = 'beta';
