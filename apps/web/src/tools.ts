import type { noteRoutes, reminderRoutes } from '@omnibridge/contract';
import { pageOffset, pageResult } from '@omnibridge/contract';
import { ApiError, londonDate, type MemberAccess } from '@omnibridge/core';
import {
  ToolRefused,
  type Note,
  type NoteRepository,
  type NoteSummary,
  type Reminder,
  type ReminderRepository,
  type ToolActor,
  type ToolRefusal,
} from '@omnibridge/db';
import type { Handlers } from './contract.ts';

/*
 * M14 Reminders and Notes (T-1401: TOOL-1, TOOL-2; ADR-114 7). Row-level security decides who sees
 * a reminder or a private note, so for anybody else it is a plain 404.
 */

export interface ToolOptions {
  reminders: ReminderRepository;
  notes: NoteRepository;
  now?: () => Date;
}

const notFound = (detail?: string) =>
  new ApiError({ status: 404, code: 'not_found', ...(detail === undefined ? {} : { detail }) });

const REFUSALS: Record<ToolRefusal, () => ApiError> = {
  not_found: notFound,
  no_assignee: () => notFound('This person cannot get reminders. Choose somebody else.'),
  not_yours: () =>
    new ApiError({
      status: 403,
      code: 'forbidden',
      detail: 'Only the person who made this can change or delete it.',
    }),
  done: () =>
    new ApiError({ status: 409, code: 'conflict', detail: 'This reminder is already done.' }),
  version_conflict: () =>
    new ApiError({
      status: 409,
      code: 'version_conflict',
      detail: 'Somebody changed this since you opened it. Open it again before you save.',
    }),
};

async function answer<T>(work: Promise<T>): Promise<T> {
  try {
    return await work;
  } catch (err) {
    if (err instanceof ToolRefused) throw REFUSALS[err.code]();
    throw err;
  }
}

/** A list that was counted already. */
const counted = <T>(items: T[], total: number, query: { page: number; limit: number }) =>
  pageResult({ items, ...query, countUpTo: (n) => Promise.resolve(Math.min(total, n)) });

const reminder = (r: Reminder, userId: string) => ({
  id: r.id,
  title: r.title,
  details: r.details,
  due_at: r.dueAt.toISOString(),
  due_date: r.day,
  due_time: r.time,
  snoozed: r.snoozed,
  recurrence: r.recurrence,
  assignee: r.assignee,
  created_by: r.createdBy,
  completed_at: r.completedAt?.toISOString() ?? null,
  can_edit: r.createdBy.id === userId,
  version: r.version,
});

const summary = (n: NoteSummary, userId: string, access: Pick<MemberAccess, 'role'>) => ({
  id: n.id,
  title: n.title,
  shared: n.shared,
  author: n.author,
  can_edit: n.author.id === userId,
  can_delete: n.author.id === userId || (n.shared && access.role === 'admin'),
  updated_at: n.updatedAt.toISOString(),
  version: n.version,
});
const note = (n: Note, userId: string, access: Pick<MemberAccess, 'role'>) => ({
  ...summary(n, userId, access),
  body: n.body,
});

const input = (b: {
  title: string;
  details: string;
  due_date: string;
  due_time: string;
  recurrence: Reminder['recurrence'];
  assignee_id: string;
}) => ({
  title: b.title,
  details: b.details,
  day: b.due_date,
  time: b.due_time,
  recurrence: b.recurrence,
  assigneeId: b.assignee_id,
});

export function toolHandlers(
  options: ToolOptions | undefined,
): Handlers<typeof reminderRoutes> & Handlers<typeof noteRoutes> {
  const off = () => Promise.reject(notFound());
  if (options === undefined) {
    return {
      listReminders: off,
      listReminderAssignees: off,
      getReminder: off,
      createReminder: off,
      updateReminder: off,
      completeReminder: off,
      snoozeReminder: off,
      deleteReminder: off,
      listNotes: off,
      getNote: off,
      createNote: off,
      updateNote: off,
      deleteNote: off,
    };
  }
  const { reminders, notes, now = () => new Date() } = options;
  const by = (session: { userId: string }, request: { ip: string }): ToolActor => ({
    actor: { kind: 'user', userId: session.userId },
    ip: request.ip,
  });
  return {
    listReminders: async ({ query, tenant, session }) => {
      const { items, total } = await reminders.list(
        tenant,
        query.state,
        { limit: query.limit, offset: pageOffset(query) },
        query.due === 'today' ? londonDate(now()) : undefined,
      );
      return {
        status: 200,
        body: await counted(
          items.map((r) => reminder(r, session.userId)),
          total,
          query,
        ),
      };
    },
    listReminderAssignees: async ({ tenant }) => ({
      status: 200,
      body: { items: await reminders.assignees(tenant) },
    }),
    getReminder: async ({ params, tenant, session }) => {
      const found = await reminders.get(tenant, params.reminderId);
      if (found === undefined) throw notFound();
      return { status: 200, body: reminder(found, session.userId) };
    },
    createReminder: async ({ body, tenant, session }) => ({
      status: 201,
      body: reminder(await answer(reminders.create(tenant, input(body))), session.userId),
    }),
    updateReminder: async ({ params, body, tenant, session }) => ({
      status: 200,
      body: reminder(
        await answer(
          reminders.update(tenant, params.reminderId, body.expected_version, input(body)),
        ),
        session.userId,
      ),
    }),
    completeReminder: async ({ params, body, tenant, session }) => {
      const { completed, next } = await answer(
        reminders.complete(tenant, params.reminderId, body.expected_version),
      );
      return {
        status: 200,
        body: {
          completed: reminder(completed, session.userId),
          next: next === null ? null : reminder(next, session.userId),
        },
      };
    },
    snoozeReminder: async ({ params, body, tenant, session }) => ({
      status: 200,
      body: reminder(
        await answer(
          reminders.snooze(tenant, params.reminderId, body.expected_version, body.until),
        ),
        session.userId,
      ),
    }),
    deleteReminder: async ({ params, tenant }) => {
      await answer(reminders.remove(tenant, params.reminderId));
      return { status: 204, body: null };
    },
    listNotes: async ({ query, tenant, session, access }) => {
      const { items, total } = await notes.list(tenant, {
        limit: query.limit,
        offset: pageOffset(query),
      });
      return {
        status: 200,
        body: await counted(
          items.map((n) => summary(n, session.userId, access)),
          total,
          query,
        ),
      };
    },
    getNote: async ({ params, tenant, session, access }) => {
      const found = await notes.get(tenant, params.noteId);
      if (found === undefined) throw notFound();
      return { status: 200, body: note(found, session.userId, access) };
    },
    createNote: async ({ body, tenant, session, access, request }) => ({
      status: 201,
      body: note(await notes.create(tenant, by(session, request), body), session.userId, access),
    }),
    updateNote: async ({ params, body, tenant, session, access, request }) => {
      const { expected_version: version, ...text } = body;
      const saved = await answer(
        notes.update(tenant, by(session, request), params.noteId, version, text),
      );
      return { status: 200, body: note(saved, session.userId, access) };
    },
    deleteNote: async ({ params, tenant, session, access, request }) => {
      await answer(
        notes.remove(tenant, by(session, request), params.noteId, access.role === 'admin'),
      );
      return { status: 204, body: null };
    },
  };
}
