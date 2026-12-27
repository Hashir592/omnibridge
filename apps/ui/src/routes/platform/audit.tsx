import { useQuery } from '@tanstack/react-query';
import { useNavigate } from '@tanstack/react-router';
import { useMemo, useState } from 'react';
import { api, defined, platformApi, read, type Paged } from '../../auth/api.ts';
import { StatusLabel } from '../../kit/Badge.tsx';
import { Button } from '../../kit/Button.tsx';
import { Combobox } from '../../kit/Combobox.tsx';
import { DatePicker } from '../../kit/DatePicker.tsx';
import { Dialog } from '../../kit/Dialog.tsx';
import { Field, Input } from '../../kit/Field.tsx';
import { Select } from '../../kit/Select.tsx';
import { EmptyState } from '../../kit/states.tsx';
import { DataTable, type DataColumn } from '../../kit/table/DataTable.tsx';
import { Pager, pagerStatus } from '../../kit/table/Pager.tsx';
import { formatDateTime } from '../../lib/format.ts';
import { ACTIONS, actionLabel, detailValue, target, words } from './audit-labels.ts';
import { validId, type AuditSearch, type Entry } from './audit-rules.ts';
import { CONSOLE, ConsoleFailure } from './parts.tsx';
import { WORKSPACES_KEY } from './workspaces.tsx';

const actions = Object.entries(ACTIONS)
  .map(([value, label]) => ({ value, label }))
  .sort((a, b) => a.label.localeCompare(b.label));
const results = [
  { value: 'all', label: 'All results' },
  { value: 'done', label: 'Done' },
  { value: 'refused', label: 'Refused' },
];
type Change = (patch: { [K in keyof AuditSearch]?: AuditSearch[K] | undefined }) => void;

function Result({ entry }: { entry: Entry }) {
  return entry.result === 'refused' ? (
    <StatusLabel tone="danger">Refused</StatusLabel>
  ) : (
    <StatusLabel tone="success">Done</StatusLabel>
  );
}

function Person({ id, change }: { id: string | undefined; change: Change }) {
  const [person, setPerson] = useState(id ?? '');
  const value = person.trim();
  const bad = value !== '' && !validId(value);
  return (
    <Field
      label="Person ID"
      error={bad ? 'Enter a full person ID.' : undefined}
      className="min-w-0"
    >
      <Input
        value={person}
        placeholder="All people"
        autoComplete="off"
        onChange={setPerson}
        onKeyDown={(e) => {
          if (e.key === 'Enter') e.currentTarget.blur();
        }}
        onBlur={() => {
          if (!bad && value !== (id ?? '')) change({ user_id: value || undefined });
        }}
      />
    </Field>
  );
}

/** Newest first, including across pages, is the server's order. */
export function AuditSection({ search }: { search: AuditSearch }) {
  const navigate = useNavigate({ from: '/platform' });
  const [open, setOpen] = useState<Entry>();
  const { from, to, user_id, workspace_id, action, result, page = 1, size = 50 } = search;
  const filter = defined({ from, to, user_id, workspace_id, action, result });
  const query = { ...filter, page, limit: size };
  const q = useQuery({
    queryKey: [CONSOLE, 'audit', query],
    queryFn: () => read<Paged<Entry>>(api.GET('/platform/audit', { params: { query } })),
  });
  const list = useQuery({ queryKey: WORKSPACES_KEY, queryFn: platformApi.workspaces });
  const choices = (list.data ?? []).map((w) => ({ value: w.id, label: w.name }));
  if (workspace_id && !choices.some((w) => w.value === workspace_id))
    choices.push({ value: workspace_id, label: workspace_id });
  const options = [...actions];
  for (const code of [action, ...(q.data?.items ?? []).map((e) => e.action)]) {
    if (code && !options.some((o) => o.value === code))
      options.push({ value: code, label: words(code) });
  }
  const filtered = Object.keys(filter).length > 0;
  const change: Change = (patch) => {
    setOpen(undefined);
    void navigate({
      search: defined({
        section: 'audit' as const,
        ...filter,
        size: size === 50 ? undefined : size,
        ...patch,
      }),
    });
  };
  const reset = () => void navigate({ search: { section: 'audit' } });
  const columns = useMemo<DataColumn<Entry>[]>(
    () => [
      {
        id: 'action',
        header: 'Action',
        width: 214,
        cell: (e) => (
          <button
            className="line-clamp-2 text-left text-13 font-medium whitespace-normal text-brand-600 hover:underline"
            onClick={() => {
              setOpen(e);
            }}
          >
            {actionLabel(e.action)}
          </button>
        ),
      },
      { id: 'result', header: 'Result', width: 112, cell: (e) => <Result entry={e} /> },
      {
        id: 'when',
        header: 'When',
        width: 162,
        cell: (e) => <span className="num">{formatDateTime(e.at)}</span>,
      },
      {
        id: 'who',
        header: 'Person ID',
        width: 'minmax(150px,1fr)',
        cell: (e) => <span className="num truncate">{e.user_id ?? 'Not named'}</span>,
      },
      {
        id: 'what',
        header: 'Workspace or item',
        width: 'minmax(170px,1fr)',
        cell: (e) => <span className="truncate">{target(e)}</span>,
      },
    ],
    [],
  );
  return (
    <section aria-label="Audit history" aria-busy={q.isPending}>
      <div className="grid grid-cols-2 gap-3 md:grid-cols-3 xl:grid-cols-[144px_144px_1fr_1fr_1.2fr_144px]">
        <Field label="From">
          <DatePicker
            className="w-full"
            value={from ?? null}
            {...(to ? { max: to } : {})}
            onChange={(v) => {
              change({ from: v ?? undefined });
            }}
          />
        </Field>
        <Field label="To">
          <DatePicker
            className="w-full"
            value={to ?? null}
            {...(from ? { min: from } : {})}
            onChange={(v) => {
              change({ to: v ?? undefined });
            }}
          />
        </Field>
        <Field className="min-w-0" label="Workspace">
          <Combobox
            label="Workspace"
            options={choices}
            value={workspace_id ?? null}
            placeholder="All"
            onChange={(v) => {
              change({ workspace_id: v ?? undefined });
            }}
          />
        </Field>
        <Person key={user_id} id={user_id} change={change} />
        <Field className="min-w-0" label="Action">
          <Combobox
            label="Action"
            options={options}
            placeholder="All actions"
            value={action ?? null}
            onChange={(v) => {
              change({ action: v ?? undefined });
            }}
          />
        </Field>
        <Field className="min-w-0" label="Result">
          <Select
            label="Result"
            options={results}
            value={result ?? 'all'}
            onChange={(v) => {
              change({ result: v === 'done' || v === 'refused' ? v : undefined });
            }}
          />
        </Field>
      </div>
      <div className="my-3 flex flex-wrap items-center justify-between gap-2 text-13 text-ink-muted">
        <span>
          {user_id || workspace_id
            ? 'Refused commands are left out because they name no person or workspace.'
            : 'Newest first. Select an action to see its details.'}
        </span>
        {filtered && (
          <Button variant="ghost" size="sm" onClick={reset}>
            Clear filters
          </Button>
        )}
      </div>
      <div className="flex h-[max(320px,calc(100dvh-410px))] flex-col">
        <DataTable
          label="Platform audit"
          rows={q.data?.items ?? []}
          rowId={(e) => e.id}
          columns={columns}
          status={q.isError ? 'error' : q.isPending ? 'loading' : 'ready'}
          rowOffset={(page - 1) * size}
          totalRows={q.data?.total ?? 0}
          scrollKey={JSON.stringify(query)}
          empty={
            page > 1 ? (
              <EmptyState
                title="No entries on this page"
                body="Go back to the first page."
                action={{
                  label: 'First page',
                  onClick: () => {
                    change({});
                  },
                }}
              />
            ) : filtered ? (
              <EmptyState
                title="No entries match these filters"
                body="Widen the dates or clear a filter."
                action={{ label: 'Clear filters', onClick: reset }}
              />
            ) : (
              <EmptyState
                title="No platform activity yet"
                body="Check again after the next platform action."
              />
            )
          }
          error={<ConsoleFailure error={q.error} retry={() => void q.refetch()} />}
        />
      </div>
      <Pager
        status={pagerStatus(q)}
        page={page}
        size={size}
        total={q.data?.total ?? 0}
        totalCapped={q.data?.totalCapped ?? false}
        noun="entries"
        onPage={(p) => {
          change({ page: p === 1 ? undefined : p });
        }}
        onSize={(s) => {
          change({ size: s === 50 ? undefined : s });
        }}
      />
      <Dialog
        open={!!open}
        onOpenChange={(v) => {
          if (!v) setOpen(undefined);
        }}
        title="Audit entry"
        size="lg"
      >
        {open && <AuditDetail entry={open} change={change} />}
      </Dialog>
    </section>
  );
}

type Fields = [string, Entry['details'][string]][];
function Details({ fields }: { fields: Fields }) {
  if (!fields.length) return <p className="text-13 text-ink-muted">Not recorded</p>;
  return (
    <dl className="space-y-1">
      {fields.map(([k, v]) => (
        <div key={k} className="flex flex-wrap justify-between gap-2 text-13">
          <dt className="text-ink-muted">{k === 'from' ? 'Status' : words(k)}</dt>
          <dd className="num">{detailValue(k, v)}</dd>
        </div>
      ))}
    </dl>
  );
}

/** The server supplies a previous status for some moves, but never infer the other side. */
export function AuditDetail({ entry: e, change }: { entry: Entry; change: Change }) {
  const fields = Object.entries(e.details);
  const before = fields.filter(([k]) => k === 'from');
  const after = fields.filter(([k]) => k === 'status' || k === 'enabled');
  const other = fields.filter(([k]) => !['from', 'status', 'enabled'].includes(k));
  return (
    <div className="space-y-4 [overflow-wrap:anywhere]">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="font-semibold">{actionLabel(e.action)}</h3>
        <Result entry={e} />
      </div>
      <p className="num text-13 text-ink-muted">{formatDateTime(e.at)}</p>
      <div className="space-y-3 border-y border-divider py-3 text-13">
        <div>
          <p className="text-ink-muted">
            {e.action.startsWith('operator.') ? 'Operator named' : 'Person ID'}
          </p>
          {e.user_id ?? 'Not named'}
          {e.user_id && (
            <button
              className="mt-1 block text-brand-600 hover:underline"
              onClick={() => {
                change({ user_id: e.user_id ?? undefined });
              }}
            >
              Filter by this person
            </button>
          )}
        </div>
        <div>
          <p className="text-ink-muted">Workspace or item</p>
          {target(e)}
          {e.workspace && (
            <>
              <p className="num text-xs text-ink-muted">{e.workspace.name && e.workspace.id}</p>
              <button
                className="mt-1 block text-brand-600 hover:underline"
                onClick={() => {
                  change({ workspace_id: e.workspace?.id });
                }}
              >
                Filter by this workspace
              </button>
            </>
          )}
        </div>
        {other.length > 0 && <Details fields={other} />}
      </div>
      <div className="grid gap-3 sm:grid-cols-2">
        {(
          [
            ['Before', before],
            ['After', after],
          ] as const
        ).map(([title, values]) => (
          <div key={title} className="min-w-0 rounded-ctl bg-rail p-3">
            <h3 className="mb-2 text-13 font-semibold">{title}</h3>
            <Details fields={values} />
          </div>
        ))}
      </div>
    </div>
  );
}
