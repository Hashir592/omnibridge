import { Menu } from '@base-ui/react/menu';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { getRouteApi, useNavigate } from '@tanstack/react-router';
import { AlarmClock, Check, ChevronDown, Pencil, Plus, Repeat } from 'lucide-react';
import { useEffect, useId, useState } from 'react';
import { useAppState } from '../app/session.tsx';
import {
  toolsApi,
  type Reminder,
  type ReminderInput,
  type ReminderRecurrence,
  type ReminderSnooze,
} from '../auth/api.ts';
import { Card, PageHeader } from '../components/Card.tsx';
import { LoadingRows } from '../components/LoadingRows.tsx';
import { DetailsWarning, NoCustomerDetails } from '../components/NoCustomerDetails.tsx';
import { useWrite } from '../components/SaveForm.tsx';
import { TabGate } from '../components/TabGate.tsx';
import { Button, IconButton } from '../kit/Button.tsx';
import { DatePicker } from '../kit/DatePicker.tsx';
import { ConfirmDialog, Dialog } from '../kit/Dialog.tsx';
import { Field, Input, TextArea } from '../kit/Field.tsx';
import { Select } from '../kit/Select.tsx';
import { EmptyState, ErrorState } from '../kit/states.tsx';
import { Pager } from '../kit/table/Pager.tsx';
import { FilterChips } from '../kit/table/Toolbar.tsx';
import { useToast } from '../kit/Toast.tsx';
import { cn } from '../lib/cn.ts';
import { daysFromToday, formatDate, formatTime, overdueText } from '../lib/format.ts';
import { pageBefore, type PageSize } from '../lib/paging.ts';
import { findPersonalDetails } from '../lib/piiCheck.ts';
import { useNow } from '../lib/useNow.ts';
import { InlineError } from './catalogue/parts.tsx';
import { DETAILS_MAX, TITLE_MAX, personName, refusal, tooLong } from './tool-rules.ts';

export interface RemindersSearch {
  page?: number | undefined;
  size?: PageSize | undefined;
  /** Home's link: only the open ones due today or before (HOME-2). */
  due?: 'today' | undefined;
}

const route = getRouteApi('/reminders');

const REPEAT: Record<ReminderRecurrence, string> = {
  none: 'Does not repeat',
  daily: 'Every day',
  weekly: 'Every week',
  monthly: 'Every month',
  yearly: 'Every year',
};
const SNOOZE: Array<[ReminderSnooze, string]> = [
  ['hour', '1 hour'],
  ['tomorrow', 'Tomorrow'],
  ['next_week', 'Next week'],
];

const popup =
  'min-w-44 rounded-card border border-border bg-card p-1.5 text-13 shadow-pop outline-none';
const item =
  'flex h-8 cursor-default items-center rounded-[6px] px-2 outline-none select-none data-[highlighted]:bg-hover';

const LOST = 'The server did not answer, so the change may not be saved. Check the list first.';

/** "Today, 14:05", "Tomorrow, 09:00" or "18/10/2026, 09:00". */
function dueText(iso: string): string {
  const d = daysFromToday(iso);
  const day = d === 0 ? 'Today' : d === 1 ? 'Tomorrow' : formatDate(iso);
  return `${day}, ${formatTime(iso)}`;
}

export function RemindersPage() {
  return (
    <TabGate tab="reminders">
      <Reminders />
    </TabGate>
  );
}

function Reminders() {
  const { session, persona } = useAppState();
  const search = route.useSearch();
  const { due, page = 1, size = 50 } = search;
  const navigate = useNavigate({ from: '/reminders' });
  const [form, setForm] = useState<Reminder | 'new' | null>(null);

  const now = useNow();
  const q = useQuery({
    queryKey: ['reminders', persona, 'open', due, page, size],
    queryFn: () => toolsApi.reminders({ state: 'open', due, page, limit: size }),
    enabled: !!session,
  });
  const doneQ = useQuery({
    queryKey: ['reminders', persona, 'done'],
    queryFn: () => toolsApi.reminders({ state: 'done', limit: 20 }),
    enabled: !!session && !due,
  });
  const open = q.data?.items ?? [];
  useEffect(() => {
    if (q.data && !q.isFetching && open.length === 0 && page > 1) {
      const previous = pageBefore(page, size, q.data.total);
      void navigate({
        search: { ...search, page: previous === 1 ? undefined : previous },
        replace: true,
      });
    }
  }, [q.data, q.isFetching, open.length, page, size, navigate, search]);
  const done = due ? [] : (doneQ.data?.items ?? []);
  const showAll = () => {
    void navigate({ search: { size: search.size }, replace: true });
  };
  const late = (r: Reminder) => Date.parse(r.due_at) < now;
  const today = (r: Reminder) => daysFromToday(r.due_at) === 0;
  const groups: Array<[string, Reminder[]]> = [
    ['Overdue', open.filter(late)],
    ['Today', open.filter((r) => !late(r) && today(r))],
    ['Coming up', open.filter((r) => !late(r) && !today(r))],
    ['Done', done],
  ];
  const add = () => {
    setForm('new');
  };

  return (
    <div className="h-full overflow-y-auto">
      <div className="mx-auto max-w-[960px] px-4 pt-3 pb-12 lg:px-6">
        <PageHeader
          title="Reminders"
          actions={
            <Button variant="primary" icon={<Plus />} onClick={add}>
              New reminder
            </Button>
          }
        />
        <div className="mt-3">
          <NoCustomerDetails />
        </div>
        {due && (
          <div className="mt-3">
            <FilterChips
              chips={[{ key: 'due', label: 'Due: Today or before', onRemove: showAll }]}
              onClearAll={showAll}
            />
          </div>
        )}
        {q.isPending && (
          <Card className="mt-5">
            <LoadingRows rows={4} />
          </Card>
        )}
        {q.isError && (
          <Card className="mt-5">
            <ErrorState
              title="Reminders could not load"
              body="Try again; if it keeps failing, check Status."
              action={{ label: 'Try again', onClick: () => void q.refetch() }}
            />
          </Card>
        )}
        {due && q.data?.total === 0 && (
          <Card className="mt-5">
            <EmptyState
              title="No reminders due today"
              body="Clear the filter to see the ones coming up."
              action={{ label: 'Clear filter', onClick: showAll }}
            />
          </Card>
        )}
        {!due && q.data?.total === 0 && doneQ.data?.total === 0 && (
          <Card className="mt-5">
            <EmptyState
              title="No reminders yet"
              body="Add one for anything with a date: a supplier call, a stock count, a bill."
              action={{ label: 'New reminder', onClick: add }}
            />
          </Card>
        )}
        {groups.map(([title, list]) =>
          list.length === 0 ? null : (
            <Card
              key={title}
              title={title}
              className="mt-5"
              aside={
                <span className="num text-ink-muted">
                  {title === 'Done' && doneQ.data && doneQ.data.total > 20
                    ? `Last 20 of ${String(doneQ.data.total)}${doneQ.data.totalCapped ? '+' : ''}`
                    : list.length}
                </span>
              }
            >
              <ul aria-label={title}>
                {list.map((r) => (
                  <Row
                    key={r.id}
                    reminder={r}
                    overdue={r.completed_at === null && late(r)}
                    onEdit={() => {
                      setForm(r);
                    }}
                  />
                ))}
              </ul>
            </Card>
          ),
        )}
        {q.data && q.data.total > 20 && (
          <Pager
            page={page}
            size={size}
            total={q.data.total}
            totalCapped={q.data.totalCapped}
            noun="open reminders"
            onPage={(p) => void navigate({ search: { ...search, page: p === 1 ? undefined : p } })}
            onSize={(s) => {
              void navigate({
                search: { ...search, size: s === 50 ? undefined : s, page: undefined },
              });
            }}
          />
        )}
        <p className="mt-3 text-xs text-ink-muted">
          At the due time the person it is for gets an in-app notification and an email.
        </p>
      </div>
      {form !== null && (
        <ReminderForm
          saved={form === 'new' ? undefined : form}
          onClose={() => {
            setForm(null);
          }}
        />
      )}
    </div>
  );
}

function Row({
  reminder: r,
  overdue,
  onEdit,
}: {
  reminder: Reminder;
  overdue: boolean;
  onEdit: () => void;
}) {
  const { session } = useAppState();
  const qc = useQueryClient();
  const toast = useToast();
  const [busy, setBusy] = useState(false);
  const write = useWrite<unknown>(setBusy);
  const [asking, setAsking] = useState(false);
  const isDone = r.completed_at !== null;

  /** Shows the list as it is now, whatever the answer was. */
  const act = async (
    call: Parameters<typeof write.run>[0],
    ok: (body: unknown) => { title: string; description: string },
  ) => {
    await write.run(call, LOST, (reply) => {
      if (reply.ok) toast({ ...ok(reply.body), tone: 'success' });
      return reply.ok ? undefined : refusal(reply, 'reminder');
    });
    await qc.invalidateQueries({ queryKey: ['reminders'] });
  };
  const complete = () =>
    act(
      () => toolsApi.completeReminder(r.id, r.version),
      (body) => {
        const { next } = body as { next: Reminder | null };
        return {
          title: 'Reminder done',
          description: next === null ? r.title : `${r.title}. Next: ${dueText(next.due_at)}.`,
        };
      },
    );
  const snooze = (until: ReminderSnooze) =>
    act(
      () => toolsApi.snoozeReminder(r.id, r.version, until),
      (body) => ({
        title: 'Reminder snoozed',
        description: `${r.title}: ${dueText((body as Reminder).due_at)}`,
      }),
    );

  return (
    <li className="border-b border-divider px-5 py-3.5 last:border-0">
      <div className="flex flex-wrap items-start gap-x-3 gap-y-2 sm:flex-nowrap">
        <button
          aria-label={isDone ? `${r.title} is done` : `Mark ${r.title} done`}
          disabled={isDone || busy}
          onClick={() => void complete()}
          className={cn(
            'mt-0.5 grid size-5 shrink-0 place-items-center rounded-full border',
            isDone ? 'border-success bg-success text-white' : 'border-[#c3c8d0] hover:border-ink',
          )}
        >
          {isDone && <Check className="size-3" strokeWidth={3} aria-hidden />}
        </button>
        <div className="min-w-0 flex-1 wrap-anywhere">
          <p
            className={cn(
              'text-13 font-medium break-words',
              isDone && 'text-ink-muted line-through',
            )}
          >
            {r.title}
          </p>
          {r.details && (
            <p className="mt-0.5 text-13 break-words whitespace-pre-line text-ink-muted">
              {r.details}
            </p>
          )}
          <p className="num mt-1 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-ink-muted">
            <span className={cn(overdue && 'font-medium text-danger')}>
              {overdue
                ? `${overdueText(r.due_at)}, was ${formatDate(r.due_at)}`
                : dueText(r.due_at)}
            </span>
            {r.snoozed && !isDone && <span>Snoozed</span>}
            {r.recurrence !== 'none' && (
              <span className="flex items-center gap-1">
                <Repeat className="size-3" aria-hidden /> {REPEAT[r.recurrence]}
              </span>
            )}
            <span>For {r.assignee.id === session?.userId ? 'you' : personName(r.assignee)}</span>
            {r.created_by.id !== session?.userId && <span>From {personName(r.created_by)}</span>}
          </p>
        </div>
        {isDone && r.can_edit && (
          <>
            <Button
              size="sm"
              variant="danger"
              aria-label={`Delete ${r.title}`}
              disabled={busy}
              onClick={() => {
                setAsking(true);
              }}
            >
              Delete
            </Button>
            <ConfirmDialog
              open={asking}
              onOpenChange={setAsking}
              title="Delete this completed reminder?"
              description="It cannot be brought back."
              destructive
              confirmLabel="Delete reminder"
              onConfirm={() =>
                void act(
                  () => toolsApi.deleteReminder(r.id),
                  () => ({ title: 'Reminder deleted', description: r.title }),
                )
              }
            />
          </>
        )}
        {!isDone && (
          <div className="flex w-full items-center justify-end gap-2 sm:w-auto">
            {r.can_edit && (
              <IconButton label={`Edit ${r.title}`} icon={<Pencil />} onClick={onEdit} />
            )}
            <Menu.Root>
              <Menu.Trigger
                disabled={busy}
                className="flex h-8 items-center gap-1 rounded-ctl border border-border bg-card px-2.5 text-13 font-medium shadow-card hover:bg-hover"
              >
                <AlarmClock className="size-4 text-ink-muted" aria-hidden /> Snooze
                <ChevronDown className="size-3.5 text-ink-muted" aria-hidden />
              </Menu.Trigger>
              <Menu.Portal>
                <Menu.Positioner align="end" sideOffset={4} className="z-50">
                  <Menu.Popup className={popup}>
                    {SNOOZE.map(([until, label]) => (
                      <Menu.Item key={until} className={item} onClick={() => void snooze(until)}>
                        {label}
                      </Menu.Item>
                    ))}
                  </Menu.Popup>
                </Menu.Positioner>
              </Menu.Portal>
            </Menu.Root>
          </div>
        )}
      </div>
      {write.error !== undefined && (
        <div className="pt-2 pl-8">
          <InlineError>{write.error}</InlineError>
        </div>
      )}
    </li>
  );
}

/** Adds a reminder, or changes one the user made (`saved`). */
export function ReminderForm({
  saved,
  onClose,
}: {
  saved?: Reminder | undefined;
  onClose: () => void;
}) {
  const { session, persona } = useAppState();
  const qc = useQueryClient();
  const toast = useToast();
  const id = useId();
  const [title, setTitle] = useState(saved?.title ?? '');
  const [details, setDetails] = useState(saved?.details ?? '');
  const [date, setDate] = useState<string | null>(saved?.due_date ?? null);
  const [time, setTime] = useState(saved?.due_time ?? '09:00');
  const [repeat, setRepeat] = useState<string | null>(saved?.recurrence ?? 'none');
  const [assignee, setAssignee] = useState<string | null>(
    saved?.assignee.id ?? session?.userId ?? null,
  );
  const [tried, setTried] = useState(false);
  const [warned, setWarned] = useState<string[] | null>(null);
  const [asking, setAsking] = useState(false);
  const [busy, setBusy] = useState(false);
  const { error, run } = useWrite<Reminder | null>(setBusy);
  const people = useQuery({
    queryKey: ['reminder-assignees', persona],
    queryFn: toolsApi.reminderAssignees,
  });

  const titleError = title.trim() === '' ? 'Give the reminder a title' : tooLong(title, TITLE_MAX);
  const detailsError = tooLong(details, DETAILS_MAX);
  const dateError = !date ? 'Choose a due date' : undefined;
  const timeError = !time ? 'Choose a time' : undefined;
  const options = (people.data ?? []).map((p) => ({
    value: p.id,
    label: p.id === session?.userId ? 'Me' : personName(p),
  }));
  // Somebody who no longer has the tab stays on the reminder until another person is chosen.
  if (saved && !options.some((o) => o.value === saved.assignee.id))
    options.push({ value: saved.assignee.id, label: personName(saved.assignee) });

  const finished = (message: string) => {
    toast({ title: message, tone: 'success' });
    void qc.invalidateQueries({ queryKey: ['reminders'] });
    onClose();
  };
  const save = () => {
    setTried(true);
    if (titleError || detailsError || !date || timeError || !assignee) return;
    // TOOL-3: warn once; a second Save keeps the text.
    const found = findPersonalDetails(`${title} ${details}`);
    if (found.length > 0 && warned === null) {
      setWarned(found);
      return;
    }
    const body: ReminderInput = {
      title: title.trim(),
      details: details.trim(),
      due_date: date,
      due_time: time,
      recurrence: (repeat ?? 'none') as ReminderRecurrence,
      assignee_id: assignee,
    };
    void run(
      () =>
        saved
          ? toolsApi.updateReminder(saved.id, { ...body, expected_version: saved.version })
          : toolsApi.createReminder(body),
      LOST,
      (r) => {
        if (!r.ok) return refusal(r, 'reminder');
        finished(saved ? 'Reminder saved' : 'Reminder added');
        return undefined;
      },
    );
  };
  const remove = () => {
    if (!saved) return;
    void run(
      () => toolsApi.deleteReminder(saved.id),
      LOST,
      (r) => {
        if (!r.ok) return refusal(r, 'reminder');
        finished('Reminder deleted');
        return undefined;
      },
    );
  };

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !busy) onClose();
      }}
      title={saved ? 'Edit reminder' : 'New reminder'}
      description={<NoCustomerDetails />}
      footer={
        <>
          {saved && (
            <Button
              variant="danger"
              className="mr-auto"
              disabled={busy}
              onClick={() => {
                setAsking(true);
              }}
            >
              Delete
            </Button>
          )}
          <Button onClick={onClose} disabled={busy}>
            Cancel
          </Button>
          <Button type="submit" form={id} variant="primary" busy={busy}>
            Save reminder
          </Button>
        </>
      }
    >
      <form
        id={id}
        noValidate
        className="flex flex-col gap-4"
        onSubmit={(e) => {
          e.preventDefault();
          save();
        }}
      >
        <Field label="Title" required error={tried ? titleError : undefined}>
          <Input
            value={title}
            onChange={(v) => {
              setTitle(v);
              setWarned(null);
            }}
          />
        </Field>
        <Field label="Details" error={tried ? detailsError : undefined}>
          <TextArea
            value={details}
            rows={3}
            onChange={(v) => {
              setDetails(v);
              setWarned(null);
            }}
          />
        </Field>
        <div className="grid grid-cols-[minmax(0,1fr)_120px] gap-3">
          <Field label="Due date" required error={tried ? dateError : undefined}>
            <DatePicker value={date} onChange={setDate} min="2000-01-01" max="2099-12-31" />
          </Field>
          <Field label="Time" error={tried ? timeError : undefined}>
            <Input value={time} onChange={setTime} type="time" />
          </Field>
        </div>
        <div className="grid grid-cols-2 gap-3">
          <Field label="Repeat">
            <Select
              options={Object.entries(REPEAT).map(([value, label]) => ({ value, label }))}
              value={repeat}
              onChange={setRepeat}
            />
          </Field>
          <Field label="For">
            <Select
              options={options}
              value={assignee}
              onChange={setAssignee}
              disabled={!people.data}
            />
          </Field>
        </div>
        {warned && <DetailsWarning found={warned} />}
        {error !== undefined && <InlineError>{error}</InlineError>}
      </form>
      <ConfirmDialog
        open={asking}
        onOpenChange={setAsking}
        title="Delete this reminder?"
        description={
          saved?.recurrence === 'none'
            ? 'It is deleted for everyone and cannot be brought back.'
            : 'It stops repeating, is deleted for everyone and cannot be brought back.'
        }
        confirmLabel="Delete reminder"
        destructive
        onConfirm={remove}
      />
    </Dialog>
  );
}
