import type { Notifier } from '@omnibridge/core';
import type { ConnectionRepository } from '@omnibridge/db';
import { tokenWatchJob, type JobHandler, type JobQueue } from '@omnibridge/queue';

/** EBAY-5: admins are warned this long before a refresh token ends. */
export const TOKEN_WARNING_MS = 30 * 86_400_000;

/**
 * connections.token_watch (EBAY-5): one workspace's refresh tokens. One warning per account whose
 * token ends within 30 days; a later end date (the account was reconnected) clears it.
 */
export function tokenWatchHandler(deps: {
  connections: Pick<ConnectionRepository, 'refreshExpiries'>;
  notifier: Pick<Notifier, 'raise' | 'resolve'>;
  now?: () => Date;
}): JobHandler<Record<string, never>> {
  const now = deps.now ?? (() => new Date());
  return async ({ ctx }) => {
    const edge = now().getTime() + TOKEN_WARNING_MS;
    for (const a of await deps.connections.refreshExpiries(ctx)) {
      const record = { kind: 'channel_account', id: a.id };
      if (a.expiresAt.getTime() <= edge) {
        await deps.notifier.raise(ctx, {
          type: 'channel.auth_expiring',
          record,
          companyId: a.companyId,
          channelAccountId: a.id,
        });
      } else {
        await deps.notifier.resolve(ctx, 'channel.auth_expiring', record);
      }
    }
  };
}

/** Daily: one connections.token_watch job per workspace. */
export async function sweepTokenWatch({
  directory,
  queue,
  now = new Date(),
}: {
  directory: { listIds(): Promise<string[]> };
  queue: Pick<JobQueue, 'send'>;
  now?: Date;
}): Promise<number> {
  const day = now.toISOString().slice(0, 10);
  const ids = await directory.listIds();
  for (const workspaceId of ids) {
    await queue.send(tokenWatchJob, {
      ctx: { workspaceId, companyIds: [] },
      idempotencyKey: `connections.token_watch:${day}`,
      payload: {},
    });
  }
  return ids.length;
}
