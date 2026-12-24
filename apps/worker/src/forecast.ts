import { londonDate, type Notifier } from '@omnibridge/core';
import type { ForecastRepository, NotificationRepository } from '@omnibridge/db';
import { forecastDailyJob, type JobHandler, type JobQueue } from '@omnibridge/queue';

const TYPE = 'forecast.low_stock';

/**
 * forecast.daily (T-2002: FC-2, NTF-5): one notice per SKU whose cover is below lead time + safety
 * days. One that is open already is left as it is, so the list does not move every morning. A SKU
 * with cover again, without those days, or no longer active closes its notice.
 */
export function forecastDailyHandler(deps: {
  forecast: Pick<ForecastRepository, 'list'>;
  notifications: Pick<NotificationRepository, 'openRecordIds'>;
  notifier: Pick<Notifier, 'raise' | 'resolve'>;
}): JobHandler<Record<string, never>> {
  return async ({ ctx }) => {
    const low = (await deps.forecast.list(ctx)).filter((f) => f.low).map((f) => f.skuId);
    const open = await deps.notifications.openRecordIds(ctx, TYPE, 'sku');
    const [isLow, isOpen] = [new Set(low), new Set(open)];
    const raised = low.filter((id) => !isOpen.has(id));
    const closed = open.filter((id) => !isLow.has(id));
    for (const id of raised) {
      await deps.notifier.raise(ctx, { type: TYPE, record: { kind: 'sku', id } });
    }
    for (const id of closed) await deps.notifier.resolve(ctx, TYPE, { kind: 'sku', id });
    return { raised: raised.length, closed: closed.length };
  };
}

/** The daily sweep: one forecast.daily job per workspace, once per London day. */
export async function sweepForecasts({
  directory,
  queue,
  now = new Date(),
}: {
  directory: { listIds(): Promise<string[]> };
  queue: Pick<JobQueue, 'send'>;
  now?: Date;
}): Promise<number> {
  const ids = await directory.listIds();
  for (const workspaceId of ids) {
    await queue.send(forecastDailyJob, {
      ctx: { workspaceId, companyIds: [] },
      idempotencyKey: `forecast.daily:${londonDate(now)}`,
      payload: {},
    });
  }
  return ids.length;
}
