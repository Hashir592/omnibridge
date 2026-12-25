import type { TenantContext } from '@omnibridge/core';
import type { AmazonAccount, AmazonAccountRepository } from '@omnibridge/db';
import type { Logger } from '@omnibridge/logger';
import { AMAZON_APIS, type AmazonAdapter } from '@omnibridge/provider-amazon';
import {
  AuthFailed,
  callSession,
  EgressRefused,
  GovernorHeld,
  ProviderParserError,
  type SyncPorts,
} from '@omnibridge/provider-kit';
import {
  GovernorWait,
  listingsDiscoverJob,
  PermanentJobError,
  syncPollJob,
  type JobQueue,
  type PhasedHandler,
} from '@omnibridge/queue';

export type FirstCallResult =
  | { skipped: 'disconnected' | 'checked' }
  | { checked: 'confirmed' | 'no_uk_marketplace' | 'seller_mismatch' };

/** Whether the first call has confirmed this authorisation and its data is still there (AMZ-6). */
const usable = (a: AmazonAccount | undefined): boolean =>
  a !== undefined && a.checkedAt !== null && a.sellingPartnerId !== null && a.deletion === null;

/**
 * A failed Amazon call in a worker job: the account's health first (an auth failure counts
 * towards Needs re-authorisation, AMZ-12), then the job's outcome. Never returns.
 */
export async function callFailed(
  deps: { ports: Pick<SyncPorts, 'tenancy'>; logger: Logger },
  session: ReturnType<typeof callSession>,
  err: unknown,
  ids: { workspaceId: string; channelAccountId: string },
): Promise<never> {
  await deps.ports.tenancy.runWorkspace({ workspaceId: ids.workspaceId }, (ctx) =>
    session.failed(ctx, err),
  );
  await session.reportParser(err);
  if (err instanceof GovernorHeld) throw new GovernorWait(err.until);
  if (err instanceof ProviderParserError) {
    deps.logger.error(
      {
        event: 'provider.parser_failed',
        ...ids,
        provider: err.provider,
        parser: err.parser,
        parserVersion: err.version,
        fieldPath: err.path,
      },
      'provider answer failed its parser',
    );
    throw new PermanentJobError('provider.parser_failed');
  }
  if (err instanceof EgressRefused) throw new PermanentJobError('provider.egress_refused');
  if (err instanceof AuthFailed) throw new PermanentJobError('provider.auth_failed');
  throw err;
}

/**
 * AMZ-6 (6): nothing is read from an Amazon account until its first call has confirmed the UK
 * marketplace and the seller. Until then, and once its data is deleted, it reads as disconnected,
 * so syncs, scans and writes skip it as they skip a disconnected one.
 */
export function gateAmazonAccounts(
  accounts: SyncPorts['accounts'],
  amazon: Pick<AmazonAccountRepository, 'get'>,
): SyncPorts['accounts'] {
  return {
    async get(ctx, id, now) {
      const account = await accounts.get(ctx, id, now);
      if (account?.provider !== 'amazon' || account.status === 'disconnected') return account;
      return usable(await amazon.get(ctx, id, now))
        ? account
        : { ...account, status: 'disconnected' };
    },
  };
}

/**
 * amazon.first_call (AMZ-6 (6), AMZ-7): after the seller authorises, one marketplace
 * participations call confirms they sell in the UK, and one listings call with the new token proves
 * it is the seller whose ID came back with it. Then the first listing scan and order poll start.
 * Short transactions only, none across a provider call (invariant 3). Each outcome holds for the
 * authorisation it checked only: a newer one has its own first call.
 */
export function amazonFirstCallHandler(deps: {
  /** Not gated: this job is what opens the gate. */
  ports: Omit<SyncPorts, 'cursors'>;
  amazon: Pick<AmazonAccountRepository, 'get' | 'confirm' | 'refuseSeller' | 'releaseUnconfirmed'>;
  credentials: { removeAll(ctx: TenantContext, channelAccountId: string): Promise<number> };
  adapter: () => Promise<Pick<AmazonAdapter, 'authenticate' | 'sellsInUk' | 'isSeller'>>;
  queue: Pick<JobQueue, 'send'>;
  logger: Logger;
}): PhasedHandler<Record<string, never>, FirstCallResult> {
  const now = deps.ports.now ?? (() => new Date());
  // Keyed by the authorisation, so a retry sends the same two jobs and the queue keeps one each.
  const startSync = async (ctx: TenantContext, id: string, authorisedAt: Date) => {
    const first = String(authorisedAt.getTime());
    await deps.queue.send(listingsDiscoverJob, {
      ctx,
      channelAccountId: id,
      idempotencyKey: `listings.discover:${id}:first:${first}`,
      payload: {},
    });
    await deps.queue.send(syncPollJob, {
      ctx,
      channelAccountId: id,
      idempotencyKey: `sync.poll:amazon.orders:${id}:first:${first}`,
      payload: { stream: 'amazon.orders' },
    });
  };

  /** AMZ-7: a claim no call has ever confirmed is not kept: the seller ID goes, and the token. */
  const release = async (ctx: TenantContext, id: string, authorisedAt: Date) => {
    if (!(await deps.amazon.releaseUnconfirmed(ctx, id, authorisedAt))) return;
    await deps.credentials.removeAll(ctx, id);
    deps.ports.tokens.invalidate(id);
  };

  return {
    prepare: async (job) => {
      const id = job.envelope.channel_account_id;
      if (id === undefined) throw new PermanentJobError('amazon.no_account');
      const workspaceId = job.envelope.workspace_id;
      const actor = { workspaceId };
      const start = await deps.ports.tenancy.runWorkspace(actor, async (ctx) => {
        const account = await deps.ports.accounts.get(ctx, id, now());
        if (account?.provider !== 'amazon' || account.status === 'disconnected') return undefined;
        const amazon = await deps.amazon.get(ctx, id, now());
        if (amazon === undefined || amazon.sellingPartnerId === null || amazon.deletion !== null) {
          return undefined;
        }
        if (amazon.checkedAt !== null) {
          await startSync(ctx, id, amazon.authorisedAt);
          return 'checked' as const;
        }
        const credential = await deps.ports.credentials.read(ctx, id, 'amazon');
        if (credential === undefined) return undefined;
        return {
          companyId: account.companyId,
          sellerId: amazon.sellingPartnerId,
          authorisedAt: amazon.authorisedAt,
          credential,
        };
      });
      if (start === undefined) return { skipped: 'disconnected' };
      if (start === 'checked') return { skipped: 'checked' };

      const adapter = await deps.adapter();
      const session = callSession(deps.ports, {
        workspaceId,
        channelAccountId: id,
        companyId: start.companyId,
        provider: 'amazon',
        authApi: AMAZON_APIS.lwa,
        credential: start.credential,
        authenticate: (credential) => adapter.authenticate(credential),
      });
      let uk: boolean;
      let own = false;
      try {
        uk = await session.call(AMAZON_APIS.participations, (access) => adapter.sellsInUk(access));
        if (uk) {
          own = await session.call(AMAZON_APIS.listingsSearch, (access) =>
            adapter.isSeller(access, start.sellerId),
          );
        }
      } catch (err) {
        if (err instanceof AuthFailed) {
          await deps.ports.tenancy.runWorkspace(actor, (ctx) =>
            release(ctx, id, start.authorisedAt),
          );
        }
        return callFailed(deps, session, err, { workspaceId, channelAccountId: id });
      }

      return deps.ports.tenancy.runWorkspace(actor, async (ctx): Promise<FirstCallResult> => {
        if (!uk) {
          await release(ctx, id, start.authorisedAt);
          await deps.ports.health.recordError(ctx, id, 'amazon.no_uk_marketplace', now());
          await session.recordCalls(ctx);
          return { checked: 'no_uk_marketplace' };
        }
        if (!own) {
          // A token that is not the claimed seller's is never used: it goes, and so does the
          // claim unless the account was confirmed before (AMZ-7).
          if (await deps.amazon.refuseSeller(ctx, id, start.authorisedAt)) {
            await deps.credentials.removeAll(ctx, id);
            deps.ports.tokens.invalidate(id);
          }
          await deps.ports.health.recordError(ctx, id, 'amazon.seller_mismatch', now());
          await session.recordCalls(ctx);
          deps.logger.warn(
            { event: 'amazon.seller_mismatch', workspaceId, channelAccountId: id },
            'an Amazon token was not the claimed seller’s own',
          );
          return { checked: 'seller_mismatch' };
        }
        const confirmed = await deps.amazon.confirm(ctx, id, now(), start.authorisedAt);
        await session.succeeded(ctx);
        if (!confirmed) return { skipped: 'checked' };
        await startSync(ctx, id, start.authorisedAt);
        return { checked: 'confirmed' };
      });
    },
    commit: (_job, result) => Promise.resolve(result),
  };
}

type AccountJob = {
  envelope: { workspace_id: string; channel_account_id?: string | undefined };
};
interface SessionDeps<A> {
  ports: Omit<SyncPorts, 'cursors'>;
  adapter: () => Promise<A>;
}

/**
 * One Amazon account's call session for a job, or undefined when the account is not in use: with
 * the gated ports that is a disconnected, unconfirmed, revoked or deleted one.
 */
export const openAmazonSession = <A extends Pick<AmazonAdapter, 'authenticate'>>(
  deps: SessionDeps<A>,
  job: AccountJob,
) => openAccountSession(deps, job, 'amazon', AMAZON_APIS.lwa);

/** The same for a seller account and an Ads account. */
export async function openAccountSession<A extends Pick<AmazonAdapter, 'authenticate'>>(
  deps: SessionDeps<A>,
  job: AccountJob,
  provider: 'amazon' | 'amazon_ads',
  authApi: string,
) {
  const now = deps.ports.now ?? (() => new Date());
  const channelAccountId = job.envelope.channel_account_id;
  if (channelAccountId === undefined) throw new PermanentJobError('amazon.no_account');
  const workspaceId = job.envelope.workspace_id;
  const start = await deps.ports.tenancy.runWorkspace({ workspaceId }, async (ctx) => {
    const account = await deps.ports.accounts.get(ctx, channelAccountId, now());
    if (account?.provider !== provider || account.status === 'disconnected') return undefined;
    const credential = await deps.ports.credentials.read(ctx, channelAccountId, provider);
    return credential === undefined ? undefined : { companyId: account.companyId, credential };
  });
  if (start === undefined) return undefined;
  const adapter = await deps.adapter();
  const session = callSession(deps.ports, {
    workspaceId,
    channelAccountId,
    companyId: start.companyId,
    provider,
    authApi,
    credential: start.credential,
    authenticate: (credential) => adapter.authenticate(credential),
  });
  return { adapter, session, account: { channelAccountId, companyId: start.companyId } };
}

/**
 * amazon.keepalive (AMZ-11): one marketplace participations call for an account that has made no
 * successful call for 7 days, so Amazon never deletes its unused keys. Through the gated ports:
 * an unconfirmed, revoked or deleted account is skipped. A refused token counts towards Needs
 * re-authorisation as any call's would (AMZ-12).
 */
export function amazonKeepaliveHandler(deps: {
  ports: Omit<SyncPorts, 'cursors'>;
  adapter: () => Promise<Pick<AmazonAdapter, 'authenticate' | 'sellsInUk'>>;
  logger: Logger;
}): PhasedHandler<Record<string, never>, { kept: boolean } | { skipped: 'disconnected' }> {
  return {
    prepare: async (job) => {
      const opened = await openAmazonSession(deps, job);
      if (opened === undefined) return { skipped: 'disconnected' };
      const { adapter, session } = opened;
      const id = opened.account.channelAccountId;
      const workspaceId = job.envelope.workspace_id;
      let kept: boolean;
      try {
        kept = await session.call(AMAZON_APIS.participations, (access) =>
          adapter.sellsInUk(access),
        );
      } catch (err) {
        return callFailed(deps, session, err, { workspaceId, channelAccountId: id });
      }
      await deps.ports.tenancy.runWorkspace({ workspaceId }, (ctx) => session.succeeded(ctx));
      return { kept };
    },
    commit: (_job, result) => Promise.resolve(result),
  };
}
