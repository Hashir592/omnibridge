/**
 * One eBay shop is one account (T-2107, ADR-123): after every sign-in the worker asks eBay which shop
 * it was, and until eBay has answered nothing else of the account is read or written.
 */
import type { TenantContext } from '@omnibridge/core';
import {
  EbayShopTaken,
  type AccountCredentials,
  type Connection,
  type EbayShopRefusal,
  type EbayShopRepository,
} from '@omnibridge/db';
import type { Logger } from '@omnibridge/logger';
import { EBAY_APIS, type EbaySellerIdApi } from '@omnibridge/provider-ebay';
import {
  AccessTokenCache,
  callSession,
  type ChannelAdapter,
  type SyncPorts,
} from '@omnibridge/provider-kit';
import {
  listingsDiscoverJob,
  PermanentJobError,
  syncPollJob,
  type JobQueue,
  type PhasedHandler,
} from '@omnibridge/queue';
import { callFailed } from './amazon.ts';

export type EbayFirstCallResult =
  | { skipped: 'disconnected' | 'checked' | 'superseded' }
  | { checked: 'confirmed' | EbayShopRefusal };

type Accounts = SyncPorts['accounts'];

/**
 * The gate: an eBay account whose present sign-in is not proven reads as disconnected, so syncs, scans
 * and writes leave it alone. `unproven` makes a write wait instead of fail, while the answer is on its
 * way; an account that must be signed in to again anyway gives a write nothing to wait for.
 */
export function gateEbayAccounts(accounts: {
  get(
    ctx: TenantContext,
    id: string,
    now: Date,
  ): Promise<Pick<Connection, 'provider' | 'companyId' | 'status' | 'ebaySignIn'> | undefined>;
}): Accounts {
  return {
    async get(ctx, id, now) {
      const account = await accounts.get(ctx, id, now);
      if (account === undefined || account.ebaySignIn?.state !== 'checking') return account;
      return {
        provider: account.provider,
        companyId: account.companyId,
        status: 'disconnected',
        ...(account.status === 'needs_reauth' ? {} : { unproven: true as const }),
      };
    },
  };
}

/**
 * The same gate where the sign-in is read: a seller may sign in again just after a job found its
 * account open, and that new sign-in is not used either before eBay has named its shop.
 */
export function provenEbayCredentials(
  credentials: SyncPorts['credentials'],
  shops: Pick<EbayShopRepository, 'proven'>,
): SyncPorts['credentials'] {
  return {
    async read(ctx, channelAccountId, provider) {
      const credential = await credentials.read(ctx, channelAccountId, provider);
      if (provider !== 'ebay' || credential === undefined) return credential;
      return (await shops.proven(ctx, channelAccountId)) ? credential : undefined;
    },
  };
}

/**
 * ebay.first_call: one getUser call. A new shop, or the account's own, is confirmed, and its first
 * listing scan and order poll start. A shop that is another account here, that is connected in another
 * workspace, or that is not this account's, is refused: the sign-in is deleted and nothing else is
 * read. The answer holds for the sign-in it was asked with only: a newer one has its own first call.
 */
export function ebayFirstCallHandler(deps: {
  /** Not gated: this job is what opens the gate. */
  ports: Omit<SyncPorts, 'cursors'>;
  shops: Pick<EbayShopRepository, 'proven' | 'confirm' | 'refusal' | 'refuse'>;
  credentials: Pick<AccountCredentials, 'readCurrent' | 'removeAll'>;
  adapter: () => Promise<Pick<ChannelAdapter, 'authenticate'> & EbaySellerIdApi>;
  queue: Pick<JobQueue, 'send'>;
  logger: Logger;
}): PhasedHandler<Record<string, never>, EbayFirstCallResult> {
  const { ports, shops } = deps;
  const now = ports.now ?? (() => new Date());
  // Keyed by the sign-in, so a retry sends the same two jobs and the queue keeps one of each.
  const startSync = async (ctx: TenantContext, id: string, credentialId: string) => {
    await deps.queue.send(listingsDiscoverJob, {
      ctx,
      channelAccountId: id,
      idempotencyKey: `listings.discover:${id}:first:${credentialId}`,
      payload: {},
    });
    await deps.queue.send(syncPollJob, {
      ctx,
      channelAccountId: id,
      idempotencyKey: `sync.poll:ebay.orders:${id}:first:${credentialId}`,
      payload: { stream: 'ebay.orders' },
    });
  };

  return {
    prepare: async (job) => {
      const id = job.envelope.channel_account_id;
      if (id === undefined) throw new PermanentJobError('ebay.no_account');
      const workspaceId = job.envelope.workspace_id;
      const actor = { workspaceId };
      const start = await ports.tenancy.runWorkspace(actor, async (ctx) => {
        const account = await ports.accounts.get(ctx, id, now());
        if (account?.provider !== 'ebay' || account.status === 'disconnected') return undefined;
        const credential = await deps.credentials.readCurrent(ctx, id, 'ebay');
        if (credential === undefined) return undefined;
        if (await shops.proven(ctx, id)) {
          await startSync(ctx, id, credential.id);
          return 'checked' as const;
        }
        return { companyId: account.companyId, credential };
      });
      if (start === undefined) return { skipped: 'disconnected' };
      if (start === 'checked') return { skipped: 'checked' };
      const { companyId, credential } = start;

      const adapter = await deps.adapter();
      // Its own token cache: the shared one may still hold a token of the sign-in before this one,
      // and eBay would name that one's shop.
      const session = callSession(
        { ...ports, tokens: new AccessTokenCache() },
        {
          workspaceId,
          channelAccountId: id,
          companyId,
          provider: 'ebay',
          authApi: EBAY_APIS.identity,
          credential: credential.value,
          authenticate: (c) => adapter.authenticate(c),
        },
      );
      let shopId: string;
      try {
        shopId = await session.call(EBAY_APIS.user, (access) => adapter.sellerId(access));
      } catch (err) {
        return callFailed(deps, session, err, { workspaceId, channelAccountId: id });
      }

      const input = { channelAccountId: id, shopId, credentialId: credential.id };
      const refuse = async (
        ctx: TenantContext,
        reason: EbayShopRefusal,
        accountId: string | null,
      ): Promise<EbayFirstCallResult> => {
        const refused = { channelAccountId: id, credentialId: credential.id, reason, accountId };
        if (!(await shops.refuse(ctx, refused))) return { skipped: 'superseded' };
        await deps.credentials.removeAll(ctx, id);
        if (reason === 'other_shop') {
          // The account worked before: it asks for its own shop, and every admin is told.
          await ports.health.recordAuthFailure(ctx, id, now(), { revoked: true });
          await ports.notifier.raise(ctx, {
            type: 'channel.auth_lost',
            record: { kind: 'channel_account', id },
            signal: 'derived',
            companyId,
            channelAccountId: id,
          });
        }
        await ports.health.recordError(ctx, id, `ebay.${reason}`, now());
        await session.recordCalls(ctx);
        return { checked: reason };
      };

      let result: EbayFirstCallResult;
      try {
        result = await ports.tenancy.runWorkspace(actor, async (ctx) => {
          const answer = await shops.confirm(ctx, input);
          if (answer.outcome === 'superseded') return { skipped: 'superseded' };
          if (answer.outcome !== 'confirmed') return refuse(ctx, answer.outcome, answer.accountId);
          await session.succeeded(ctx);
          await startSync(ctx, id, credential.id);
          return { checked: 'confirmed' };
        });
      } catch (err) {
        if (!(err instanceof EbayShopTaken)) throw err;
        // The database refused it, and that ended the transaction: a new one stores why.
        result = await ports.tenancy.runWorkspace(actor, async (ctx) => {
          const { outcome, accountId } = await shops.refusal(ctx, input);
          return refuse(ctx, outcome, accountId);
        });
      }
      // Whatever the worker still holds is of an earlier sign-in.
      ports.tokens.invalidate(id);
      if ('checked' in result && result.checked !== 'confirmed') {
        deps.logger.warn(
          {
            event: 'ebay.sign_in_refused',
            workspaceId,
            channelAccountId: id,
            reason: result.checked,
          },
          'an eBay sign-in was refused',
        );
      }
      return result;
    },
    commit: (_job, result) => Promise.resolve(result),
  };
}
