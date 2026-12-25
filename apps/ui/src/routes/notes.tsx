import { useQuery, useQueryClient } from '@tanstack/react-query';
import { getRouteApi, useNavigate } from '@tanstack/react-router';
import { Bold, List, ListOrdered, Lock, Plus, Users } from 'lucide-react';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useAppState } from '../app/session.tsx';
import { toolsApi, type Note } from '../auth/api.ts';
import { Card, PageHeader } from '../components/Card.tsx';
import { LoadingRows } from '../components/LoadingRows.tsx';
import { DetailsWarning, NoCustomerDetails } from '../components/NoCustomerDetails.tsx';
import { useWrite } from '../components/SaveForm.tsx';
import { TabGate } from '../components/TabGate.tsx';
import { Button } from '../kit/Button.tsx';
import { ConfirmDialog } from '../kit/Dialog.tsx';
import { Field, Input, TextArea } from '../kit/Field.tsx';
import { EmptyState, ErrorState } from '../kit/states.tsx';
import { Pager } from '../kit/table/Pager.tsx';
import { Tabs } from '../kit/Tabs.tsx';
import { useToast } from '../kit/Toast.tsx';
import { cn } from '../lib/cn.ts';
import { daysFromToday, formatDate, formatTime } from '../lib/format.ts';
import { pageBefore, type PageSize } from '../lib/paging.ts';
import { findPersonalDetails } from '../lib/piiCheck.ts';
import { InlineError } from './catalogue/parts.tsx';
import { NoteBody, formatSelection, type Format } from './note-format.tsx';
import { NOTE_MAX, TITLE_MAX, personName, refusal, tooLong } from './tool-rules.ts';

export interface NotesSearch {
  page?: number | undefined;
  size?: PageSize | undefined;
  /** The open note, or `new`. */
  n?: string | undefined;
}

const route = getRouteApi('/notes');
const NEW = 'new';
const LOST = 'The server did not answer, so the change may not be saved. Try again.';

const edited = (iso: string) => {
  const d = daysFromToday(iso);
  return d === 0
    ? `Today, ${formatTime(iso)}`
    : d === -1
      ? `Yesterday, ${formatTime(iso)}`
      : formatDate(iso);
};

export function NotesPage() {
  return (
    <TabGate tab="notes">
      <Notes />
    </TabGate>
  );
}

function Notes() {
  const search = route.useSearch();
  const navigate = useNavigate({ from: '/notes' });
  const { session, persona } = useAppState();
  const { page = 1, size = 50 } = search;
  const [dirty, setDirty] = useState(false);
  /** Where the user wants to go while the open note has changes that are not saved. */
  const [leaveTo, setLeaveTo] = useState<string | null>(null);
  const q = useQuery({
    queryKey: ['notes', persona, 'list', page, size],
    queryFn: () => toolsApi.notes({ page, limit: size }),
    enabled: !!session,
  });
  const notes = q.data?.items ?? [];

  const selected = search.n;
  // The first note opens by itself. The address then holds it, so a list that changes under it (a
  // colleague's newer note, another page) never swaps it while someone types.
  const first = notes[0]?.id;
  useEffect(() => {
    if (!q.data || q.isFetching) return;
    if (page > 1 && notes.length === 0) {
      const previous = pageBefore(page, size, q.data.total);
      void navigate({
        search: { ...search, page: previous === 1 ? undefined : previous },
        replace: true,
      });
    } else if (selected === undefined && first !== undefined) {
      void navigate({ search: { ...search, n: first }, replace: true });
    }
  }, [selected, first, navigate, q.data, q.isFetching, notes.length, page, size, search]);
  const go = (id: string | undefined) => {
    setDirty(false);
    void navigate({ search: { ...search, n: id }, replace: true });
  };
  const open = (id: string) => {
    if (id === selected) return;
    if (dirty) setLeaveTo(id);
    else go(id);
  };

  return (
    <div className="h-full overflow-y-auto">
      <div className="mx-auto max-w-[1280px] px-4 pt-3 pb-12 lg:px-6">
        <PageHeader
          title="Notes"
          actions={
            <Button
              variant="primary"
              icon={<Plus />}
              onClick={() => {
                open(NEW);
              }}
            >
              New note
            </Button>
          }
        />
        <div className="mt-3">
          <NoCustomerDetails />
        </div>
        <Card className="mt-5 grid min-h-[560px] overflow-hidden lg:grid-cols-[320px_minmax(0,1fr)]">
          <div className="min-w-0 border-b border-divider lg:border-r lg:border-b-0">
            {q.isPending && <LoadingRows rows={5} />}
            {q.isError && (
              <ErrorState
                title="Notes could not load"
                body="Try again; if it keeps failing, check Status."
                action={{ label: 'Try again', onClick: () => void q.refetch() }}
              />
            )}
            {q.data && notes.length === 0 && (
              <EmptyState
                title="No notes yet"
                body="Write down how your team does things: packing rules, supplier contacts, checklists."
              />
            )}
            {notes.length > 0 && (
              <ul aria-label="Notes">
                {notes.map((n) => (
                  <li key={n.id} className="border-b border-divider last:border-0">
                    <button
                      onClick={() => {
                        open(n.id);
                      }}
                      aria-current={n.id === selected ? 'true' : undefined}
                      className={cn(
                        'w-full px-4 py-3 text-left hover:bg-hover',
                        n.id === selected && 'bg-selected hover:bg-selected',
                      )}
                    >
                      <span className="block truncate text-13 font-medium">{n.title}</span>
                      <span className="num mt-0.5 flex items-center gap-2 text-xs text-ink-muted">
                        {n.shared ? (
                          <Users className="size-3" aria-hidden />
                        ) : (
                          <Lock className="size-3" aria-hidden />
                        )}
                        {n.shared ? 'Shared' : 'Private'} · {personName(n.author)} ·{' '}
                        {edited(n.updated_at)}
                      </span>
                    </button>
                  </li>
                ))}
              </ul>
            )}
            {q.data && q.data.total > 20 && (
              <div className="px-4 pb-3">
                <Pager
                  page={page}
                  size={size}
                  total={q.data.total}
                  totalCapped={q.data.totalCapped}
                  noun="notes"
                  onPage={(p) =>
                    void navigate({ search: { ...search, page: p === 1 ? undefined : p } })
                  }
                  onSize={(s) => {
                    void navigate({
                      search: { ...search, size: s === 50 ? undefined : s, page: undefined },
                    });
                  }}
                />
              </div>
            )}
          </div>
          {selected === undefined ? (
            <div />
          ) : (
            <OpenNote key={selected} id={selected} onDirty={setDirty} onGo={go} />
          )}
        </Card>
      </div>
      <ConfirmDialog
        open={leaveTo !== null}
        onOpenChange={(o) => {
          if (!o) setLeaveTo(null);
        }}
        title="Leave without saving?"
        description="What you changed in this note is lost."
        confirmLabel="Leave without saving"
        destructive
        onConfirm={() => {
          if (leaveTo !== null) go(leaveTo);
        }}
      />
    </div>
  );
}

function OpenNote({
  id,
  onDirty,
  onGo,
}: {
  id: string;
  onDirty: (dirty: boolean) => void;
  onGo: (id: string | undefined) => void;
}) {
  const { persona } = useAppState();
  // Read when it opens, and not again while someone types.
  const q = useQuery({
    queryKey: ['notes', persona, 'one', id],
    queryFn: () => toolsApi.note(id),
    enabled: id !== NEW,
    gcTime: 0,
    staleTime: Infinity,
    retry: false,
  });
  if (id === NEW) return <NoteEditor onDirty={onDirty} onGo={onGo} />;
  if (q.data) {
    return (
      <NoteEditor
        key={q.dataUpdatedAt}
        note={q.data}
        onDirty={onDirty}
        onGo={onGo}
        onReload={() => void q.refetch()}
      />
    );
  }
  return q.isError ? (
    <ErrorState
      title="This note could not load"
      body="It may be deleted, or no longer shared."
      action={{ label: 'Try again', onClick: () => void q.refetch() }}
    />
  ) : (
    <LoadingRows rows={5} />
  );
}

/** Writes a new note, or shows one (`note`): its author changes it, others read it. */
export function NoteEditor({
  note: first,
  onDirty,
  onGo,
  onReload,
}: {
  note?: Note | undefined;
  onDirty: (dirty: boolean) => void;
  onGo: (id: string | undefined) => void;
  onReload?: () => void;
}) {
  const toast = useToast();
  const qc = useQueryClient();
  /** The version the text below was made on. */
  const [note, setNote] = useState(first);
  const [title, setTitle] = useState(first?.title ?? '');
  const [mode, setMode] = useState<'read' | 'write'>(first ? 'read' : 'write');
  const [body, setBody] = useState(first?.body ?? '');
  const [shared, setShared] = useState(first?.shared ?? false);
  const [warned, setWarned] = useState<string[] | null>(null);
  const [tried, setTried] = useState(false);
  const [asking, setAsking] = useState(false);
  const [stale, setStale] = useState(false);
  const [busy, setBusy] = useState(false);
  const { error, run } = useWrite<Note | null>(setBusy);
  const mine = note === undefined || note.can_edit;
  const titleError = title.trim() === '' ? 'Give the note a title' : tooLong(title, TITLE_MAX);
  const bodyError = tooLong(body, NOTE_MAX);

  const changed = () => {
    setWarned(null);
    onDirty(true);
  };
  const save = () => {
    setTried(true);
    if (bodyError) setMode('write');
    if (titleError || bodyError) return;
    // TOOL-3: warn once; a second Save keeps the text.
    const found = findPersonalDetails(`${title} ${body}\n${body.replaceAll('**', '')}`);
    if (found.length > 0 && warned === null) {
      setWarned(found);
      return;
    }
    const input = { title: title.trim(), body, shared };
    void run(
      () =>
        note
          ? toolsApi.updateNote(note.id, { ...input, expected_version: note.version })
          : toolsApi.createNote(input),
      LOST,
      (r) => {
        setStale(r.status === 409);
        if (!r.ok) {
          setMode('write');
          return refusal(r, 'note');
        }
        setMode('read');
        const saved = r.body as Note;
        onDirty(false);
        toast({ title: 'Note saved', tone: 'success' });
        void qc.invalidateQueries({ queryKey: ['notes'], predicate: isList });
        if (note) setNote(saved);
        else onGo(saved.id);
        return undefined;
      },
    );
  };
  const remove = () => {
    if (!note) return;
    void run(
      () => toolsApi.deleteNote(note.id),
      LOST,
      (r) => {
        if (!r.ok) return refusal(r, 'note');
        toast({ title: 'Note deleted', tone: 'success' });
        void qc.invalidateQueries({ queryKey: ['notes'], predicate: isList });
        onGo(undefined);
        return undefined;
      },
    );
  };

  return (
    <form
      noValidate
      aria-label={note ? note.title : 'New note'}
      className="flex min-w-0 flex-col gap-4 px-5 py-4"
      onSubmit={(e) => {
        e.preventDefault();
        save();
      }}
    >
      <Field label="Title" error={tried ? titleError : undefined}>
        <Input
          value={title}
          readOnly={!mine}
          onChange={(v) => {
            setTitle(v);
            changed();
          }}
        />
      </Field>
      {mine ? (
        <Tabs<'read' | 'write'>
          label="View or edit note"
          value={mode}
          onChange={setMode}
          items={[
            { value: 'read', label: 'Read', content: <NoteBody body={body} /> },
            {
              value: 'write',
              label: 'Write',
              content: (
                <WriteNote
                  body={body}
                  error={tried ? bodyError : undefined}
                  onChange={(value) => {
                    setBody(value);
                    changed();
                  }}
                />
              ),
            },
          ]}
        />
      ) : (
        <NoteBody body={body} />
      )}
      <label className={cn('flex items-center gap-2 text-13', !mine && 'text-ink-muted')}>
        <input
          type="checkbox"
          className="size-4"
          checked={shared}
          disabled={!mine}
          onChange={(e) => {
            setShared(e.target.checked);
            changed();
          }}
        />
        Share with everyone in the workspace
        {note && !mine && (
          <span className="text-xs">(only {personName(note.author)} can change this note)</span>
        )}
      </label>
      {warned && <DetailsWarning found={warned} />}
      {error !== undefined && <InlineError>{error}</InlineError>}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <span className="num text-xs text-ink-muted">
          {note && `Last edited ${edited(note.updated_at)} by ${personName(note.author)}`}
        </span>
        <div className="flex gap-2">
          {stale && onReload && (
            <Button
              onClick={() => {
                onDirty(false);
                onReload();
              }}
            >
              Load the latest
            </Button>
          )}
          {note?.can_delete && (
            <Button
              variant="danger"
              disabled={busy}
              onClick={() => {
                setAsking(true);
              }}
            >
              Delete
            </Button>
          )}
          {mine && (
            <Button type="submit" variant="primary" busy={busy}>
              Save note
            </Button>
          )}
        </div>
      </div>
      <ConfirmDialog
        open={asking}
        onOpenChange={setAsking}
        title="Delete this note?"
        description={
          note?.shared
            ? 'It is deleted for everyone in the workspace and cannot be brought back.'
            : 'It cannot be brought back.'
        }
        confirmLabel="Delete note"
        destructive
        onConfirm={remove}
      />
    </form>
  );
}

/** The lists only: an open note is not read again under the user's hands. */
const isList = (q: { queryKey: readonly unknown[] }) => q.queryKey[2] === 'list';

function WriteNote({
  body,
  error,
  onChange,
}: {
  body: string;
  error: string | undefined;
  onChange: (body: string) => void;
}) {
  const editor = useRef<HTMLTextAreaElement>(null);
  const selection = useRef<{ start: number; end: number } | null>(null);
  useLayoutEffect(() => {
    if (!selection.current || !editor.current) return;
    editor.current.focus();
    editor.current.setSelectionRange(selection.current.start, selection.current.end);
    selection.current = null;
  });
  const apply = (format: Format) => {
    const field = editor.current;
    if (!field) return;
    const next = formatSelection(field.value, field.selectionStart, field.selectionEnd, format);
    if (next.body === body) {
      field.focus();
      return;
    }
    selection.current = next;
    onChange(next.body);
  };
  return (
    <>
      <div className="mb-2 flex flex-wrap gap-1" role="group" aria-label="Format note">
        <Button
          size="sm"
          variant="ghost"
          title="Bold (Ctrl+B)"
          icon={<Bold />}
          onClick={() => {
            apply('bold');
          }}
        >
          Bold
        </Button>
        <Button
          size="sm"
          variant="ghost"
          aria-label="Bulleted list"
          title="Bulleted list"
          icon={<List />}
          onClick={() => {
            apply('bullet');
          }}
        >
          <span className="hidden sm:inline">Bulleted list</span>
        </Button>
        <Button
          size="sm"
          variant="ghost"
          aria-label="Numbered list"
          title="Numbered list"
          icon={<ListOrdered />}
          onClick={() => {
            apply('number');
          }}
        >
          <span className="hidden sm:inline">Numbered list</span>
        </Button>
      </div>
      <Field label="Note" hint="**bold**, - item or 1. item" error={error}>
        <TextArea
          ref={editor}
          value={body}
          rows={12}
          onChange={onChange}
          onKeyDown={(event) => {
            if (event.ctrlKey && event.key.toLowerCase() === 'b') {
              event.preventDefault();
              apply('bold');
            }
          }}
        />
      </Field>
    </>
  );
}
