import type { Notifier, TenantRunner } from '@omnibridge/core';
import type { ReminderRepository } from '@omnibridge/db';
import { remindersDueJob, type JobHandler, type JobQueue } from '@omnibridge/queue';

/**
 * reminders.due (T-1401: TOOL-1, ADR-114 7): one notice and one email for each due time. The mark
 * on the reminder, the notice and the email job are one transaction, so a crash leaves all three or
 * none. The notice holds the reminder's id, never its text.
 */
export function remindersDueHandler(deps: {
  reminders: Pick<ReminderRepository, 'takeDue'>;
  notifier: Pick<Notifier, 'raise'>;
}): JobHandler<Record<string, never>> {
  return async ({ ctx }) => {
    let told = 0;
    for (const { id, userId } of await deps.reminders.takeDue(ctx)) {
      // Whoever it is for has left or lost the tab, and so has its maker: nobody may see it.
      if (userId === null) continue;
      await deps.notifier.raise(ctx, {
        type: 'reminders.due',
        record: { kind: 'reminder', id },
        userId,
      });
      told += 1;
    }
    return { told };
  };
}

/** Every minute: one reminders.due job for each workspace that has a reminder to tell of. */
export async function sweepReminders({
  directory,
  tenancy,
  reminders,
  queue,
  now = new Date(),
}: {
  directory: { listIds(): Promise<string[]> };
  tenancy: Pick<TenantRunner, 'runWorkspace'>;
  reminders: Pick<ReminderRepository, 'hasDue'>;
  queue: Pick<JobQueue, 'send'>;
  now?: Date;
}): Promise<number> {
  let sent = 0;
  for (const workspaceId of await directory.listIds()) {
    if (!(await tenancy.runWorkspace({ workspaceId }, (ctx) => reminders.hasDue(ctx)))) continue;
    await queue.send(remindersDueJob, {
      ctx: { workspaceId, companyIds: [] },
      idempotencyKey: `reminders.due:${now.toISOString().slice(0, 16)}`,
      payload: {},
    });
    sent += 1;
  }
  return sent;
}
