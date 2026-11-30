import type { ShippingRepository } from '@omnibridge/db';
import { shippingWatchJob, type JobHandler, type JobQueue } from '@omnibridge/queue';

/*
 * T-1202 in the worker: the ten-minute watch (TRK-2's 4-hour alert, PRD 7.3's 30-day warning).
 * The dispatch ports are `shippingDispatchPorts` (order-ingest), shared with web.
 */

/** shipping.watch: one workspace's alerts and warnings, in the job's transaction. */
export function shippingWatchHandler(deps: {
  shipping: Pick<ShippingRepository, 'watch'>;
}): JobHandler<Record<string, never>> {
  return async ({ ctx }) => deps.shipping.watch(ctx);
}

/** Every ten minutes: one shipping.watch job per workspace. */
export async function sweepShippingWatch({
  directory,
  queue,
  now = new Date(),
}: {
  directory: { listIds(): Promise<string[]> };
  queue: Pick<JobQueue, 'send'>;
  now?: Date;
}): Promise<number> {
  const slot = new Date(Math.floor(now.getTime() / 600_000) * 600_000).toISOString().slice(0, 16);
  const ids = await directory.listIds();
  for (const workspaceId of ids) {
    await queue.send(shippingWatchJob, {
      ctx: { workspaceId, companyIds: [] },
      idempotencyKey: `shipping.watch:${slot}`,
      payload: {},
    });
  }
  return ids.length;
}
