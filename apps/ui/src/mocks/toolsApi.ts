/**
 * MSW mock of the T-1401 routes (Reminders and Notes, TOOL-1 to TOOL-3), after
 * packages/contract/src/routes/tools.ts: the tab must be ticked, a reminder is there for its maker
 * and the person it is for, a private note for its author, and a change on an old version answers
 * 409. Synthetic content only. A repeating reminder's next time is worked out roughly here; the
 * real rule is core's `nextReminder`.
 */
import { HttpResponse, http } from 'msw/http';
import { getPersona } from '../app/persona.ts';
import type { Note, NoteInput, Reminder, ReminderInput, ToolPerson } from '../auth/api.ts';
import { addDays, todayLondon } from '../lib/dates.ts';
import { formatTime, londonDayKey } from '../lib/format.ts';
import { uid } from './ids.ts';
import { DAY, HOUR } from './random.ts';
import { currentSession } from './session.ts';

const problem = (status: number, code: string) => HttpResponse.json({ code }, { status });
const forbidden = () => problem(403, 'forbidden');
const notFound = () => problem(404, 'not_found');
const allowed = (tab: 'reminders' | 'notes') => currentSession().tabs.includes(tab);
const iso = (ms: number) => new Date(Date.now() + ms).toISOString();

const me = () => `usr_${getPersona()}`;
const PEOPLE: ToolPerson[] = [
  { id: 'usr_admin', name: 'Sam Admin' },
  { id: 'usr_3', name: 'Alex Accounts' },
  { id: 'usr_5', name: 'Chris Stock' },
  { id: 'usr_packer', name: 'Pat Packer' },
];
const person = (id: string): ToolPerson => PEOPLE.find((p) => p.id === id) ?? { id, name: null };

function pageOf<T>(all: T[], request: Request) {
  const p = new URL(request.url).searchParams;
  const limit = Number(p.get('limit') ?? 50);
  const page = Math.max(1, Number(p.get('page') ?? 1));
  return {
    items: all.slice((page - 1) * limit, page * limit),
    page,
    limit,
    total: all.length,
    totalCapped: false,
  };
}

/* ---------- reminders ---------- */

const seed = (
  key: string,
  title: string,
  inMs: number,
  more: Partial<Reminder> & { for?: string } = {},
): Reminder => {
  const { for: assignee = 'usr_admin', ...rest } = more;
  const due = iso(inMs);
  return {
    id: uid(key),
    title,
    details: '',
    due_at: due,
    due_date: londonDayKey(new Date(due)),
    due_time: formatTime(due),
    snoozed: false,
    recurrence: 'none',
    assignee: person(assignee),
    created_by: person('usr_admin'),
    completed_at: null,
    can_edit: true,
    version: 1,
    ...rest,
  };
};

let reminders: Reminder[] = [
  seed('rem_1', 'Send the VAT figures to the accountant', -1 * DAY, {
    details: 'Jul to Sep quarter, all three companies.',
  }),
  seed('rem_2', 'Call the packaging supplier about the box price', 1.5 * HOUR),
  seed('rem_3', 'Count the shelf for oversold SKUs', 4 * HOUR, {
    details: 'Start with the tea towels.',
    recurrence: 'weekly',
    for: 'usr_5',
  }),
  seed('rem_4', 'Check Evri collection is booked', 22 * HOUR, {
    recurrence: 'daily',
    for: 'usr_gone',
  }),
  seed('rem_5', 'Review Christmas ad budgets', 6 * DAY, {
    details: 'Compare with last year before raising.',
  }),
  seed('rem_6', 'Quarterly access review', 12 * DAY, {
    details: 'Confirm every user’s tabs and companies.',
    recurrence: 'monthly',
    created_by: person('usr_3'),
  }),
  seed('rem_7', 'Renew the unit insurance', -3 * DAY, {
    recurrence: 'yearly',
    completed_at: iso(-3 * DAY),
  }),
];

const shownReminders = () =>
  reminders
    .filter((r) => r.assignee.id === me() || r.created_by.id === me())
    .map((r) => ({ ...r, can_edit: r.created_by.id === me() }));
const findReminder = (id: unknown) => shownReminders().find((r) => r.id === id);
const putReminder = (next: Reminder) => {
  reminders = reminders.map((r) => (r.id === next.id ? next : r));
  return next;
};
const dueAt = (day: string, time: string) => new Date(`${day}T${time}:00Z`).toISOString();
const STEP: Record<Reminder['recurrence'], number> = {
  none: 0,
  daily: 1,
  weekly: 7,
  monthly: 30,
  yearly: 365,
};

function fromInput(b: ReminderInput) {
  return {
    title: b.title,
    details: b.details,
    due_date: b.due_date,
    due_time: b.due_time,
    recurrence: b.recurrence,
    assignee: person(b.assignee_id),
  };
}

const reminderHandlers = [
  http.get('*/api/reminders', ({ request }) => {
    if (!allowed('reminders')) return forbidden();
    const p = new URL(request.url).searchParams;
    const done = p.get('state') === 'done';
    const dueToday = p.get('due') === 'today';
    const items = shownReminders()
      .filter((r) => (r.completed_at !== null) === done)
      .filter((r) => !dueToday || londonDayKey(new Date(r.due_at)) <= todayLondon())
      .sort((a, b) =>
        a.completed_at && b.completed_at
          ? b.completed_at.localeCompare(a.completed_at)
          : a.due_at.localeCompare(b.due_at),
      );
    return HttpResponse.json(pageOf(items, request));
  }),
  http.get('*/api/reminder-assignees', () =>
    allowed('reminders')
      ? HttpResponse.json({
          items: [...PEOPLE].sort((a, b) => Number(b.id === me()) - Number(a.id === me())),
        })
      : forbidden(),
  ),
  http.post('*/api/reminders', async ({ request }) => {
    if (!allowed('reminders')) return forbidden();
    const b = (await request.json()) as ReminderInput;
    const made: Reminder = {
      ...seed(`rem_${crypto.randomUUID()}`, b.title, 0),
      ...fromInput(b),
      due_at: dueAt(b.due_date, b.due_time),
      created_by: person(me()),
    };
    reminders = [...reminders, made];
    return HttpResponse.json(made, { status: 201 });
  }),
  http.put('*/api/reminders/:id', async ({ params, request }) => {
    const r = findReminder(params.id);
    if (!allowed('reminders')) return forbidden();
    if (!r) return notFound();
    if (!r.can_edit) return forbidden();
    const b = (await request.json()) as ReminderInput & { expected_version: number };
    if (r.completed_at !== null) return problem(409, 'conflict');
    if (r.version !== b.expected_version) return problem(409, 'version_conflict');
    const moved = b.due_date !== r.due_date || b.due_time !== r.due_time;
    return HttpResponse.json(
      putReminder({
        ...r,
        ...fromInput(b),
        due_at: moved ? dueAt(b.due_date, b.due_time) : r.due_at,
        snoozed: !moved && r.snoozed,
        version: r.version + 1,
      }),
    );
  }),
  http.post('*/api/reminders/:id/complete', async ({ params, request }) => {
    const r = findReminder(params.id);
    if (!allowed('reminders')) return forbidden();
    if (!r) return notFound();
    const b = (await request.json()) as { expected_version: number };
    if (r.completed_at !== null) return problem(409, 'conflict');
    if (r.version !== b.expected_version) return problem(409, 'version_conflict');
    const completed = putReminder({ ...r, completed_at: iso(0), version: r.version + 1 });
    let next: Reminder | null = null;
    if (r.recurrence !== 'none') {
      let day = r.due_date;
      while (day <= todayLondon() || day === r.due_date) day = addDays(day, STEP[r.recurrence]);
      next = {
        ...r,
        id: uid(`rem_${crypto.randomUUID()}`),
        due_date: day,
        due_at: dueAt(day, r.due_time),
        snoozed: false,
        version: 1,
      };
      reminders = [...reminders, next];
    }
    return HttpResponse.json({ completed, next });
  }),
  http.post('*/api/reminders/:id/snooze', async ({ params, request }) => {
    const r = findReminder(params.id);
    if (!allowed('reminders')) return forbidden();
    if (!r) return notFound();
    const b = (await request.json()) as { expected_version: number; until: string };
    if (r.completed_at !== null) return problem(409, 'conflict');
    if (r.version !== b.expected_version) return problem(409, 'version_conflict');
    const from = Math.max(Date.now(), Date.parse(r.due_at));
    const due =
      b.until === 'hour'
        ? new Date(from + HOUR).toISOString()
        : dueAt(addDays(londonDayKey(new Date(from)), b.until === 'tomorrow' ? 1 : 7), r.due_time);
    return HttpResponse.json(
      putReminder({ ...r, due_at: due, snoozed: true, version: r.version + 1 }),
    );
  }),
  http.delete('*/api/reminders/:id', ({ params }) => {
    const r = findReminder(params.id);
    if (!allowed('reminders')) return forbidden();
    if (!r) return notFound();
    if (!r.can_edit) return forbidden();
    reminders = reminders.filter((x) => x.id !== r.id);
    return new HttpResponse(null, { status: 204 });
  }),
];

/* ---------- notes ---------- */

const noteSeed = (
  key: string,
  author: string,
  shared: boolean,
  agoMs: number,
  title: string,
  body: string,
): Note => ({
  id: uid(key),
  title,
  body,
  shared,
  author: person(author),
  can_edit: true,
  can_delete: true,
  updated_at: iso(-agoMs),
  version: 1,
});

let notes: Note[] = [
  noteSeed(
    'note_1',
    'usr_admin',
    true,
    2 * HOUR,
    'Packing rules for glass items',
    '**Before sealing the box**\n1. Use two layers of bubble wrap.\n2. Use the double-wall box for anything over 1 kg.\n3. Write **FRAGILE** on two sides.',
  ),
  noteSeed(
    'note_2',
    'usr_5',
    true,
    DAY,
    'Supplier lead times',
    'Brightwell: 10 working days.\nCalder & Finch: 3 weeks, longer in December.\nOtterly Imports: 6 weeks by sea.',
  ),
  noteSeed(
    'note_3',
    'usr_admin',
    false,
    5 * DAY,
    'Ideas for spring range',
    'Linen napkins in four colours.\nSmaller plant pots as a 3-pack.',
  ),
  noteSeed(
    'note_4',
    'usr_3',
    true,
    9 * DAY,
    'Month-end checklist',
    'Match Amazon settlements.\nCheck unpaid bills.\nExport to Xero.',
  ),
];

const shownNotes = () =>
  notes
    .filter((n) => n.shared || n.author.id === me())
    .map((n) => {
      const mine = n.author.id === me();
      return {
        ...n,
        can_edit: mine,
        can_delete: mine || (n.shared && currentSession().user.isAdmin),
      };
    })
    .sort((a, b) => b.updated_at.localeCompare(a.updated_at));
const findNote = (id: unknown) => shownNotes().find((n) => n.id === id);

const noteHandlers = [
  http.get('*/api/notes', ({ request }) =>
    allowed('notes')
      ? HttpResponse.json(
          pageOf(
            shownNotes().map((n) => ({ ...n, body: undefined })),
            request,
          ),
        )
      : forbidden(),
  ),
  http.get('*/api/notes/:id', ({ params }) => {
    if (!allowed('notes')) return forbidden();
    const n = findNote(params.id);
    return n ? HttpResponse.json(n) : notFound();
  }),
  http.post('*/api/notes', async ({ request }) => {
    if (!allowed('notes')) return forbidden();
    const b = (await request.json()) as NoteInput;
    const made = noteSeed(`note_${crypto.randomUUID()}`, me(), b.shared, 0, b.title, b.body);
    notes = [...notes, made];
    return HttpResponse.json(made, { status: 201 });
  }),
  http.put('*/api/notes/:id', async ({ params, request }) => {
    if (!allowed('notes')) return forbidden();
    const n = findNote(params.id);
    if (!n) return notFound();
    if (!n.can_edit) return forbidden();
    const b = (await request.json()) as NoteInput & { expected_version: number };
    if (n.version !== b.expected_version) return problem(409, 'version_conflict');
    const saved: Note = {
      ...n,
      title: b.title,
      body: b.body,
      shared: b.shared,
      updated_at: iso(0),
      version: n.version + 1,
    };
    notes = notes.map((x) => (x.id === saved.id ? saved : x));
    return HttpResponse.json(saved);
  }),
  http.delete('*/api/notes/:id', ({ params }) => {
    if (!allowed('notes')) return forbidden();
    const n = findNote(params.id);
    if (!n) return notFound();
    if (!n.can_delete) return forbidden();
    notes = notes.filter((x) => x.id !== n.id);
    return new HttpResponse(null, { status: 204 });
  }),
];

export const toolHandlers = [...reminderHandlers, ...noteHandlers];
