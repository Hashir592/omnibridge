import type { TenantContext } from '@omnibridge/core';
import type { OutboundQueue } from './outbound.ts';
import { requestDeletion } from './deletion.ts';
import { ordersPiiExpiryJob } from './registry.ts';
import type { JobQueue } from './runtime.ts';

/**
 * T-1202: the ports db-main's ShippingRepository dispatches through (its `DispatchPorts`), each
 * joining the caller's transaction: the stock engine and the notifier as given, the outbound path
 * (a tracking push and its held job) and the buyer record's expiry job. The worker passes them
 * for a bought label, web for a void and a user's address check (ADR-081).
 */
export function shippingDispatchPorts<Stock, Notices>(deps: {
  stock: Stock;
  outbound: Pick<OutboundQueue, 'enqueue'>;
  queue: Pick<JobQueue, 'send'>;
  notifier: Notices;
  now?: () => Date;
}) {
  const now = deps.now ?? (() => new Date());
  return {
    stock: deps.stock,
    tracking: {
      enqueue: (ctx: TenantContext, input: Parameters<OutboundQueue['enqueue']>[1]) =>
        deps.outbound.enqueue(ctx, input),
    },
    /**
     * DEL-1: a void and a new label move the date again, so each change is a job of its own; the
     * job works the date out from the order as it is then.
     */
    piiExpiry: async (
      ctx: TenantContext,
      input: { orderId: string; reason: 'dispatch' | 'void' },
    ): Promise<void> => {
      await deps.queue.send(ordersPiiExpiryJob, {
        ctx,
        idempotencyKey: `orders.pii_expiry:${input.orderId}:${input.reason}:${String(now().getTime())}`,
        payload: { order_id: input.orderId, reason: input.reason },
      });
    },
    /**
     * DEL-1 (ADR-097 4): the label void that ends an order the channel cancelled deletes the buyer
     * record as ingest's cancellation does, under the same key, so the two never delete twice.
     */
    cancelPii: async (
      ctx: TenantContext,
      input: { orderId: string; piiSubject: string },
    ): Promise<void> => {
      await requestDeletion(deps.queue, ctx, {
        trigger: 'cancellation',
        scope: { type: 'subjects', subject_type: 'order', subject_ids: [input.piiSubject] },
        idempotencyKey: `cancel:${input.orderId}`,
      });
    },
    notifier: deps.notifier,
  };
}
