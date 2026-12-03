import { providerDay, type TenantContext } from '@omnibridge/core';
import type { EbayRateLimitRepository, EbayRateRow } from '@omnibridge/db';
import { capsFromRates } from '@omnibridge/governor-ebay';
import type { Logger } from '@omnibridge/logger';
import { EBAY_APIS } from '@omnibridge/provider-ebay';
import {
  callSession,
  type AccessToken,
  type ChannelAdapter,
  type SyncPorts,
} from '@omnibridge/provider-kit';
import { ebayLimitsJob, type JobQueue, type PhasedHandler } from '@omnibridge/queue';

/** The eBay calls the hourly read makes (EBAY-8). */
export interface EbayLimitsAdapter extends Pick<ChannelAdapter, 'authenticate'> {
  appToken(): Promise<AccessToken>;
  rateLimits(app: AccessToken): Promise<EbayRateRow[]>;
  userRateLimits(access: AccessToken): Promise<EbayRateRow[]>;
}

type Result = { accounts: number; read: number; app: boolean };

/**
 * ebay.limits (EBAY-8, EBAY-5, F-M07-T0702-02): one workspace's hourly read of eBay's figures.
 * Each eBay account's getUserRateLimits is stored under the workspace; it also proves the token
 * still works, so a revoked one is marked Needs re-authorisation within the hour. One job an
 * hour, app-wide, also reads getRateLimits with an application token and sets the day's caps.
 * Every call goes through the governor first (RL-2); no transaction is open across a call.
 */
export function ebayLimitsHandler(deps: {
  ports: Omit<SyncPorts, 'cursors'>;
  connections: {
    list(
      ctx: TenantContext,
      now: Date,
    ): Promise<readonly { id: string; provider: string; status: string }[]>;
  };
  limits: Pick<EbayRateLimitRepository, 'claimAppRead' | 'store' | 'setCaps'>;
  adapter: () => Promise<EbayLimitsAdapter>;
  logger: Logger;
}): PhasedHandler<Record<string, never>, Result> {
  const { ports } = deps;
  const now = ports.now ?? (() => new Date());
  return {
    prepare: async (job) => {
      const workspaceId = job.envelope.workspace_id;
      const actor = { workspaceId };
      const ids = await ports.tenancy.runWorkspace(actor, async (ctx) =>
        (await deps.connections.list(ctx, now())).filter(
          (a) => a.provider === 'ebay' && a.status !== 'disconnected',
        ),
      );
      const adapter = await deps.adapter();
      const result: Result = { accounts: ids.length, read: 0, app: false };
      for (const { id } of ids) {
        const start = await ports.tenancy.runWorkspace(actor, async (ctx) => {
          const account = await ports.accounts.get(ctx, id, now());
          if (account === undefined || account.status === 'disconnected') return undefined;
          const credential = await ports.credentials.read(ctx, id, 'ebay');
          return credential === undefined ? undefined : { account, credential };
        });
        if (start === undefined) continue;
        const session = callSession(ports, {
          workspaceId,
          channelAccountId: id,
          companyId: start.account.companyId,
          provider: 'ebay',
          authApi: EBAY_APIS.identity,
          credential: start.credential,
          authenticate: (c) => adapter.authenticate(c),
        });
        try {
          const own = await session.call(EBAY_APIS.analytics, (access) =>
            adapter.userRateLimits(access),
          );
          await ports.tenancy.runWorkspace(actor, (ctx) => deps.limits.store(ctx, id, own, now()));
          result.read += 1;
          const claimed =
            !result.app &&
            (await ports.tenancy.runWorkspace(actor, (ctx) =>
              deps.limits.claimAppRead(ctx, now()),
            ));
          if (claimed) {
            const app = await session.call(EBAY_APIS.appToken, () => adapter.appToken());
            const rates = await session.call(EBAY_APIS.analytics, () => adapter.rateLimits(app));
            await ports.tenancy.runWorkspace(actor, async (ctx) => {
              await deps.limits.store(ctx, null, rates, now());
              await deps.limits.setCaps(
                ctx,
                providerDay('ebay', now()),
                capsFromRates(rates),
                now(),
              );
            });
            result.app = true;
          }
          await ports.tenancy.runWorkspace(actor, (ctx) => session.succeeded(ctx));
        } catch (err) {
          await ports.tenancy.runWorkspace(actor, (ctx) => session.failed(ctx, err));
          await session.reportParser(err);
          deps.logger.warn(
            {
              event: 'ebay.limits_failed',
              workspaceId,
              channelAccountId: id,
              err: err instanceof Error ? err.name : 'unknown',
            },
            'eBay limits not read for an account',
          );
        }
      }
      return result;
    },
    commit: (_job, prepared) => Promise.resolve(prepared),
  };
}

/** Hourly: one ebay.limits job per workspace. */
export async function sweepEbayLimits({
  directory,
  queue,
  now = new Date(),
}: {
  directory: { listIds(): Promise<string[]> };
  queue: Pick<JobQueue, 'send'>;
  now?: Date;
}): Promise<number> {
  const hour = now.toISOString().slice(0, 13);
  const ids = await directory.listIds();
  for (const workspaceId of ids) {
    await queue.send(ebayLimitsJob, {
      ctx: { workspaceId, companyIds: [] },
      idempotencyKey: `ebay.limits:${hour}`,
      payload: {},
    });
  }
  return ids.length;
}
