import { z } from 'zod';
import { pagedOf, pageQuery } from '../pages.ts';
import { defineRoute } from '../route.ts';

/*
 * M14 Reminders and Notes (T-1401: TOOL-1, TOOL-2, TOOL-3; ADR-114 7).
 *
 * - A reminder is seen by the user who made it and the user it is for, a private note by its author
 *   only. For anybody else, an admin too, it does not exist: 404.
 * - Neither may hold customer details. The screen warns about a postcode, a phone number or an
 *   email address before it saves; the server refuses nothing (TOOL-3).
 * - A change names the `version` it was made on. 409 `version_conflict` when somebody else changed
 *   the record first: read it again.
 */

const remindersTab = {
  auth: 'session',
  tab: 'reminders',
  adminOnly: false,
  companyScoped: false,
} as const;
const notesTab = { ...remindersTab, tab: 'notes' } as const;

const At = z.iso.datetime();
const Day = z.iso.date();
const Clock = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'must be HH:MM');
const Version = z.number().int().min(1);
/** PostgreSQL text cannot hold a NUL. */
const Text = z.string().regex(/^[^\u0000]*$/, 'must not contain NUL');
const Title = Text.trim().min(1).max(200);
const NoBody = z.null();
/** `name` is null for somebody who has left the workspace. */
const PersonSchema = z
  .object({ id: z.uuid(), name: z.string().nullable() })
  .meta({ id: 'ToolPerson' });

// ---- Reminders (TOOL-1) ------------------------------------------------------------------------

export const REMINDER_RECURRENCES = ['none', 'daily', 'weekly', 'monthly', 'yearly'] as const;
export const REMINDER_SNOOZES = ['hour', 'tomorrow', 'next_week'] as const;
const ReminderParams = z.object({ reminderId: z.uuid() });
const Recurrence = z.enum(REMINDER_RECURRENCES);

export const ReminderSchema = z
  .object({
    id: z.uuid(),
    title: z.string(),
    /** Empty when there are none. */
    details: z.string(),
    /** When it is due now: later than its own date and time while it is snoozed. */
    due_at: At,
    /** Its own date and time on the London clock: what the edit form shows. */
    due_date: Day,
    due_time: Clock,
    snoozed: z.boolean(),
    recurrence: Recurrence,
    /** Who gets the notification and the email. */
    assignee: PersonSchema,
    created_by: PersonSchema,
    /** Null while it is open. */
    completed_at: At.nullable(),
    /** The caller made it, so may change and delete it. The user it is for completes and snoozes. */
    can_edit: z.boolean(),
    version: Version,
  })
  .meta({ id: 'Reminder' });

const ReminderBody = z.strictObject({
  title: Title,
  details: Text.trim().max(2000).default(''),
  /** On the London clock. A time the clocks jump over becomes the hour after it. */
  due_date: Day.refine((day) => day >= '2000-01-01' && day <= '2099-12-31', {
    message: 'must be between 2000 and 2099',
  }),
  due_time: Clock,
  recurrence: Recurrence,
  /** From `listReminderAssignees`: 404 for anybody else. */
  assignee_id: z.uuid(),
});

/** `open`: the longest overdue first. `done`: the last completed first. */
export const listReminders = defineRoute({
  id: 'listReminders',
  method: 'GET',
  path: '/reminders',
  summary: 'My reminders, and those I made for somebody else',
  query: pageQuery.extend({
    state: z.enum(['open', 'done']).default('open'),
    /** Due today or before, on the London clock (HOME-2: the tile's list). */
    due: z.enum(['today']).optional(),
  }),
  responses: { 200: pagedOf(ReminderSchema) },
  ...remindersTab,
});

/** Who a reminder can be for: the members with the Reminders tab, the caller first. */
export const listReminderAssignees = defineRoute({
  id: 'listReminderAssignees',
  method: 'GET',
  path: '/reminder-assignees',
  summary: 'Who a reminder can be for',
  responses: { 200: z.object({ items: z.array(PersonSchema) }) },
  ...remindersTab,
});

export const getReminder = defineRoute({
  id: 'getReminder',
  method: 'GET',
  path: '/reminders/:reminderId',
  summary: 'One reminder',
  params: ReminderParams,
  responses: { 200: ReminderSchema },
  ...remindersTab,
});

export const createReminder = defineRoute({
  id: 'createReminder',
  method: 'POST',
  path: '/reminders',
  summary: 'Add a reminder',
  body: ReminderBody,
  responses: { 201: ReminderSchema },
  ...remindersTab,
});

/**
 * Only the user who made it: 403 for the user it is for, 409 `conflict` once it is done. A new date
 * or time ends a snooze. Sent back unchanged, the date keeps the day it began on (the 31st), and an
 * assignee who has lost the tab stays.
 */
export const updateReminder = defineRoute({
  id: 'updateReminder',
  method: 'PUT',
  path: '/reminders/:reminderId',
  summary: 'Change an open reminder',
  params: ReminderParams,
  body: ReminderBody.extend({ expected_version: Version }),
  responses: { 200: ReminderSchema },
  ...remindersTab,
});

/**
 * `next` is the reminder made for the next time, always in the future, or null when it does not
 * repeat. Completing one that is done already changes nothing: 409 `conflict`.
 */
export const completeReminder = defineRoute({
  id: 'completeReminder',
  method: 'POST',
  path: '/reminders/:reminderId/complete',
  summary: 'Complete a reminder',
  params: ReminderParams,
  body: z.strictObject({ expected_version: Version }),
  responses: {
    200: z
      .object({ completed: ReminderSchema, next: ReminderSchema.nullable() })
      .meta({ id: 'ReminderCompleted' }),
  },
  ...remindersTab,
});

/**
 * `hour`: one hour later. `tomorrow` and `next_week`: 1 and 7 days later at the reminder's own time.
 * Counted from now, or from the due time while that is still to come. Its later times do not move.
 */
export const snoozeReminder = defineRoute({
  id: 'snoozeReminder',
  method: 'POST',
  path: '/reminders/:reminderId/snooze',
  summary: 'Snooze a reminder',
  params: ReminderParams,
  body: z.strictObject({ expected_version: Version, until: z.enum(REMINDER_SNOOZES) }),
  responses: { 200: ReminderSchema },
  ...remindersTab,
});

/** Only the user who made it. A repeating one does not come back. */
export const deleteReminder = defineRoute({
  id: 'deleteReminder',
  method: 'DELETE',
  path: '/reminders/:reminderId',
  summary: 'Delete a reminder',
  params: ReminderParams,
  responses: { 204: NoBody },
  ...remindersTab,
});

// ---- Notes (TOOL-2) ----------------------------------------------------------------------------

const NoteParams = z.object({ noteId: z.uuid() });

const noteFields = {
  id: z.uuid(),
  title: z.string(),
  /** Read by everybody with the Notes tab; false: by its author only. */
  shared: z.boolean(),
  author: PersonSchema,
  /** The caller wrote it: only the author changes a note or its sharing. */
  can_edit: z.boolean(),
  /** The author, and an admin when the note is shared. */
  can_delete: z.boolean(),
  updated_at: At,
  version: Version,
};

/** A row of the list: the text comes with `getNote`. */
export const NoteSummarySchema = z.object(noteFields).meta({ id: 'NoteSummary' });
export const NoteSchema = z.object({ ...noteFields, body: z.string() }).meta({ id: 'Note' });

const NoteBody = z.strictObject({
  title: Title,
  /** Plain text with new lines. */
  body: Text.max(20_000),
  shared: z.boolean().default(false),
});

export const listNotes = defineRoute({
  id: 'listNotes',
  method: 'GET',
  path: '/notes',
  summary: 'My notes and the shared ones, last edited first',
  query: pageQuery,
  responses: { 200: pagedOf(NoteSummarySchema) },
  ...notesTab,
});

export const getNote = defineRoute({
  id: 'getNote',
  method: 'GET',
  path: '/notes/:noteId',
  summary: 'One note',
  params: NoteParams,
  responses: { 200: NoteSchema },
  ...notesTab,
});

export const createNote = defineRoute({
  id: 'createNote',
  method: 'POST',
  path: '/notes',
  summary: 'Add a note',
  body: NoteBody,
  responses: { 201: NoteSchema },
  ...notesTab,
});

/** Its text and its sharing, by its author only: 403 for a shared note of somebody else. */
export const updateNote = defineRoute({
  id: 'updateNote',
  method: 'PUT',
  path: '/notes/:noteId',
  summary: 'Change or share a note',
  params: NoteParams,
  body: NoteBody.extend({ shared: z.boolean(), expected_version: Version }),
  responses: { 200: NoteSchema },
  ...notesTab,
});

/** By its author; an admin may delete a shared one. 403 for anybody else who can read it. */
export const deleteNote = defineRoute({
  id: 'deleteNote',
  method: 'DELETE',
  path: '/notes/:noteId',
  summary: 'Delete a note',
  params: NoteParams,
  responses: { 204: NoBody },
  ...notesTab,
});

export const reminderRoutes = [
  listReminders,
  listReminderAssignees,
  getReminder,
  createReminder,
  updateReminder,
  completeReminder,
  snoozeReminder,
  deleteReminder,
] as const;

export const noteRoutes = [listNotes, getNote, createNote, updateNote, deleteNote] as const;
