import { providerDay, type TenantContext } from '@omnibridge/core';
import type { EbayRateLimitRepository, EbayRateRow, OrderIngest } from '@omnibridge/db';
import { capsFromRates } from '@omnibridge/governor-ebay';
import type { Logger } from '@omnibridge/logger';
import { EBAY_APIS } from '@omnibridge/provider-ebay';
import {
  callSession,
  type AccessToken,
  type ChannelAdapter,
  type SyncPorts,
} from '@omnibridge/provider-kit';
import { ebayHourlyJob, type JobQueue, type PhasedHandler } from '@omnibridge/queue';

/** The eBay calls the hourly read makes (EBAY-8). */
export interface EbayHourlyAdapter extends Pick<ChannelAdapter, 'authenticate'> {
  appToken(): Promise<AccessToken>;
  rateLimits(app: AccessToken): Promise<EbayRateRow[]>;
  userRateLimits(access: AccessToken): Promise<EbayRateRow[]>;
  shippingFulfilments(access: AccessToken, orderId: string): Promise<{ shippedAt: Date | null }[]>;
}

/** S5's needs-validation 2: real ship dates read per account and hour, at most. */
export const SHIP_DATES_PER_HOUR = 20;

type Result = { accounts: number; read: number; app: boolean; shipDates: number };

/**
 * ebay.hourly (EBAY-8, EBAY-5, F-M07-T0702-02): one workspace's hourly read of eBay's figures.
 * Each eBay account's getUserRateLimits is stored under the workspace; it also proves the token
 * still works, so a revoked one is marked Needs re-authorisation within the hour. One job an
 * hour, app-wide, also reads getRateLimits with an application token and sets the day's caps.
 * Every call goes through the governor first (RL-2); no transaction is open across a call.
 */
export function ebayHourlyHandler(deps: {
  ports: Omit<SyncPorts, 'cursors'>;
  connections: {
    list(
      ctx: TenantContext,
      now: Date,
    ): Promise<readonly { id: string; provider: string; status: string }[]>;
  };
  limits: Pick<EbayRateLimitRepository, 'claimAppRead' | 'store' | 'setCaps'>;
  /** PS-036 (a): orders shipped on eBay whose dispatch date is still a stand-in. */
  orders?: Pick<OrderIngest, 'estimatedDispatches' | 'realDispatch'>;
  adapter: () => Promise<EbayHourlyAdapter>;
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
      const result: Result = { accounts: ids.length, read: 0, app: false, shipDates: 0 };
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
            // The app's own keyset, not this seller's: a failure here is logged and never
            // counted against the account (INT-4). The claim is spent; the next hour tries again.
            try {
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
            } catch (err) {
              await session.reportParser(err);
              deps.logger.error(
                {
                  event: 'ebay.app_limits_failed',
                  workspaceId,
                  err: err instanceof Error ? err.name : 'unknown',
                },
                "eBay's app-wide limits not read this hour",
              );
            }
          }
          // S5's needs-validation 2: eBay's getOrders has no ship date, so an order first seen
          // shipped got a stand-in; its fulfilments say when it really left (PS-036 a).
          const orders = deps.orders;
          if (orders !== undefined) {
            const due = await ports.tenancy.runWorkspace(actor, (ctx) =>
              orders.estimatedDispatches(
                ctx,
                id,
                SHIP_DATES_PER_HOUR,
                now().toISOString().slice(0, 13),
              ),
            );
            for (const o of due) {
              const held = await session.call(EBAY_APIS.orders, (access) =>
                adapter.shippingFulfilments(access, o.externalOrderId),
              );
              const dates = held.flatMap((f) => (f.shippedAt === null ? [] : [f.shippedAt]));
              if (dates.length === 0) continue;
              const first = new Date(Math.min(...dates.map((d) => d.getTime())));
              if (
                await ports.tenancy.runWorkspace(actor, (ctx) =>
                  orders.realDispatch(ctx, o.orderId, first),
                )
              ) {
                result.shipDates += 1;
              }
            }
          }
          await ports.tenancy.runWorkspace(actor, (ctx) => session.succeeded(ctx));
        } catch (err) {
          await ports.tenancy.runWorkspace(actor, (ctx) => session.failed(ctx, err));
          await session.reportParser(err);
          deps.logger.warn(
            {
              event: 'ebay.hourly_failed',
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

/** Hourly: one ebay.hourly job per workspace. */
export async function sweepEbayHourly({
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
    await queue.send(ebayHourlyJob, {
      ctx: { workspaceId, companyIds: [] },
      idempotencyKey: `ebay.hourly:${hour}`,
      payload: {},
    });
  }
  return ids.length;
}
