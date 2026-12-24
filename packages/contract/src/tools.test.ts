import { describe, expect, it } from 'vitest';
import {
  createNote,
  createReminder,
  listNotes,
  noteRoutes,
  NoteSummarySchema,
  reminderRoutes,
  snoozeReminder,
  updateNote,
  updateReminder,
} from './index.ts';
import { routeMetadataProblems, type AnyRoute } from './route.ts';

const ONE = '00000000-0000-4000-8000-000000000001';

describe('the reminders and notes contract (M14: T-1401)', () => {
  it('[TOOL-1][TOOL-2] each route is on its own tab, for every member who has it', () => {
    for (const [tab, routes] of [
      ['reminders', reminderRoutes],
      ['notes', noteRoutes],
    ] as const) {
      for (const route of routes as readonly AnyRoute[]) {
        expect(routeMetadataProblems(route), route.id).toEqual([]);
        expect([route.tab, route.auth, route.adminOnly], route.id).toEqual([tab, 'session', false]);
      }
    }
  });

  it('[TOOL-1] a reminder has a title, a real day, a time and a person', () => {
    const body = {
      title: 'Count the shelf',
      due_date: '2027-01-31',
      due_time: '09:00',
      recurrence: 'monthly',
      assignee_id: ONE,
    };
    const ok = (more: object) => createReminder.body.safeParse({ ...body, ...more }).success;
    expect(ok({})).toBe(true);
    expect(createReminder.body.parse(body).details).toBe('');
    for (const bad of [
      { title: '  ' },
      { due_date: '2027-02-30' },
      // The database has no year 0, and a yearly one would run past the year 9999.
      { due_date: '0000-01-01' },
      { due_date: '1999-12-31' },
      { due_date: '2100-01-01' },
      { title: 'a\u0000b' },
      { details: 'a\u0000b' },
      { due_time: '24:00' },
      { due_time: '9:00' },
      { recurrence: 'quarterly' },
      { assignee_id: 'me' },
      { created_by: ONE },
    ]) {
      expect(ok(bad), JSON.stringify(bad)).toBe(false);
    }
    expect(updateReminder.body.safeParse(body).success).toBe(false);
    expect(updateReminder.body.safeParse({ ...body, expected_version: 1 }).success).toBe(true);
    const snooze = (until: string) =>
      snoozeReminder.body.safeParse({ expected_version: 1, until }).success;
    expect(['hour', 'tomorrow', 'next_week', 'next_year'].map(snooze)).toEqual([
      true,
      true,
      true,
      false,
    ]);
  });

  it('[TOOL-2] a new note is private, a change names its version, and the list has no text', () => {
    expect(createNote.body.parse({ title: 'Packing', body: '' }).shared).toBe(false);
    // The database cannot keep a NUL.
    expect(createNote.body.safeParse({ title: 'Packing', body: 'a\u0000b' }).success).toBe(false);
    expect(createNote.body.safeParse({ title: 'Packing', body: 'one\n\ttwo' }).success).toBe(true);
    const change = { title: 'Packing', body: 'Two layers', shared: true };
    expect(updateNote.body.safeParse(change).success).toBe(false);
    expect(updateNote.body.safeParse({ ...change, expected_version: 2 }).success).toBe(true);
    // Left out, the sharing would silently change.
    expect(
      updateNote.body.safeParse({ title: 'Packing', body: '', expected_version: 2 }).success,
    ).toBe(false);
    expect(Object.keys(NoteSummarySchema.shape)).not.toContain('body');
    expect(listNotes.responses[200].shape.items.element).toBe(NoteSummarySchema);
  });

  it('[TOOL-3] text that looks like customer details is never refused by the server', () => {
    const text = 'Call 07700 900123, SW1A 1AA, pat@example.com';
    expect(createNote.body.safeParse({ title: text, body: text }).success).toBe(true);
  });
});
