/** What eBay's own jobs share (T-1502): opening an account's session, and finding a buyer's order. */
import type { TenantContext } from '@omnibridge/core';
import type { EbayAccountRef } from '@omnibridge/db';
import { EBAY_APIS } from '@omnibridge/provider-ebay';
import {
  callSession,
  type CallSession,
  type ChannelAdapter,
  type SyncPorts,
} from '@omnibridge/provider-kit';
import { PermanentJobError } from '@omnibridge/queue';
import type { VaultClient } from '@omnibridge/vault-client';

/** Conversations or feedback one run tries to match with an order. */
const ORDERS_PER_RUN = 50;

/** Our words and eBay's: a line break it shows as a space does not make them other words. */
export function sameWords(a: string, b: string): boolean {
  const plain = (s: string) => s.replace(/\s+/g, ' ').trim();
  return plain(a) === plain(b);
}

/** The job's eBay account with a session for its calls; undefined when it is disconnected. */
export async function openEbaySession<A extends Pick<ChannelAdapter, 'authenticate'>>(
  deps: { ports: Omit<SyncPorts, 'cursors'>; adapter: () => Promise<A> },
  job: { envelope: { workspace_id: string; channel_account_id?: string | undefined } },
): Promise<{ adapter: A; session: CallSession; account: EbayAccountRef } | undefined> {
  const { ports } = deps;
  const now = ports.now ?? (() => new Date());
  const workspaceId = job.envelope.workspace_id;
  const channelAccountId = job.envelope.channel_account_id;
  if (channelAccountId === undefined) throw new PermanentJobError('ebay.no_account');
  const start = await ports.tenancy.runWorkspace({ workspaceId }, async (ctx) => {
    const account = await ports.accounts.get(ctx, channelAccountId, now());
    if (account?.provider !== 'ebay' || account.status === 'disconnected') return undefined;
    const credential = await ports.credentials.read(ctx, channelAccountId, 'ebay');
    return credential === undefined ? undefined : { companyId: account.companyId, credential };
  });
  if (start === undefined) return undefined;
  const adapter = await deps.adapter();
  const session = callSession(ports, {
    workspaceId,
    channelAccountId,
    companyId: start.companyId,
    provider: 'ebay',
    authApi: EBAY_APIS.identity,
    credential: start.credential,
    authenticate: (credential) => adapter.authenticate(credential),
  });
  return { adapter, session, account: { channelAccountId, companyId: start.companyId } };
}

/** CS-1, CS-3: the order something is about: same listing, same buyer, by reference only. */
export async function linkBuyerOrders(
  deps: {
    ports: Pick<SyncPorts, 'tenancy' | 'now'>;
    vault: Pick<VaultClient, 'sameBuyer'>;
    store: {
      withoutOrder(
        ctx: TenantContext,
        channelAccountId: string,
        limit: number,
      ): Promise<{ id: string; piiRef: string; orders: { id: string; piiRef: string }[] }[]>;
      linkOrder(
        ctx: TenantContext,
        id: string,
        orderId: string | null,
        checkedAt: Date,
      ): Promise<void>;
    };
  },
  workspaceId: string,
  account: EbayAccountRef,
): Promise<void> {
  const actor = { workspaceId };
  const checkedAt = (deps.ports.now ?? (() => new Date()))();
  const open = await deps.ports.tenancy.runWorkspace(actor, (ctx) =>
    deps.store.withoutOrder(ctx, account.channelAccountId, ORDERS_PER_RUN),
  );
  for (const c of open) {
    const { pii_refs } = await deps.vault.sameBuyer({
      workspace_id: workspaceId,
      channel_account_id: account.channelAccountId,
      pii_ref: c.piiRef,
      among: c.orders.map((o) => o.piiRef),
    });
    const mine = new Set(pii_refs);
    const order = c.orders.find((o) => mine.has(o.piiRef));
    await deps.ports.tenancy.runWorkspace(actor, (ctx) =>
      deps.store.linkOrder(ctx, c.id, order?.id ?? null, checkedAt),
    );
  }
}
