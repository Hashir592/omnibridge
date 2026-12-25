// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import {
  act,
  cleanup,
  fireEvent,
  render as rtlRender,
  screen,
  waitFor,
} from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Note, Reminder } from '../auth/api.ts';
import { NoteEditor, NotesPage } from './notes.tsx';
import { ReminderForm, RemindersPage } from './reminders.tsx';

const api = vi.hoisted(() => ({
  reminders: vi.fn(),
  completeReminder: vi.fn(),
  notes: vi.fn(),
  note: vi.fn(),
  reminderAssignees: vi.fn(),
  createReminder: vi.fn(),
  updateReminder: vi.fn(),
  deleteReminder: vi.fn(),
  createNote: vi.fn(),
  updateNote: vi.fn(),
  deleteNote: vi.fn(),
}));
const toast = vi.hoisted(() => vi.fn());
vi.mock('../kit/Toast.tsx', () => ({ useToast: () => toast }));
vi.mock('../auth/api.ts', async (real) => {
  const actual = await real<typeof import('../auth/api.ts')>();
  return { ...actual, toolsApi: { ...actual.toolsApi, ...api } };
});
vi.mock('../app/session.tsx', () => ({
  useAppState: () => ({ session: { userId: 'u-1', user: { isAdmin: false } }, persona: 'admin' }),
}));

/** The address: which note is open. */
const url = vi.hoisted(() => ({
  n: undefined as string | undefined,
  page: undefined as number | undefined,
  changed: () => {},
}));
vi.mock('../components/TabGate.tsx', () => ({
  TabGate: ({ children }: { children: ReactNode }) => children,
}));
vi.mock('@tanstack/react-router', async (real) => {
  const { useReducer } = await import('react');
  return {
    ...(await real<typeof import('@tanstack/react-router')>()),
    getRouteApi: () => ({
      useSearch: () => {
        const [, again] = useReducer((x: number) => x + 1, 0);
        url.changed = again;
        return { n: url.n, page: url.page };
      },
    }),
    useNavigate: () => (to: { search: { n?: string; page?: number } }) => {
      url.page = to.search.page;
      url.n = to.search.n;
      url.changed();
      return Promise.resolve();
    },
  };
});

const ok = (body: unknown, status = 200) => ({ ok: true, status, body });
const no = (status: number, body: object) => ({ ok: false, status, body });
const render = async (ui: ReactNode) => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  rtlRender(<QueryClientProvider client={client}>{ui}</QueryClientProvider>);
  await act(() => Promise.resolve());
};
const type = (label: string, value: string) => {
  fireEvent.change(
    screen.getByLabelText((text) => text.startsWith(label)),
    { target: { value } },
  );
};
const tab = async (name: string) => {
  await act(async () => {
    fireEvent.click(screen.getByRole('tab', { name }));
    await Promise.resolve();
  });
};
const press = async (name: string) => {
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name }));
    await Promise.resolve();
  });
};

const reminder: Reminder = {
  id: 'r-1',
  title: 'Count the shelf',
  details: '',
  due_at: '2027-02-28T09:00:00.000Z',
  due_date: '2027-02-28',
  due_time: '09:00',
  snoozed: false,
  recurrence: 'monthly',
  assignee: { id: 'u-9', name: null },
  created_by: { id: 'u-1', name: 'Sam' },
  completed_at: null,
  can_edit: true,
  version: 3,
};
const note: Note = {
  id: 'n-1',
  title: 'Packing',
  body: 'Two layers.',
  shared: false,
  author: { id: 'u-1', name: 'Sam' },
  can_edit: true,
  can_delete: true,
  updated_at: '2027-01-01T09:00:00.000Z',
  version: 4,
};
const looksLike: [string, string][] = [
  ['a postcode', 'Send it to SW1A 1AA'],
  ['a phone number', 'Call 07700 900123 tomorrow'],
  ['an email address', 'Ask kim@example.com'],
];

beforeEach(() => {
  url.n = undefined;
  url.page = undefined;
  api.reminderAssignees.mockResolvedValue([{ id: 'u-1', name: 'Sam' }]);
});
afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

describe('reminders and notes on the screen (T-1401)', () => {
  it.each(looksLike)(
    '[TOOL-3] a reminder with %s warns, and a second Save keeps it',
    async (what, text) => {
      api.updateReminder.mockResolvedValue(ok(reminder));
      const onClose = vi.fn();
      await render(<ReminderForm saved={reminder} onClose={onClose} />);
      expect(screen.getByText('Do not store customer details here.')).toBeTruthy();
      type('Details', text);
      await press('Save reminder');
      expect(screen.getByRole('alert').textContent).toContain(what);
      expect(api.updateReminder).not.toHaveBeenCalled();
      await press('Save reminder');
      expect(api.updateReminder).toHaveBeenCalledTimes(1);
      expect(api.updateReminder.mock.calls[0]).toEqual([
        'r-1',
        {
          title: 'Count the shelf',
          details: text,
          due_date: '2027-02-28',
          due_time: '09:00',
          recurrence: 'monthly',
          assignee_id: 'u-9',
          expected_version: 3,
        },
      ]);
      expect(onClose).toHaveBeenCalled();
    },
  );

  it.each(looksLike)(
    '[TOOL-3] a note with %s warns, and a second Save keeps it',
    async (what, text) => {
      api.updateNote.mockResolvedValue(ok({ ...note, body: text, version: 5 }));
      await render(<NoteEditor note={note} onDirty={vi.fn()} onGo={vi.fn()} />);
      await tab('Write');
      type('Note', text);
      await press('Save note');
      expect(screen.getByRole('alert').textContent).toContain(what);
      expect(api.updateNote).not.toHaveBeenCalled();
      // Another change is looked at again.
      type('Note', `${text}.`);
      expect(screen.queryByRole('alert')).toBeNull();
      await press('Save note');
      expect(api.updateNote).not.toHaveBeenCalled();
      await press('Save note');
      expect(api.updateNote).toHaveBeenCalledTimes(1);
    },
  );

  it('[TOOL-2] a new note is private unless the author shares it', async () => {
    api.createNote.mockResolvedValue(ok(note, 201));
    const onGo = vi.fn();
    await render(<NoteEditor onDirty={vi.fn()} onGo={onGo} />);
    await press('Save note');
    expect(screen.getByText('Give the note a title')).toBeTruthy();
    type('Title', 'Packing');
    await press('Save note');
    expect(api.createNote).toHaveBeenCalledWith({ title: 'Packing', body: '', shared: false });
    expect(onGo).toHaveBeenCalledWith('n-1');
  });

  it('[TOOL-2] a note changed elsewhere is not overwritten, and the text typed here stays', async () => {
    api.updateNote.mockResolvedValue(no(409, { code: 'version_conflict' }));
    const onReload = vi.fn();
    await render(<NoteEditor note={note} onDirty={vi.fn()} onGo={vi.fn()} onReload={onReload} />);
    await tab('Write');
    type('Note', 'Three layers.');
    await press('Save note');
    expect(screen.getByRole('alert').textContent).toContain('nothing was saved');
    expect(screen.getByLabelText<HTMLTextAreaElement>(/^Note/).value).toBe('Three layers.');
    expect(onReload).not.toHaveBeenCalled();
    await press('Load the latest');
    expect(onReload).toHaveBeenCalled();
  });

  it('[TOOL-2] two saves in a row each name the version they were made on', async () => {
    api.updateNote.mockResolvedValue(ok({ ...note, version: 5 }));
    await render(<NoteEditor note={note} onDirty={vi.fn()} onGo={vi.fn()} />);
    await press('Save note');
    await press('Save note');
    expect(
      api.updateNote.mock.calls.map(
        ([, b]) => (b as { expected_version: number }).expected_version,
      ),
    ).toEqual([4, 5]);
  });

  it('[TOOL-2] somebody else’s shared note is read only, and an admin may delete it', async () => {
    api.deleteNote.mockResolvedValue(ok(null, 204));
    const theirs = { ...note, shared: true, can_edit: false, author: { id: 'u-2', name: null } };
    await render(<NoteEditor note={theirs} onDirty={vi.fn()} onGo={vi.fn()} />);
    expect(screen.getByLabelText<HTMLInputElement>(/^Title/).readOnly).toBe(true);
    expect(screen.queryByRole('textbox', { name: 'Note' })).toBeNull();
    expect(screen.queryByRole('tab', { name: 'Write' })).toBeNull();
    expect(screen.getByText(note.body)).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Save note' })).toBeNull();
    expect(screen.getByText('(only Former user can change this note)')).toBeTruthy();
    await press('Delete');
    expect(api.deleteNote).not.toHaveBeenCalled();
    await press('Delete note');
    expect(api.deleteNote).toHaveBeenCalledWith('n-1');
  });

  /** A list of the server: page 1 is full, and `last` is what page 2 holds. */
  const paged =
    <T,>(first: T, last: () => T[]) =>
    (q: { page?: number; limit?: number }) => {
      const full = Array.from({ length: 50 }, (_, i) => ({ ...first, id: `p1-${String(i)}` }));
      const rest = last();
      return Promise.resolve({
        items: (q.page ?? 1) === 1 ? full : rest,
        page: q.page ?? 1,
        limit: 50,
        total: 50 + rest.length,
        totalCapped: false,
      });
    };

  it('[TOOL-2] the note that opens by itself stays open, with what was typed, when the list changes', async () => {
    api.notes.mockImplementation(
      paged({ ...note, title: 'First page' }, () => [{ ...note, id: 'p2-0', title: 'Second' }]),
    );
    api.note.mockImplementation((id: string) => Promise.resolve({ ...note, id }));
    await render(<NotesPage />);
    await screen.findByRole('tab', { name: 'Write' });
    await tab('Write');
    await waitFor(() => screen.getByLabelText(/^Note/, { selector: 'textarea' }));
    fireEvent.change(screen.getByLabelText(/^Note/, { selector: 'textarea' }), {
      target: { value: 'Typed and not saved' },
    });
    await press('Next');
    await waitFor(() => screen.getByText('Second'));
    expect(
      screen.getByLabelText<HTMLTextAreaElement>(/^Note/, { selector: 'textarea' }).value,
    ).toBe('Typed and not saved');
    expect(url.n).toBe('p1-0');
  });

  it('[TOOL-2] opening, saving and deleting keep page two until the last note goes', async () => {
    const second = { ...note, id: 'second', title: 'Second' };
    let left = [second, { ...note, id: 'third', title: 'Third' }];
    url.page = 2;
    api.notes.mockImplementation(paged({ ...note, title: 'First page' }, () => left));
    api.note.mockImplementation((id: string) => Promise.resolve({ ...note, id }));
    api.updateNote.mockResolvedValue(ok(second));
    api.deleteNote.mockImplementation((id: string) => {
      left = left.filter((n) => n.id !== id);
      return Promise.resolve(ok(null, 204));
    });
    await render(<NotesPage />);
    await screen.findByRole('tab', { name: 'Read' });
    expect(url.n).toBe('second');
    expect(url.page).toBe(2);
    await press('Save note');
    expect(api.updateNote).toHaveBeenCalledTimes(1);
    expect(url.page).toBe(2);
    for (const id of ['third', 'p1-0']) {
      await screen.findByRole('button', { name: 'Delete' });
      await press('Delete');
      await press('Delete note');
      await waitFor(() => {
        expect(url.n).toBe(id);
      });
      expect(url.page).toBe(id === 'third' ? 2 : undefined);
    }
  });

  it('[TOOL-1] completing the only reminder of the last page goes back to the page before', async () => {
    let left = [{ ...reminder, id: 'last', title: 'The last one' }];
    const open = paged(reminder, () => left);
    api.reminders.mockImplementation((q: { state: string; page?: number }) =>
      q.state === 'open'
        ? open(q)
        : Promise.resolve({ items: [], page: 1, limit: 20, total: 0, totalCapped: false }),
    );
    api.completeReminder.mockImplementation(() => {
      left = [];
      return Promise.resolve(ok({ completed: reminder, next: null }));
    });
    await render(<RemindersPage />);
    await waitFor(() => screen.getByRole('button', { name: 'Next' }));
    await press('Next');
    await waitFor(() => screen.getByText('The last one'));
    await press('Mark The last one done');
    await waitFor(() => {
      expect(screen.getAllByText('Count the shelf')).toHaveLength(50);
    });
  });

  it('[TOOL-1] a refused person is said in the server’s words, and the form stays open', async () => {
    api.updateReminder.mockResolvedValue(
      no(404, { code: 'not_found', detail: 'This person cannot get reminders.' }),
    );
    const onClose = vi.fn();
    await render(<ReminderForm saved={reminder} onClose={onClose} />);
    await press('Save reminder');
    expect(screen.getByRole('alert').textContent).toBe('This person cannot get reminders.');
    expect(onClose).not.toHaveBeenCalled();
  });
});

it('[TOOL-1] only the maker can delete Done, with confirmation, refusal and a refreshed list', async () => {
  const done = { ...reminder, completed_at: '2026-12-24T00:00:00Z' };
  const other = { ...done, id: 'other', title: 'Assigned to me', can_edit: false };
  api.reminders.mockImplementation(({ state }: { state: string }) =>
    Promise.resolve(
      state === 'done' ? { items: [done, other], total: 134 } : { items: [reminder], total: 1 },
    ),
  );
  api.deleteReminder.mockResolvedValue(no(403, {}));
  await render(<RemindersPage />);
  expect(await screen.findByText('Last 20 of 134')).toBeTruthy();
  expect(api.reminders).toHaveBeenCalledWith({ state: 'done', limit: 20 });
  expect(screen.getAllByRole('button', { name: /Delete/ })).toHaveLength(1);
  await press('Delete Count the shelf');
  expect(screen.getByText(/cannot be brought back/)).toBeTruthy();
  expect(api.deleteReminder).not.toHaveBeenCalled();
  await press('Delete reminder');
  expect(api.deleteReminder).toHaveBeenCalledWith('r-1');
  expect(
    await screen.findByText('Only the person who made this reminder can do that.'),
  ).toBeTruthy();
  await waitFor(() => {
    expect(api.reminders).toHaveBeenCalledTimes(4);
  });
});

it('[TOOL-2] Read formats a saved note, Write keeps its marks and opens on a body error', async () => {
  await render(
    <NoteEditor note={{ ...note, body: '**Pack**' }} onDirty={vi.fn()} onGo={vi.fn()} />,
  );
  expect(screen.getByText('Pack').tagName).toBe('STRONG');
  await tab('Write');
  expect(screen.getByRole<HTMLTextAreaElement>('textbox', { name: 'Note' }).value).toBe('**Pack**');
  type('Note', 'a'.repeat(20001));
  await tab('Read');
  await press('Save note');
  expect(screen.getByRole('tab', { name: 'Write' }).getAttribute('aria-selected')).toBe('true');
  expect(screen.getByText(/At most 20,000/)).toBeTruthy();
  expect(api.updateNote).not.toHaveBeenCalled();
});

it('[TOOL-3] a partly bold phone number still warns, and the second save sends the original marks', async () => {
  const body = 'PIIMARK-077**00** 900123';
  api.createNote.mockResolvedValue(ok(note, 201));
  await render(<NoteEditor onDirty={vi.fn()} onGo={vi.fn()} />);
  type('Title', 'Test');
  type('Note', body);
  await press('Save note');
  expect(screen.getByRole('alert').textContent).toContain('phone number');
  expect(api.createNote).not.toHaveBeenCalled();
  await press('Save note');
  expect(api.createNote).toHaveBeenCalledWith({ title: 'Test', body, shared: false });
});

it('[TOOL-2] Ctrl+B and Bold undo one another, then each list button toggles off', async () => {
  await render(<NoteEditor onDirty={vi.fn()} onGo={vi.fn()} />);
  type('Note', 'Pack glass');
  const box = screen.getByRole<HTMLTextAreaElement>('textbox', { name: 'Note' });
  box.setSelectionRange(5, 10);
  fireEvent.keyDown(box, { key: 'b', ctrlKey: true });
  expect(box.value).toBe('Pack **glass**');
  await press('Bold');
  expect(box.value).toBe('Pack glass');
  expect([box.selectionStart, box.selectionEnd]).toEqual([5, 10]);
  for (const name of ['Bulleted list', 'Numbered list']) {
    await press(name);
    expect(box.value).not.toBe('Pack glass');
    await press(name);
    expect(box.value).toBe('Pack glass');
  }
});
