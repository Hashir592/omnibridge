import {
  adsConsentEndsAt,
  adsConsentWarnAt,
  amazonDeleteAt,
  ApiError,
  NotAMember,
  type TenantContext,
} from '@omnibridge/core';
import type { advertisingRoutes, OAuthReturnError } from '@omnibridge/contract';
import {
  AdsRefused,
  oauthStateWorkspace,
  WorkspaceLimitReached,
  type AdsAccountRepository,
  type AdsPickedProfile,
  type ChannelAccountRepository,
  type OAuthStateRepository,
} from '@omnibridge/db';
import { freshness } from './advertising.ts';
import type { ConnectionOptions } from './connections.ts';
import type { Handlers } from './contract.ts';
import { browserState, consentPage } from './oauth-browser.ts';

/*
 * Connecting an Amazon Ads account (T-1901: ADS-2, AD-5), the way a seller account is connected
 * (amazon.ts): Amazon's consent page, a state tied to this browser, the one code exchange web makes
 * (INT-2), and the worker reads the rest.
 */

export interface AdsConnectOptions {
  accounts: Pick<AdsAccountRepository, 'get' | 'authorise' | 'askProfiles' | 'setProfiles'>;
  channelAccounts: Pick<ChannelAccountRepository, 'create'>;
  /** Queues the read of the consent's profiles, in the caller's transaction. */
  readProfiles(ctx: TenantContext, channelAccountId: string, at: Date): Promise<void>;
  /** Queues the first read of a profile that was just picked. */
  readFigures(
    ctx: TenantContext,
    profile: Pick<AdsPickedProfile, 'id' | 'channelAccountId'>,
    at: Date,
  ): Promise<void>;
}

export type AdsOptions = Pick<ConnectionOptions, 'connections' | 'logger' | 'now'> & {
  oauth: Omit<ConnectionOptions['oauth'], 'states'> & {
    states: Pick<OAuthStateRepository, 'create' | 'createForNewAds' | 'take' | 'takeNew'>;
  };
  ads: AdsConnectOptions;
  /** PLAT-2: whether the Advertising module is on. The return from Amazon has no route check. */
  moduleOn(ctx: TenantContext): Promise<boolean>;
};

type AdsConnectHandlers = Pick<
  Handlers<typeof advertisingRoutes>,
  | 'connectAmazonAds'
  | 'amazonAdsConnectCallback'
  | 'getAmazonAdsConnection'
  | 'refreshAmazonAdsProfiles'
  | 'setAmazonAdsProfiles'
>;

const browser = browserState('__Host-ob_amazon_ads');
const notFound = () => new ApiError({ status: 404, code: 'not_found' });

/** The return address registered at Amazon. The exchange must name the same one. */
export const adsCallback = (appOrigin: string) => `${appOrigin}/connect/amazon-ads/callback`;

async function begin(o: Omit<AdsOptions, 'moduleOn'>, state: string) {
  const url = await consentPage(o.oauth.flows, 'amazon_ads', state, adsCallback(o.oauth.appOrigin));
  return {
    status: 200 as const,
    body: { redirect_url: url },
    headers: { 'set-cookie': browser.set(state) },
  };
}

/** Re-authorise: `startAuthorisation` on an Ads account. */
export async function reauthoriseAds(
  o: Omit<AdsOptions, 'moduleOn'>,
  tenant: TenantContext,
  input: { accountId: string; userId: string },
) {
  const now = (o.now ?? (() => new Date()))();
  const known = await o.ads.accounts.get(tenant, input.accountId, now);
  if (known === undefined) throw notFound();
  if (
    known.deletion !== null &&
    (known.deletion.cause === 'disconnected' || known.deletion.deletedAt)
  ) {
    throw new ApiError({
      status: 409,
      code: 'conflict',
      detail: 'This account was disconnected: connect Amazon Ads again as a new account',
    });
  }
  const state = await o.oauth.states.create(
    tenant,
    { channelAccountId: input.accountId, userId: input.userId, provider: 'amazon_ads' },
    now,
  );
  return begin(o, state);
}

export function adsConnectHandlers(options?: AdsOptions): AdsConnectHandlers {
  if (options === undefined) {
    const off = () => Promise.reject(notFound());
    return {
      connectAmazonAds: off,
      amazonAdsConnectCallback: () =>
        Promise.reject(new ApiError({ status: 503, code: 'service_unavailable' })),
      getAmazonAdsConnection: off,
      refreshAmazonAdsProfiles: off,
      setAmazonAdsProfiles: off,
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
  /** The round trip is over: the browser forgets the state. */
  const ended = (query: string) => back(query, browser.clear);

  const bodyOf = async (tenant: TenantContext, accountId: string) => {
    const a = await o.ads.accounts.get(tenant, accountId, now());
    if (a === undefined) throw notFound();
    return {
      authorised_at: a.authorisedAt.toISOString(),
      consent_ends_at: adsConsentEndsAt(a.authorisedAt).toISOString(),
      warn_at: adsConsentWarnAt(a.authorisedAt).toISOString(),
      deletion:
        a.deletion === null
          ? null
          : {
              cause: a.deletion.cause,
              started_at: a.deletion.startedAt.toISOString(),
              delete_at: amazonDeleteAt(a.deletion.startedAt).toISOString(),
              deleted_at: a.deletion.deletedAt?.toISOString() ?? null,
            },
      profiles_state: a.profilesState,
      profiles: a.profiles.map((p) => ({
        amazon_profile_id: p.amazonProfileId,
        name: p.name,
        can_edit: p.canEdit,
        picked: p.picked,
        amazon_account_id: p.amazonAccountId,
        freshness: p.freshness && freshness(p.freshness),
      })),
    };
  };

  return {
    connectAmazonAds: async ({ body, tenant, session }) => {
      // A company of another workspace, or one this admin does not see, is not there.
      if (!tenant.companyIds.includes(body.company_id)) throw notFound();
      const state = await o.oauth.states.createForNewAds(
        tenant,
        { companyId: body.company_id, displayName: body.display_name, userId: session.userId },
        now(),
      );
      return begin(o, state);
    },

    amazonAdsConnectCallback: async ({ query, request }) => {
      const { state, code } = query;
      const workspaceId = state === undefined ? undefined : oauthStateWorkspace(state);
      // The state must be ours and the one this browser was given. Any other return is turned away
      // before it can use a state up or reach Amazon.
      if (
        state === undefined ||
        workspaceId === undefined ||
        !browser.holds(request.headers, state)
      ) {
        return back('error=state_invalid');
      }
      // Single use: taken first, whatever happens next.
      const taken = await o.oauth.tenancy.runWorkspace({ workspaceId }, async (ctx) => ({
        fresh: await o.oauth.states.takeNew(ctx, state, now(), 'amazon_ads'),
        again: await o.oauth.states.take(ctx, state, 'amazon_ads', now()),
        on: await o.moduleOn(ctx),
      }));
      const userId = taken.fresh?.userId ?? taken.again?.userId;
      if (userId === undefined) return ended('error=state_invalid');
      if (query.error !== undefined || code === undefined) return ended('error=access_denied');
      if (!taken.on) return ended('error=module_off');

      let grant;
      try {
        // The one web provider call (INT-2), with no transaction open (invariant 3).
        grant = await o.oauth.flows.exchange('amazon_ads', code, adsCallback(o.oauth.appOrigin));
      } catch (err) {
        o.logger.warn(
          {
            event: 'oauth.exchange_failed',
            workspaceId,
            channelAccountId: taken.again?.channelAccountId,
            provider: 'amazon_ads',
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
            // Switched off while Amazon answered: nothing of it is kept.
            if (!(await o.moduleOn(ctx))) throw new ReturnRefused('module_off');
            const at = now();
            const account = await (taken.fresh === undefined
              ? sameAccount(ctx, taken.again?.channelAccountId ?? '')
              : newAccount(ctx, taken.fresh));
            const id = account.channelAccountId;
            if (!(await o.ads.accounts.authorise(ctx, account, at))) {
              throw new ReturnRefused('forbidden');
            }
            await o.oauth.credentials.replace(
              ctx,
              id,
              'amazon_ads',
              grant.refreshToken,
              adsConsentEndsAt(at),
            );
            await o.connections.recordSuccess(ctx, id, at, { tokenRefreshed: true });
            for (const type of [
              'channel.auth_lost',
              'channel.auth_expiring',
              'channel.deletion_scheduled',
            ] as const) {
              await o.oauth.notifier.resolve(ctx, type, { kind: 'channel_account', id });
            }
            await o.oauth.audit.record(ctx, {
              action: taken.fresh === undefined ? 'connection.reauthorised' : 'connection.added',
              actor: { kind: 'user', userId },
              entityId: id,
              after:
                taken.fresh === undefined
                  ? { provider: 'amazon_ads', expires_at: adsConsentEndsAt(at).toISOString() }
                  : {
                      provider: 'amazon_ads',
                      company_id: taken.fresh.companyId,
                      display_name: taken.fresh.displayName,
                    },
            });
            await o.ads.readProfiles(ctx, id, at);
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

    getAmazonAdsConnection: async ({ params, tenant }) => ({
      status: 200,
      body: await bodyOf(tenant, params.accountId),
    }),

    refreshAmazonAdsProfiles: async ({ params, tenant }) => {
      if (!(await o.ads.accounts.askProfiles(tenant, params.accountId))) throw notFound();
      await o.ads.readProfiles(tenant, params.accountId, now());
      return { status: 202, body: await bodyOf(tenant, params.accountId) };
    },

    setAmazonAdsProfiles: async ({ params, body, tenant, session, request }) => {
      const at = now();
      const { added } = await o.ads.accounts
        .setProfiles(
          tenant,
          { actor: { kind: 'user', userId: session.userId }, ip: request.ip },
          {
            channelAccountId: params.accountId,
            profiles: body.profiles.map((p) => ({
              amazonProfileId: p.amazon_profile_id,
              amazonAccountId: p.amazon_account_id,
            })),
            deleteRemoved: body.delete_removed,
          },
          at,
        )
        .catch((err: unknown) => {
          throw err instanceof AdsRefused ? refusals[err.code]() : err;
        });
      for (const id of added) {
        await o.ads.readFigures(tenant, { id, channelAccountId: params.accountId }, at);
      }
      return { status: 200, body: await bodyOf(tenant, params.accountId) };
    },
  };

  async function newAccount(
    ctx: TenantContext,
    wanted: { companyId: string; displayName: string },
  ) {
    if (!ctx.companyIds.includes(wanted.companyId)) throw new ReturnRefused('forbidden');
    const channelAccountId = await o.ads.channelAccounts.create(ctx, {
      companyId: wanted.companyId,
      provider: 'amazon_ads',
      displayName: wanted.displayName,
    });
    return { channelAccountId, companyId: wanted.companyId };
  }

  async function sameAccount(ctx: TenantContext, id: string) {
    const found = await o.connections.get(ctx, id, now());
    if (found === undefined) throw new ReturnRefused('forbidden');
    return { channelAccountId: id, companyId: found.companyId };
  }
}

const refusals = {
  not_found: notFound,
  /** AMZ-7's rule: it says nothing about where the profile is. */
  already_connected: () =>
    new ApiError({
      status: 409,
      code: 'already_connected',
      detail: 'This Ads profile is already connected to another company',
    }),
  confirmation_required: () =>
    new ApiError({
      status: 409,
      code: 'confirmation_required',
      detail: 'A profile that is left out loses its Ads data at once: confirm this first',
    }),
};

/** Ends the return inside its transaction, so that everything it wrote is undone. */
class ReturnRefused extends Error {
  readonly code: OAuthReturnError;

  constructor(code: OAuthReturnError) {
    super(`Amazon Ads return refused: ${code}`);
    this.name = 'ReturnRefused';
    this.code = code;
  }
}

function refusalOf(err: unknown): OAuthReturnError | undefined {
  if (err instanceof ReturnRefused) return err.code;
  if (err instanceof WorkspaceLimitReached) return 'account_limit';
  // No longer a member at all.
  if (err instanceof NotAMember) return 'forbidden';
  return undefined;
}
